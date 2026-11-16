#!/usr/bin/python3 -I
"""Root timer: freeze runner candidates and honor one exact owner message once."""

import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time


spec = importlib.util.spec_from_file_location("maintainer", Path(__file__).with_name("maintainer.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

CONFIG = m.HOME / "upstream-maintainer.json"
STATE = m.HOME / "upstream-state.json"
PUBLIC = Path("/home/agentes-runner/workspace/upstream-status/status.json")
HELPER = Path("/opt/synara-upstream-maintainer/maintainer.py")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
USER_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")


def validate_config(config):
    m.require(isinstance(config, dict) and set(config) == {"orgId", "ownerId", "agentId", "dmId"}, "invalid watcher configuration")
    for key in ("orgId", "agentId", "dmId"):
        m.require(isinstance(config[key], str) and UUID.fullmatch(config[key]), "expected a UUID in watcher configuration")
    m.require(isinstance(config["ownerId"], str) and USER_ID.fullmatch(config["ownerId"]), "invalid owner ID")
    return config


def approval_query(config, sha, checksum, frozen_at):
    validate_config(config)
    m.require(m.SHA.fullmatch(sha) and m.DIGEST.fullmatch(checksum), "invalid candidate")
    m.require(isinstance(frozen_at, (int, float)) and 0 < frozen_at < 10**11, "invalid freeze time")
    # Every interpolated value has a strict alphabet above; there is no general SQL interface.
    return f"""SET default_transaction_read_only = on;
SET statement_timeout = '5s';
SELECT json_build_object('id', m.id, 'createdAt', extract(epoch FROM m.created_at))::text
FROM messages m JOIN channels c ON c.id = m.channel_id AND c.org_id = m.org_id
WHERE m.org_id = '{config['orgId']}'::uuid AND m.channel_id = '{config['dmId']}'::uuid
AND c.kind = 'dm' AND c.deleted_at IS NULL
AND c.dm_key = 'a:{config['agentId']}|u:{config['ownerId']}'
AND m.author_type = 'person' AND m.author_user_id = '{config['ownerId']}'
AND m.author_agent_id IS NULL AND m.thread_id IS NULL
AND m.deleted_at IS NULL AND m.edited_at IS NULL AND (m.meta - 'clientId') = '{{}}'::jsonb
AND m.created_at > to_timestamp({frozen_at:.6f})
AND m.body = '/autorizar-upstream {sha} {checksum}'
ORDER BY m.created_at DESC, m.id DESC LIMIT 1;
"""


def latest_approval(config, sha, checksum, frozen_at):
    result = subprocess.run(
        ["/usr/bin/docker", "compose", "--project-directory", str(m.HOME), "-f", str(m.HOME / "compose.yml"),
         "exec", "-T", "postgres", "psql", "-X", "-q", "-t", "-A", "-U", "agentes", "-d", "agentes", "--set", "ON_ERROR_STOP=1"],
        input=approval_query(config, sha, checksum, frozen_at), text=True, env=m.ENV,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=20,
    )
    if not result.stdout.strip():
        return None
    m.require(len(result.stdout) <= 1024, "unexpected approval query result")
    message = json.loads(result.stdout)
    m.require(isinstance(message, dict) and set(message) == {"id", "createdAt"}, "invalid approval result")
    m.require(isinstance(message["id"], str) and UUID.fullmatch(message["id"]), "invalid approval message ID")
    m.require(isinstance(message["createdAt"], (int, float)) and message["createdAt"] > frozen_at, "approval predates freeze")
    return message


def run_helper(command, sha, checksum=None):
    m.root_owned(HELPER.parent, directory=True)
    m.root_owned(HELPER)
    args = ["/usr/bin/python3", "-I", str(HELPER), command, sha]
    if checksum:
        args.append(checksum)
    subprocess.run(args, check=True, env=m.ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=900)


def publish(state):
    public = {"version": 1, "updatedAt": time.time(), "current": state.get("current"),
              "candidates": [{key: entry[key] for key in ("sha", "digest", "frozenAt", "status") if key in entry}
                             for entry in state["candidates"].values()]}
    parent = m.open_directory(PUBLIC.parent)
    temporary = f".upstream-status-{secrets.token_hex(12)}"
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=parent)
        with os.fdopen(fd, "wb") as output:
            output.write(m.encoded(public))
            output.flush()
            os.fsync(output.fileno())
            os.fchmod(output.fileno(), 0o644)
        os.rename(temporary, PUBLIC.name, src_dir_fd=parent, dst_dir_fd=parent)
    finally:
        try:
            os.unlink(temporary, dir_fd=parent)
        except FileNotFoundError:
            pass
        os.close(parent)


def save(state):
    m.write_private(STATE, state)
    publish(state)


def discover(state):
    try:
        fd = m.open_directory(m.STAGING)
    except FileNotFoundError:
        return None
    try:
        names = sorted(name for name in os.listdir(fd) if m.SHA.fullmatch(name))
    finally:
        os.close(fd)
    m.require(len(names) <= 1000, "too many staged candidates")
    for sha in names:
        try:
            manifest = m.read_json(m.STAGING / sha / "manifest.json")
            m.require(len(m.encoded(manifest)) <= 1024 * 1024, "manifest too large")
            m.validate_manifest(manifest, sha)
            checksum = m.digest(manifest)
            key = f"{sha}:{checksum}"
            if key not in state["candidates"]:
                return key, {"sha": sha, "digest": checksum, "status": "freezing", "createdAt": time.time()}
        except (ValueError, OSError):
            print("ignored invalid staged candidate", file=sys.stderr)
    return None


def tick(config, state):
    for entry in state["candidates"].values():
        if entry["status"] == "deploying":
            entry["status"] = "interrupted"
            save(state)
        if entry["status"] not in ("awaiting_approval", "failed", "interrupted"):
            continue
        message = latest_approval(config, entry["sha"], entry["digest"], entry["frozenAt"])
        if not message or message["id"] in state["usedMessages"]:
            continue
        state["usedMessages"].append(message["id"])
        entry["status"] = "deploying"
        save(state)
        try:
            run_helper("approve", entry["sha"], entry["digest"])
            run_helper("deploy", entry["sha"])
            entry["status"] = "deployed"
            state["current"] = {"sha": entry["sha"], "digest": entry["digest"], "deployedAt": time.time()}
        except (OSError, ValueError, subprocess.SubprocessError):
            entry["status"] = "failed"
            print("approved deployment failed; owner inspection required", file=sys.stderr)
        save(state)
        return
    pending = next((entry for entry in state["candidates"].values() if entry["status"] == "freezing"), None)
    if pending is None:
        candidate = discover(state)
        if not candidate:
            publish(state)
            return
        key, pending = candidate
        state["candidates"][key] = pending
        save(state)
    try:
        run_helper("freeze", pending["sha"], pending["digest"])
        pending.update(status="awaiting_approval", frozenAt=time.time())
    except (OSError, ValueError, subprocess.SubprocessError):
        pending["status"] = "freeze_failed"
        print("candidate freeze failed; review and restage", file=sys.stderr)
    save(state)


def main():
    m.require(os.geteuid() == 0, "watcher must run as root")
    os.umask(0o077)
    m.root_owned(m.HOME, directory=True)
    config = validate_config(m.read_json(CONFIG, private=True))
    fd = os.open(m.HOME / ".upstream-watcher.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = m.read_json(STATE, private=True) if STATE.exists() else {"version": 1, "candidates": {}, "usedMessages": []}
        m.require(isinstance(state, dict) and state.get("version") == 1 and isinstance(state.get("candidates"), dict)
                  and isinstance(state.get("usedMessages"), list), "invalid watcher state")
        tick(config, state)


if __name__ == "__main__":
    try:
        main()
    except BlockingIOError:
        pass
    except (ValueError, OSError, subprocess.SubprocessError):
        print("upstream watcher failed; inspect root-owned configuration and service logs", file=sys.stderr)
        sys.exit(1)
