"""Read-only Gmail polling using the existing Workspace MCP encrypted OAuth store."""

import asyncio
import html
import hashlib
import json
import os
from email.utils import parseaddr
from pathlib import Path
import sys
import time
import signal
from datetime import datetime, timezone

# Distinct exit codes let the Node side classify a failure without reading any output.
EXIT_CODES = {"auth_expired": 3, "transient": 4, "not_connected": 5}


class GmailSourceError(Exception):
    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


def failure_kind(error):
    """Return only a failure class; never the message, which can carry account data."""
    if isinstance(error, GmailSourceError):
        return error.kind
    # Match by name so classification does not import google-auth/requests.
    names = {cls.__name__ for cls in type(error).__mro__}
    if "RefreshError" in names:
        return "auth_expired" if "invalid_grant" in str(error) else "transient"
    if names & {"RequestException", "TransportError", "TimeoutError", "ConnectionError"}:
        return "transient"
    return "failed"


def matches(filters, event):
    return (
        (not filters.get("from") or parseaddr(event["from"])[1].lower() in [value.strip().lower() for value in filters["from"]])
        and (not filters.get("subjectContains") or any(value.lower() in event["subject"].lower() for value in filters["subjectContains"]))
        and (not filters.get("labelsAll") or all(value in event["labels"] for value in filters["labelsAll"]))
    )


async def google_session(account):
    from auth.oauth_config import get_oauth_config
    from core.storage import make_sanitized_file_store
    from cryptography.fernet import Fernet
    from fastmcp.server.auth.jwt_issuer import derive_jwt_key
    from fastmcp.server.auth.oauth_proxy.models import UpstreamTokenSet
    from google.auth.transport.requests import AuthorizedSession
    from google.oauth2.credentials import Credentials
    from key_value.aio.adapters.pydantic import PydanticAdapter
    from key_value.aio.wrappers.encryption import FernetEncryptionWrapper

    config = get_oauth_config()
    override = os.getenv("FASTMCP_SERVER_AUTH_GOOGLE_JWT_SIGNING_KEY", "").strip()
    signing_key = derive_jwt_key(low_entropy_material=override, salt="fastmcp-jwt-signing-key") if override else derive_jwt_key(high_entropy_material=config.client_secret, salt="fastmcp-jwt-signing-key")
    encryption_key = derive_jwt_key(high_entropy_material=signing_key.decode(), salt="fastmcp-storage-encryption-key")
    directory = Path(os.getenv("WORKSPACE_MCP_OAUTH_PROXY_DISK_DIRECTORY") or str(Path(os.getenv("FASTMCP_HOME", "~/.fastmcp")).expanduser() / "oauth-proxy"))
    encrypted_store = FernetEncryptionWrapper(key_value=make_sanitized_file_store(str(directory)), fernet=Fernet(encryption_key))
    store = PydanticAdapter(
        key_value=encrypted_store,
        pydantic_model=UpstreamTokenSet,
        default_collection="mcp-upstream-tokens",
        raise_on_validation_error=True,
    )
    # Keep refreshes in a separate encrypted cache, leaving the MCP session intact.
    failures = set()
    for path in sorted((directory / "mcp-upstream-tokens").glob("*.json")):
        token = await store.get(key=path.stem)
        if not token or not token.refresh_token:
            continue
        cache_key = hashlib.sha256((token.upstream_token_id + token.refresh_token).encode()).hexdigest()
        cached = await encrypted_store.get(key=cache_key, collection="synara-events-gmail-cache")
        access_token = cached["token"] if cached else token.access_token
        expires_at = cached["expiresAt"] if cached else token.expires_at
        credential = Credentials(
            token=access_token, refresh_token=token.refresh_token,
            token_uri="https://oauth2.googleapis.com/token", client_id=config.client_id,
            client_secret=config.client_secret, scopes=token.scope.split(),
            expiry=datetime.fromtimestamp(expires_at, timezone.utc).replace(tzinfo=None),
        )
        session = AuthorizedSession(credential)
        try:
            response = session.get("https://gmail.googleapis.com/gmail/v1/users/me/profile", timeout=12)
            if response.ok and response.json().get("emailAddress", "").lower() == account.lower():
                if credential.token != access_token:
                    refreshed_expiry = credential.expiry.replace(tzinfo=timezone.utc).timestamp()
                    await encrypted_store.put(key=cache_key, value={"token": credential.token, "expiresAt": refreshed_expiry}, collection="synara-events-gmail-cache", ttl=max(1, refreshed_expiry - time.time()))
                return session, response.json()
            if not response.ok:
                failures.add("transient")
        except Exception as error:
            failures.add(failure_kind(error))
        session.close()
    # A token that failed may belong to the selected account, so it outranks "not connected".
    raise GmailSourceError(next((kind for kind in ["transient", "auth_expired", "failed"] if kind in failures), "not_connected"))


