#!/usr/bin/python3 -I
"""Fixed-scope staging and owner-gated deployment for the agentes.chat fork."""

import contextlib
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import urllib.parse


STAGING = Path("/home/agentes-runner/workspace/upstream-staging")
HOME = Path("/opt/synara-agentes")
RELEASES = HOME / "upstream-releases"
APPROVALS = HOME / "upstream-approvals"
SERVICE = "agentes"
PATHS = (
    "apps/server/src",
    "packages/engine/src",
    "packages/db/src",
    "packages/db/migrations",
    "packages/config/src/schema.ts",
    "packages/providers/package.json",
    "packages/client/src/lib/new-agent.ts",
    "packages/i18n/src",
    "apps/web/dist",
)
OPTIONAL_PATHS = ("packages/providers/src", "packages/adapters/src")
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
IMAGE = re.compile(r"ghcr\.io/agentes-chat/agentes@sha256:[0-9a-f]{64}")
SOURCE = re.compile(r"https://gitlab\.com/NotTrap/synara/-/tree/([0-9a-f]{40})/extensions/agent-events")
MAX_BYTES = 1024 * 1024 * 1024
MAX_FILES = 50000
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def encoded(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def open_directory(path):
    """Open every component without following even ancestor symlinks."""
    path = Path(path)
    require(path.is_absolute() and ".." not in path.parts, "expected an absolute clean path")
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def root_owned(path, directory=False):
    info = path.lstat()
    require(info.st_uid == 0 and not info.st_mode & 0o022, f"unsafe ownership or mode: {path}")
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode), f"unsafe file type: {path}")


def read_json(path, private=False):
    if private:
        root_owned(path)
        require(not path.stat().st_mode & 0o077, "approval must be private")
    parent = open_directory(path.parent)
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode), "expected regular JSON file")
            data = stream.read(4 * 1024 * 1024 + 1)
        require(len(data) <= 4 * 1024 * 1024, "JSON file too large")
        return json.loads(data)
    finally:
        os.close(parent)


def read_patch(path):
    parent = open_directory(path.parent)
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "invalid staged patch")
            patch = source.read(16 * 1024 * 1024 + 1)
            require(len(patch) <= 16 * 1024 * 1024, "staged patch too large")
            return patch
    finally:
        os.close(parent)


def write_private_bytes(path, value):
    fd, temporary = tempfile.mkstemp(prefix=".pending-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        parent = open_directory(path.parent)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def write_private(path, value):
    write_private_bytes(path, encoded(value))


def copy_payload(source, destination, paths):
    """Copy only regular files via directory descriptors; never follow a link."""
    files = {}
    total = 0
    entries = 0

    def copy_entry(parent_fd, name, relative):
        nonlocal total, entries
        entries += 1
        require(entries <= MAX_FILES and len(Path(relative).parts) <= 64, "payload has too many entries or levels")
        require(name not in (".", "..") and "/" not in name and "\\" not in name, "unsafe name")
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_fd)
        try:
            info = os.fstat(fd)
            target = destination / relative
            if stat.S_ISDIR(info.st_mode):
                target.mkdir(parents=True, exist_ok=True, mode=0o755)
                for child in sorted(os.listdir(fd)):
                    copy_entry(fd, child, f"{relative}/{child}")
                return
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "only ordinary unlinked files are allowed")
            require(len(files) < MAX_FILES and total + info.st_size <= MAX_BYTES, "payload too large")
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            hasher = hashlib.sha256()
            with os.fdopen(os.dup(fd), "rb") as source_file, target.open("xb") as output:
                while block := source_file.read(1024 * 1024):
                    total += len(block)
                    require(total <= MAX_BYTES, "payload grew beyond limit")
                    hasher.update(block)
                    output.write(block)
            target.chmod(0o644)
            files[relative] = hasher.hexdigest()
        finally:
            os.close(fd)

    for relative in paths:
        parent = open_directory(source / Path(relative).parent)
        try:
            copy_entry(parent, Path(relative).name, relative)
        finally:
            os.close(parent)
    return files


