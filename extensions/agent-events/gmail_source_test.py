import importlib.util
from pathlib import Path
import unittest
import asyncio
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


if __name__ == "__main__":
    unittest.main()
