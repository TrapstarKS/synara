import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("watcher", Path(__file__).with_name("watcher.py"))
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)

SHA = "a" * 40
DIGEST = "b" * 64
CONFIG = {"orgId": "11111111-1111-1111-1111-111111111111", "ownerId": "OwnerExample_1",
          "agentId": "22222222-2222-2222-2222-222222222222", "dmId": "33333333-3333-3333-3333-333333333333"}
MESSAGE = {"id": "44444444-4444-4444-4444-444444444444", "createdAt": 101}


class WatcherTests(unittest.TestCase):
    def state(self):
        return {"version": 1, "usedMessages": [], "candidates": {f"{SHA}:{DIGEST}":
                {"sha": SHA, "digest": DIGEST, "frozenAt": 100, "status": "awaiting_approval"}}}

    def test_query_is_exact_owner_direct_message_after_freeze(self):
        query = w.approval_query(CONFIG, SHA, DIGEST, 100)
        for required in ("m.author_type = 'person'", "m.author_user_id = 'OwnerExample_1'", "m.thread_id IS NULL",
                         "m.deleted_at IS NULL", "m.edited_at IS NULL", "(m.meta - 'clientId') = '{}'::jsonb",
                         "m.created_at > to_timestamp(100.000000)", f"m.body = '/autorizar-upstream {SHA} {DIGEST}'",
                         "default_transaction_read_only = on", "c.kind = 'dm'", "LIMIT 1"):
            self.assertIn(required, query)

    def test_rejects_sql_injection_and_bad_candidate(self):
        for key in CONFIG:
            config = dict(CONFIG)
            config[key] = "'; DROP TABLE messages; --"
            with self.subTest(key=key), self.assertRaises(ValueError):
                w.approval_query(config, SHA, DIGEST, 100)
        with self.assertRaises(ValueError):
            w.approval_query(CONFIG, "../root", DIGEST, 100)

    def test_consumes_owner_message_before_any_deploy_action(self):
        state = self.state()
        calls = []
        def run(command, sha, checksum=None):
            self.assertEqual(state["usedMessages"], [MESSAGE["id"]])
            self.assertEqual(state["candidates"][f"{SHA}:{DIGEST}"]["status"], "deploying")
            calls.append((command, sha, checksum))
        with patch.object(w, "latest_approval", return_value=MESSAGE), patch.object(w, "save"), patch.object(w, "run_helper", side_effect=run):
            w.tick(CONFIG, state)
        self.assertEqual(calls, [("approve", SHA, DIGEST), ("deploy", SHA, None)])
        self.assertEqual(state["current"]["sha"], SHA)
        self.assertEqual(state["candidates"][f"{SHA}:{DIGEST}"]["status"], "deployed")

    def test_failure_requires_new_message_and_interrupted_attempt_is_not_replayed(self):
        state = self.state()
        with patch.object(w, "latest_approval", return_value=MESSAGE), patch.object(w, "save"), \
                patch.object(w, "run_helper", side_effect=subprocess.CalledProcessError(1, "helper")):
            w.tick(CONFIG, state)
        self.assertEqual(state["candidates"][f"{SHA}:{DIGEST}"]["status"], "failed")
        with patch.object(w, "latest_approval", return_value=MESSAGE), patch.object(w, "save"), \
                patch.object(w, "publish"), patch.object(w, "discover", return_value=None), patch.object(w, "run_helper") as helper:
            w.tick(CONFIG, state)
            helper.assert_not_called()
        state["candidates"][f"{SHA}:{DIGEST}"]["status"] = "deploying"
        with patch.object(w, "latest_approval", return_value=MESSAGE), patch.object(w, "save"), \
                patch.object(w, "publish"), patch.object(w, "discover", return_value=None), patch.object(w, "run_helper") as helper:
            w.tick(CONFIG, state)
            helper.assert_not_called()
        self.assertEqual(state["candidates"][f"{SHA}:{DIGEST}"]["status"], "interrupted")

    def test_freeze_time_only_published_after_helper_succeeds(self):
        state = {"version": 1, "usedMessages": [], "candidates": {}}
        entry = {"sha": SHA, "digest": DIGEST, "status": "freezing", "createdAt": 50}
        def freeze(*args):
            self.assertNotIn("frozenAt", entry)
        with patch.object(w, "save"), patch.object(w, "discover", return_value=(f"{SHA}:{DIGEST}", entry)), \
                patch.object(w, "run_helper", side_effect=freeze), patch.object(w.time, "time", return_value=150):
            w.tick(CONFIG, state)
        self.assertEqual(entry["frozenAt"], 150)
        self.assertEqual(entry["status"], "awaiting_approval")

    def test_public_status_replaces_symlink_without_touching_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            secret = root / "private"
            secret.write_text("private")
            public = root / "status.json"
            public.symlink_to(secret)
            state = self.state()
            state["usedMessages"].append(MESSAGE["id"])
            with patch.object(w, "PUBLIC", public):
                w.publish(state)
            self.assertEqual(secret.read_text(), "private")
            self.assertFalse(public.is_symlink())
            result = json.loads(public.read_text())
            self.assertNotIn("usedMessages", result)
            self.assertNotIn(MESSAGE["id"], public.read_text())
            self.assertEqual(public.stat().st_mode & 0o777, 0o644)


if __name__ == "__main__":
    unittest.main()