def validate_manifest(manifest, sha):
    require(isinstance(manifest, dict), "expected a manifest object")
    require(set(manifest) == {"version", "upstream_sha", "base_sha", "image", "patch_sha256", "source_url", "files"}, "unexpected manifest fields")
    require(manifest["version"] == 1 and manifest["upstream_sha"] == sha, "candidate SHA mismatch")
    require(isinstance(manifest["base_sha"], str) and SHA.fullmatch(manifest["base_sha"]), "invalid base SHA")
    require(isinstance(manifest["image"], str) and IMAGE.fullmatch(manifest["image"]), "invalid image digest")
    require(isinstance(manifest["patch_sha256"], str) and DIGEST.fullmatch(manifest["patch_sha256"]), "invalid patch digest")
    require(isinstance(manifest["source_url"], str) and (manifest["source_url"] == "self" or SOURCE.fullmatch(manifest["source_url"])), "invalid immutable source URL")
    require(isinstance(manifest["files"], dict) and 0 < len(manifest["files"]) <= MAX_FILES, "invalid file list")
    for name, checksum in manifest["files"].items():
        require(isinstance(name, str) and ".." not in Path(name).parts and not name.startswith("/"), "invalid manifest path")
        require(any(name == p or name.startswith(p + "/") for p in PATHS + OPTIONAL_PATHS), "path outside payload")
        require(isinstance(checksum, str) and DIGEST.fullmatch(checksum), "invalid file digest")
    require(all(any(name == p or name.startswith(p + "/") for name in manifest["files"]) for p in PATHS), "missing required payload")


def verify_source_payload(sha, patch, candidate, files, repo=None, environment=None, archive=None):
    with tempfile.TemporaryDirectory(prefix="upstream-index-") as temporary:
        environment = {**(os.environ if environment is None else environment), "GIT_INDEX_FILE": str(Path(temporary) / "index")}
        git = ["/usr/bin/git", "-c", "core.hooksPath=/dev/null"]
        options = {"env": environment, "cwd": repo, "timeout": 120, "stderr": subprocess.PIPE}
        subprocess.run([*git, "read-tree", sha], **options, check=True, stdout=subprocess.PIPE)
        subprocess.run([*git, "apply", "--cached", "--whitespace=nowarn", str(patch)], **options, check=True, stdout=subprocess.PIPE)
        source_paths = tuple(path for path in PATHS + OPTIONAL_PATHS if path != "apps/web/dist")
        listing = subprocess.check_output([*git, "ls-files", "--stage", "-z", "--", *source_paths], **options)
        expected = {}
        for record in listing.split(b"\0"):
            if not record:
                continue
            metadata, name = record.split(b"\t", 1)
            mode, object_id, stage_number = metadata.decode("ascii").split()
            require(mode in ("100644", "100755") and stage_number == "0", "source tree has unsupported entries")
            expected[name.decode("utf-8")] = object_id
        actual = {name for name in files if not name.startswith("apps/web/dist/")}
        require(set(expected) == actual, "source file list differs from upstream plus the published patch")
        algorithm = subprocess.check_output([*git, "rev-parse", "--show-object-format"], **options, text=True).strip()
        require(algorithm in ("sha1", "sha256"), "unsupported Git object format")
        for name, object_id in expected.items():
            path = candidate / name
            hasher = hashlib.new(algorithm)
            hasher.update(f"blob {path.stat().st_size}\0".encode())
            with path.open("rb") as source:
                while block := source.read(1024 * 1024):
                    hasher.update(block)
            require(hasher.hexdigest() == object_id, "source bytes differ from upstream plus the published patch")
        if archive is not None:
            archive_index(git, options, archive)


def archive_index(git, options, archive):
    listing = subprocess.check_output([*git, "ls-files", "--stage", "-z"], **options)
    entries = []
    for record in listing.split(b"\0"):
        if not record:
            continue
        metadata, name = record.split(b"\t", 1)
        mode, object_id, stage_number = metadata.decode("ascii").split()
        path = name.decode("utf-8")
        require(mode in ("100644", "100755") and stage_number == "0", "archive has unsupported source entries")
        require(not path.startswith("/") and ".." not in Path(path).parts and "\\" not in path, "unsafe archive path")
        entries.append((path, mode, object_id))
    require(len(entries) <= MAX_FILES, "source archive has too many entries")
    with tempfile.TemporaryFile() as blobs:
        subprocess.run([*git, "cat-file", "--batch"], **options, check=True,
                       input="".join(f"{entry[2]}\n" for entry in entries).encode(), stdout=blobs)
        require(blobs.tell() <= MAX_BYTES + MAX_FILES * 100, "source archive exceeds size limit")
        blobs.seek(0)
        total = 0
        with tarfile.open(archive, "w") as output:
            for path, mode, object_id in entries:
                found_id, kind, length = blobs.readline().decode("ascii").split()
                size = int(length)
                total += size
                require(found_id == object_id and kind == "blob" and total <= MAX_BYTES, "invalid source blob")
                info = tarfile.TarInfo(path)
                info.size = size
                info.mode = 0o755 if mode == "100755" else 0o644
                output.addfile(info, blobs)
                require(blobs.read(1) == b"\n", "invalid source blob boundary")