def api(session, resource, params=None):
    response = session.get(f"https://gmail.googleapis.com/gmail/v1/users/me/{resource}", params=params, timeout=12)
    if response.status_code == 404:
        return None
    response.raise_for_status()
    return response.json()


def collect_ids(session, cursor, profile):
    ids = set()
    page_token = None
    for _ in range(10):
        page = api(session, "history", {"startHistoryId": cursor["historyId"], "historyTypes": "messageAdded", "maxResults": 100, "pageToken": page_token})
        if page is None:
            return resync_ids(session, cursor), profile["historyId"]
        for entry in page.get("history", []):
            for added in entry.get("messagesAdded", []):
                ids.add(added["message"]["id"])
        page_token = page.get("nextPageToken")
        if not page_token:
            return sorted(ids), page.get("historyId", profile["historyId"])
    raise RuntimeError("Gmail history backlog exceeds one poll; cursor preserved")


def resync_ids(session, cursor):
    ids = set()
    page_token = None
    for _ in range(10):
        page = api(session, "messages", {"q": f"after:{max(0, int(cursor['checkedAt']) - 120)}", "maxResults": 100, "pageToken": page_token})
        ids.update(message["id"] for message in page.get("messages", []))
        page_token = page.get("nextPageToken")
        if not page_token:
            return sorted(ids)
    raise RuntimeError("Gmail recovery backlog exceeds one poll; cursor preserved")


async def poll(options):
    started = int(time.time())
    session, profile = await google_session(options["account"])
    try:
        cursor = options.get("cursor")
        if cursor is None:
            return {"cursor": {"historyId": profile["historyId"], "checkedAt": started}, "events": []}
        if cursor["historyId"] == profile["historyId"]:
            return {"cursor": {"historyId": profile["historyId"], "checkedAt": started}, "events": []}
        ids, history_id = collect_ids(session, cursor, profile)
        events = []
        for message_id in ids:
            message = api(session, f"messages/{message_id}", {"format": "metadata", "metadataHeaders": ["From", "Subject"]})
            if not message:
                continue  # The message may have been deleted since the history event.
            headers = {item["name"].lower(): item["value"] for item in message.get("payload", {}).get("headers", [])}
            event = {"id": message_id, "threadId": message["threadId"], "from": headers.get("from", "")[:1000], "subject": headers.get("subject", "")[:1000], "labels": message.get("labelIds", []), "snippet": html.unescape(message.get("snippet", ""))[:1600], "at": message.get("internalDate")}
            if matches(options["filters"], event):
                for field in ["snippet", "subject", "from"]:
                    while len(json.dumps(event, ensure_ascii=False)) > 11000 and event[field]:
                        event[field] = event[field][:len(event[field]) // 2]
                events.append(event)
        return {"cursor": {"historyId": history_id, "checkedAt": started}, "events": events}
    finally:
        session.close()


def deadline_expired(*_):
    raise TimeoutError("Gmail poll deadline")


if __name__ == "__main__":
    try:
        signal.signal(signal.SIGALRM, deadline_expired)
        signal.alarm(40)
        print(json.dumps(asyncio.run(poll(json.loads(sys.argv[1])))))
    except Exception as error:
        kind = failure_kind(error)
        print(json.dumps({"error": kind}), file=sys.stderr)
        sys.exit(EXIT_CODES.get(kind, 1))
