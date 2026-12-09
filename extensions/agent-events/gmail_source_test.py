import importlib.util
from pathlib import Path
import unittest
import asyncio
import json
import subprocess
import sys
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("gmail_source", Path(__file__).with_name("gmail-source.py"))
source = importlib.util.module_from_spec(spec)
spec.loader.exec_module(source)


class GmailSourceTest(unittest.TestCase):
    def test_unchanged_mailbox_uses_profile_without_loading_history(self):
        class Session:
            def close(self):
                pass

        async def session(_):
            return Session(), {"historyId": "20"}

        with patch.object(source, "google_session", session), patch.object(source, "collect_ids") as collect:
            result = asyncio.run(source.poll({"account": "test@example.com", "cursor": {"historyId": "20", "checkedAt": 1}, "filters": {"labelsAll": ["INBOX"]}}))
            self.assertEqual(result["events"], [])
            collect.assert_not_called()

    def test_exact_sender_and_combined_filters(self):
        filters = {"from": ["sender@example.com"], "subjectContains": ["update"], "labelsAll": ["INBOX"]}
        event = {"from": "Person <sender@example.com>", "subject": "UPDATE", "labels": ["INBOX"]}
        self.assertTrue(source.matches(filters, event))
        self.assertFalse(source.matches(filters, {**event, "from": "sender@example.com.bad.test"}))
        self.assertFalse(source.matches(filters, {**event, "subject": "unrelated"}))

    def test_history_pages_deduplicate_messages(self):
        pages = [{"history": [{"messagesAdded": [{"message": {"id": "a"}}]}], "nextPageToken": "next"}, {"history": [{"messagesAdded": [{"message": {"id": "a"}}, {"message": {"id": "b"}}]}], "historyId": "22"}]
        with patch.object(source, "api", side_effect=pages):
            self.assertEqual(source.collect_ids(None, {"historyId": "10"}, {"historyId": "20"}), (["a", "b"], "22"))

    def test_expired_history_recovers_from_last_check(self):
        with patch.object(source, "api", side_effect=[None, {"messages": [{"id": "recent"}]}]) as api:
            self.assertEqual(source.collect_ids(None, {"historyId": "10", "checkedAt": 2000}, {"historyId": "20"}), (["recent"], "20"))
            self.assertEqual(api.call_args.args[2]["q"], "after:1880")

    def test_no_cursor_advancement_when_backlog_is_truncated(self):
        with patch.object(source, "api", return_value={"nextPageToken": "more"}):
            with self.assertRaisesRegex(RuntimeError, "cursor preserved"):
                source.collect_ids(None, {"historyId": "10"}, {"historyId": "20"})

    def test_failure_classes_hide_messages(self):
        class RefreshError(Exception):
            pass

        class RequestException(Exception):
            pass

        self.assertEqual(source.failure_kind(RefreshError("invalid_grant: Token has been expired or revoked.")), "auth_expired")
        self.assertEqual(source.failure_kind(RefreshError("('Unavailable', 503)")), "transient")
        self.assertEqual(source.failure_kind(RequestException("401 Client Error")), "transient")
        self.assertEqual(source.failure_kind(TimeoutError("Gmail poll deadline")), "transient")
        self.assertEqual(source.failure_kind(source.GmailSourceError("not_connected")), "not_connected")
        self.assertEqual(source.failure_kind(KeyError("me@example.com")), "failed")
        self.assertEqual(source.EXIT_CODES, {"auth_expired": 3, "transient": 4, "not_connected": 5})

    def test_poll_turns_new_history_into_filtered_bounded_bridge_events(self):
        # Integrated path the bridge consumes: history -> metadata -> filter -> bounded event + cursor.
        class Session:
            closed = False

            def close(self):
                self.closed = True

        session = Session()

        async def google_session(_):
            return session, {"historyId": "30"}

        messages = {
            "messages/match": {"threadId": "t1", "labelIds": ["INBOX"], "internalDate": "1700000000000", "snippet": "Build &amp; deploy " + "x" * 20000, "payload": {"headers": [{"name": "From", "value": "CI <alerts@example.com>"}, {"name": "Subject", "value": "Build failed"}]}},
            "messages/other": {"threadId": "t2", "labelIds": ["INBOX"], "snippet": "hi", "payload": {"headers": [{"name": "From", "value": "alerts@example.com.attacker.test"}, {"name": "Subject", "value": "Build failed"}]}},
            "messages/deleted": None,
        }

        def api(_session, resource, _params=None):
            if resource == "history":
                return {"history": [{"messagesAdded": [{"message": {"id": "match"}}, {"message": {"id": "other"}}, {"message": {"id": "deleted"}}]}], "historyId": "31"}
            return messages[resource]

        filters = {"from": ["alerts@example.com"], "labelsAll": ["INBOX"]}
        with patch.object(source, "google_session", google_session), patch.object(source, "api", api):
            result = asyncio.run(source.poll({"account": "me@example.com", "cursor": {"historyId": "20", "checkedAt": 1}, "filters": filters}))
        self.assertTrue(session.closed)
        self.assertEqual(result["cursor"]["historyId"], "31")
        self.assertEqual([event["id"] for event in result["events"]], ["match"])
        event = result["events"][0]
        # Same field names the Node matcher and delivery envelope read.
        self.assertEqual({key: event[key] for key in ["threadId", "from", "subject", "labels", "at"]}, {"threadId": "t1", "from": "CI <alerts@example.com>", "subject": "Build failed", "labels": ["INBOX"], "at": "1700000000000"})
        self.assertTrue(event["snippet"].startswith("Build & deploy"))
        self.assertLessEqual(len(json.dumps(event, ensure_ascii=False)), 11000)

    def test_first_poll_baselines_without_events(self):
        class Session:
            def close(self):
                pass

        async def google_session(_):
            return Session(), {"historyId": "40"}

        with patch.object(source, "google_session", google_session), patch.object(source, "api") as api:
            result = asyncio.run(source.poll({"account": "me@example.com", "filters": {"labelsAll": ["INBOX"]}}))
        self.assertEqual(result["events"], [])
        self.assertEqual(result["cursor"]["historyId"], "40")
        api.assert_not_called()

    def test_stdin_invocation_like_bridge_reports_only_class(self):
        # The bridge runs `python - <options>` with this file on stdin (docker exec -i); mirror that.
        account = "private.person@example.com"
        helper = Path(__file__).with_name("gmail-source.py").read_text(encoding="utf8") + "\n"
        options = json.dumps({"account": account, "cursor": {"historyId": "1", "checkedAt": 1}, "filters": {"labelsAll": ["INBOX"]}})
        result = subprocess.run([sys.executable, "-I", "-", options], input=helper, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(json.loads(result.stderr), {"error": "failed"})
        self.assertNotIn(account, result.stderr)

    def test_cli_failure_reports_only_class(self):
        # Without the Workspace MCP packages the read fails; output must hold only the class.
        account = "private.person@example.com"
        result = subprocess.run([sys.executable, str(Path(__file__).with_name("gmail-source.py")), json.dumps({"account": account, "filters": {"labelsAll": ["INBOX"]}})], capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stderr), {"error": "failed"})
        self.assertNotIn(account, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