def verify_frozen_source(manifest, candidate):
    public_patch = read_patch(candidate / "source.patch") if manifest["source_url"] == "self" else verify_public_source(manifest)
    require(hashlib.sha256(public_patch).hexdigest() == manifest["patch_sha256"], "frozen patch digest mismatch")
    with tempfile.TemporaryDirectory(prefix=".source-check-", dir=RELEASES) as temporary:
        repo = Path(temporary) / "repo"
        patch = Path(temporary) / "published.patch"
        patch.write_bytes(public_patch)
        environment = isolated_git_environment()
        git = ["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always"]
        subprocess.run([*git, "init", "-q", str(repo)], env=environment, check=True, timeout=20, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        subprocess.run([*git, "-C", str(repo), "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules",
                        "https://github.com/agentes-chat/agentes-chat.git", manifest["upstream_sha"]],
                       env=environment, check=True, timeout=180, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        archive = Path(temporary) / "source.tar" if manifest["source_url"] == "self" else None
        verify_source_payload(manifest["upstream_sha"], patch, candidate, manifest["files"], repo, environment, archive)
        if archive is not None:
            with tarfile.open(archive, "a") as source_archive:
                info = tarfile.TarInfo("synara-source.patch")
                info.size = len(public_patch)
                info.mode = 0o644
                source_archive.addfile(info, io.BytesIO(public_patch))
            output = candidate / "apps/web/dist/upstream-source" / f"{manifest['upstream_sha']}-{manifest['patch_sha256']}.tar.gz"
            require(not output.parent.exists(), "candidate reserves root-generated source directory")
            output.parent.mkdir()
            with archive.open("rb") as source, output.open("xb") as target:
                with gzip.GzipFile(filename="", mode="wb", fileobj=target, mtime=0) as compressed:
                    shutil.copyfileobj(source, compressed)
            output.chmod(0o644)


def isolated_git_environment():
    return {**ENV, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_TERMINAL_PROMPT": "0", "GIT_LFS_SKIP_SMUDGE": "1", "GIT_ATTR_NOSYSTEM": "1"}


def stage(sha, image, base, patch, source_url):
    require(os.geteuid() != 0, "stage and build only as the unprivileged runner")
    require(IMAGE.fullmatch(image) and SHA.fullmatch(base) and (source_url == "self" or SOURCE.fullmatch(source_url)), "use a full base SHA, pinned image and immutable source URL")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    require(head == sha, "current checkout HEAD must be the candidate upstream SHA")
    subprocess.run(["git", "merge-base", "--is-ancestor", base, sha], check=True)
    patch = Path(patch).resolve(strict=True)
    subprocess.run(["git", "apply", "--reverse", "--check", str(patch)], check=True)
    STAGING.mkdir(parents=True, exist_ok=True, mode=0o700)
    destination = STAGING / sha
    require(not destination.exists(), "candidate already staged; choose a new SHA or remove your old stage first")
    temporary = Path(tempfile.mkdtemp(prefix=".stage-", dir=STAGING))
    try:
        paths = PATHS + tuple(p for p in OPTIONAL_PATHS if Path(p).exists())
        manifest = {"version": 1, "upstream_sha": sha, "base_sha": base, "image": image,
                    "patch_sha256": hashlib.sha256(patch.read_bytes()).hexdigest(),
                    "source_url": source_url,
                    "files": copy_payload(Path.cwd(), temporary, paths)}
        verify_source_payload(sha, patch, temporary, manifest["files"])
        validate_manifest(manifest, sha)
        if source_url == "self":
            write_private_bytes(temporary / "source.patch", patch.read_bytes())
        write_private(temporary / "manifest.json", manifest)
        temporary.rename(destination)
        print(f"staged {sha} manifest {digest(manifest)}")
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def freeze(sha, expected):
    require(DIGEST.fullmatch(expected), "expected the reviewed manifest SHA-256")
    manifest = read_json(STAGING / sha / "manifest.json")
    validate_manifest(manifest, sha)
    require(digest(manifest) == expected, "manifest differs from owner-reviewed digest")
    release = RELEASES / f"{sha}-{expected}"
    if release.exists():
        root_owned(release, directory=True)
        frozen = read_json(release / "manifest.json", private=True)
        require(digest(frozen) == expected, "existing frozen snapshot differs")
        print(f"frozen {sha} manifest {expected}")
        return
    temporary = Path(tempfile.mkdtemp(prefix=".freeze-", dir=RELEASES))
    try:
        paths = PATHS + tuple(p for p in OPTIONAL_PATHS if any(name == p or name.startswith(p + "/") for name in manifest["files"]))
        require(copy_payload(STAGING / sha, temporary, paths) == manifest["files"], "payload differs from approved manifest")
        if manifest["source_url"] == "self":
            write_private_bytes(temporary / "source.patch", read_patch(STAGING / sha / "source.patch"))
        verify_frozen_source(manifest, temporary)
        for directory, _, _ in os.walk(temporary):
            Path(directory).chmod(0o755)
        write_private(temporary / "manifest.json", manifest)
        temporary.rename(release)
        print(f"frozen {sha} manifest {expected}")
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def approve(sha, expected):
    require(DIGEST.fullmatch(expected), "expected the reviewed manifest SHA-256")
    release = RELEASES / f"{sha}-{expected}"
    root_owned(release, directory=True)
    manifest = read_json(release / "manifest.json", private=True)
    validate_manifest(manifest, sha)
    require(digest(manifest) == expected, "frozen manifest differs from owner-reviewed digest")
    write_private(APPROVALS / f"{sha}.json", {"sha": sha, "manifest": expected, "expires": int(time.time()) + 86400, "issued_ns": time.time_ns()})
    print(f"approved {sha} manifest {expected}; expires in 24 hours")


def rendered_config(config, release, image):
    require(config.get("name") == "synara-agentes", "unexpected Compose project")
    service = config["services"][SERVICE]
    found = set()
    for volume in service.get("volumes", []):
        target = volume.get("target", "")
        if not target.startswith("/app/"):
            continue
        relative = target[len("/app/"):]
        require(relative in PATHS + OPTIONAL_PATHS and relative not in found, "unexpected or duplicate application mount")
        require(volume.get("type") == "bind" and volume.get("read_only") is True, "application mounts must be read-only binds")
        source = volume.get("source", "")
        allowed = any(source == str(HOME / root / relative) for root in ("build-shared-login", "build-model-policy", "build-cross-device-accounts"))
        if source.startswith(str(RELEASES) + "/"):
            suffix = source[len(str(RELEASES)) + 1:]
            release_name, separator, payload = suffix.partition("/")
            allowed = bool(re.fullmatch(r"[0-9a-f]{40}-[0-9a-f]{64}", release_name) and separator and payload == relative)
        require(allowed, "unexpected existing mount source")
        require((release / relative).exists(), "release lacks a mounted path")
        volume["source"] = str(release / relative)
        found.add(relative)
    require(set(PATHS).issubset(found), "required production mounts are missing")
    for relative in OPTIONAL_PATHS:
        if relative not in found and (release / relative).is_dir():
            service["volumes"].append({"type": "bind", "source": str(release / relative),
                                       "target": "/app/" + relative, "read_only": True})
    service["image"] = image
    return config


def docker(*args, capture=False):
    result = subprocess.run(["/usr/bin/docker", "compose", "--project-directory", str(HOME), "-f", str(HOME / "compose.yml"), *args],
                            cwd=HOME, env=ENV, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return result.stdout if capture else None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("unexpected redirect while verifying public source")


def verify_public_source(manifest):
    match = SOURCE.fullmatch(manifest["source_url"])
    require(match is not None, "invalid source URL")
    url = f"https://gitlab.com/NotTrap/synara/-/raw/{match[1]}/extensions/agent-events/agentes-chat.patch"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(url, timeout=30) as response:
        require(response.status == 200, "public patch is unavailable")
        patch = response.read(16 * 1024 * 1024 + 1)
    require(len(patch) <= 16 * 1024 * 1024, "public patch is too large")
    require(hashlib.sha256(patch).hexdigest() == manifest["patch_sha256"], "published patch differs from approved patch")
    return patch


def source_environment(previous, source_url):
    lines = previous.decode("utf-8").splitlines()
    result = [line for line in lines if not re.match(r"^\s*(?:export\s+)?SOURCE_URL\s*=", line)]
    return ("\n".join(result) + f"\nSOURCE_URL={source_url}\n").encode("utf-8")


def self_source_url(manifest, config):
    origin = config["services"][SERVICE].get("environment", {}).get("PUBLIC_URL")
    require(isinstance(origin, str), "trusted PUBLIC_URL is missing")
    parts = urllib.parse.urlsplit(origin)
    require(parts.scheme == "https" and parts.netloc and parts.path in ("", "/") and not parts.query and not parts.fragment
            and parts.username is None and parts.password is None, "trusted PUBLIC_URL must be an HTTPS origin")
    return f"{origin.rstrip('/')}/upstream-source/{manifest['upstream_sha']}-{manifest['patch_sha256']}.tar.gz"


def deploy(sha):
    approval_path = APPROVALS / f"{sha}.json"
    approval = read_json(approval_path, private=True)
    require(isinstance(approval, dict) and set(approval) == {"sha", "manifest", "expires", "issued_ns"} and approval["sha"] == sha, "invalid approval")
    require(isinstance(approval["manifest"], str) and DIGEST.fullmatch(approval["manifest"]), "invalid approval digest")
    require(isinstance(approval["issued_ns"], int) and approval["issued_ns"] > 0, "invalid approval generation")
    require(isinstance(approval["expires"], int) and time.time() < approval["expires"] <= time.time() + 86400, "approval expired")
    release = RELEASES / f"{sha}-{approval['manifest']}"
    root_owned(release, directory=True)
    manifest = read_json(release / "manifest.json", private=True)
    validate_manifest(manifest, sha)
    require(digest(manifest) == approval["manifest"], "frozen manifest changed")
    root_owned(HOME / "backup.sh")
    consumed = APPROVALS / f"{sha}.{approval['issued_ns']}.used.json"
    require(not consumed.exists(), "approval already consumed")
    approval_path.rename(consumed)
    parent = open_directory(APPROVALS)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)
    # Consume before any external action: failed attempts need fresh owner approval.
    if manifest["source_url"] != "self":
        verify_public_source(manifest)
    config = rendered_config(json.loads(docker("config", "--format", "json", capture=True)), release, manifest["image"])
    source_url = self_source_url(manifest, config) if manifest["source_url"] == "self" else manifest["source_url"]
    config["services"][SERVICE].setdefault("environment", {})["SOURCE_URL"] = source_url
    subprocess.run(["/bin/bash", str(HOME / "backup.sh")], cwd=HOME, env=ENV, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    previous = (HOME / "compose.yml").read_bytes()
    backup = APPROVALS / f"{sha}.{approval['issued_ns']}.previous-compose.yml"
    with backup.open("xb") as output:
        output.write(previous)
    backup.chmod(0o600)
    write_private_bytes(APPROVALS / f"{sha}.{approval['issued_ns']}.previous.env", (HOME / ".env").read_bytes())
    write_private_bytes(HOME / ".env", source_environment((HOME / ".env").read_bytes(), source_url))
    write_private(HOME / "compose.yml", config)
    try:
        docker("up", "-d", "--no-deps", "--wait", "--wait-timeout", "120", SERVICE)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        with opener.open("http://127.0.0.1:8790/", timeout=15) as response:
            require(response.status == 200, "application HTTP check failed")
    except BaseException:
        # Database migrations may already have run; do not automatically start old code.
        print("deployment failed; owner must assess DB migrations before restoring the saved Compose file", file=sys.stderr)
        raise
    print(f"deployed {sha}; Compose running and HTTP root returned 200; verify authenticated flows")


@contextlib.contextmanager
def root_lock():
    require(os.geteuid() == 0, "owner approval and deployment require the installed root helper")
    root_owned(HOME, directory=True)
    os.umask(0o077)
    for path in (HOME / "compose.yml", HOME / ".env"):
        root_owned(path)
        require(not path.stat().st_mode & 0o077, "production configuration must be private")
    for path, mode in ((RELEASES, 0o755), (APPROVALS, 0o700)):
        created = not path.exists()
        path.mkdir(mode=mode, exist_ok=True)
        if created:
            path.chmod(mode)
        root_owned(path, directory=True)
        if path == RELEASES:
            path.chmod(0o755)
        if path == APPROVALS:
            require(not path.stat().st_mode & 0o077, "approval directory must be private")
    fd = os.open(APPROVALS / ".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def main(argv):
    require(len(argv) >= 2 and SHA.fullmatch(argv[1]), "use a complete lowercase 40-character candidate SHA")
    command, sha = argv[:2]
    if command == "stage" and len(argv) == 6:
        stage(sha, *argv[2:])
    elif command in ("freeze", "approve") and len(argv) == 3:
        with root_lock():
            (freeze if command == "freeze" else approve)(sha, argv[2])
    elif command == "deploy" and len(argv) == 2:
        with root_lock():
            deploy(sha)
    else:
        raise ValueError("usage: stage SHA IMAGE BASE_SHA PATCH SOURCE_URL | freeze SHA MANIFEST_DIGEST | approve SHA MANIFEST_DIGEST | deploy SHA")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        # Child output may contain private configuration; never forward it to bot logs.
        print(f"maintainer failed: {type(error).__name__}: " + (str(error) if isinstance(error, ValueError) else "operation failed; inspect privately as owner"), file=sys.stderr)
        sys.exit(1)
