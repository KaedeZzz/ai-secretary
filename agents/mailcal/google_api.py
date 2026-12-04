"""Lightweight Google Calendar & Gmail REST client using stdlib + httpx.

Safety red lines enforced at the client layer:
- Gmail: read, archive (remove INBOX/UNREAD only), and create drafts ONLY.
  No send, reply, forward, trash, or permanent delete methods exist.
- Calendar: read calendars/events and create personal events (sendUpdates=none) ONLY.
  No delete or external attendee invite methods exist.
"""

from __future__ import annotations

import base64
import html
import os
import re
import secrets
import urllib.parse
import webbrowser
from datetime import datetime, timedelta, timezone
from email.header import Header
from email.mime.text import MIMEText
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
load_dotenv(REPO_ROOT / ".env")

CN_TZ = timezone(timedelta(hours=8))
OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"
OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
GCAL_BASE = "https://www.googleapis.com/calendar/v3"

SCOPES = [
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/calendar.events",
]

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")


def has_google_oauth_creds() -> bool:
    """Return True if all three Google OAuth env vars are present."""
    return all(
        bool((os.getenv(k) or "").strip())
        for k in ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN")
    )


def run_local_oauth_flow(port: int = 8765) -> str:
    """Interactive one-time local OAuth2 flow to obtain a GOOGLE_REFRESH_TOKEN."""
    client_id = (os.getenv("GOOGLE_CLIENT_ID") or "").strip()
    client_secret = (os.getenv("GOOGLE_CLIENT_SECRET") or "").strip()
    if not client_id or not client_secret:
        raise RuntimeError(
            "请先在 .env 中配置 GOOGLE_CLIENT_ID 和 GOOGLE_CLIENT_SECRET（来自 Google Cloud Console 桌面应用凭据）。"
        )

    redirect_uri = f"http://127.0.0.1:{port}/callback"
    state = secrets.token_urlsafe(16)
    params = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(SCOPES),
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
    }
    auth_url = f"{OAUTH_AUTH_URL}?{urllib.parse.urlencode(params)}"
    captured: dict[str, str] = {}

    class _CallbackHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            if qs.get("state", [""])[0] != state:
                self.send_response(400)
                self.end_headers()
                self.wfile.write(b"Invalid OAuth state.")
                return
            if "error" in qs:
                captured["error"] = qs["error"][0]
                self.send_response(400)
                self.end_headers()
                self.wfile.write(f"OAuth error: {captured['error']}".encode("utf-8"))
                return
            captured["code"] = qs.get("code", [""])[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(
                "<h3>授权成功！可以关闭此页面并返回终端查看 GOOGLE_REFRESH_TOKEN。</h3>".encode("utf-8")
            )

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    server = HTTPServer(("127.0.0.1", port), _CallbackHandler)
    print(f"[INFO] 正在打开浏览器完成 Google 授权（回调地址: {redirect_uri}）...")
    print(f"[INFO] 若浏览器未自动打开，请手动访问：\n{auth_url}\n")
    webbrowser.open(auth_url)

    while "code" not in captured and "error" not in captured:
        server.handle_request()
    server.server_close()

    if "error" in captured:
        raise RuntimeError(f"Google OAuth 授权失败: {captured['error']}")

    resp = httpx.post(
        OAUTH_TOKEN_URL,
        data={
            "client_id": client_id,
            "client_secret": client_secret,
            "code": captured["code"],
            "grant_type": "authorization_code",
            "redirect_uri": redirect_uri,
        },
        timeout=20.0,
    )
    resp.raise_for_status()
    token_data = resp.json()
    refresh_token = str(token_data.get("refresh_token", "")).strip()
    if not refresh_token:
        raise RuntimeError(
            "Google 未返回 refresh_token。请到 Google 账号权限页撤销本应用授权后重试一次。"
        )
    return refresh_token


def _decode_b64url(data: str) -> str:
    padded = data + "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8", errors="replace")


def _extract_body_text(payload: dict[str, Any]) -> str:
    mime = str(payload.get("mimeType", "")).lower()
    body_data = (payload.get("body") or {}).get("data")
    if body_data and mime == "text/plain":
        return _WS_RE.sub(" ", _decode_b64url(body_data)).strip()

    parts = payload.get("parts") or []
    plain_chunks: list[str] = []
    html_chunks: list[str] = []
    for part in parts:
        part_mime = str(part.get("mimeType", "")).lower()
        if part_mime.startswith("multipart/"):
            nested = _extract_body_text(part)
            if nested:
                plain_chunks.append(nested)
            continue
        p_data = (part.get("body") or {}).get("data")
        if not p_data:
            continue
        decoded = _decode_b64url(p_data)
        if part_mime == "text/plain":
            plain_chunks.append(decoded)
        elif part_mime == "text/html":
            cleaned = html.unescape(_HTML_TAG_RE.sub(" ", decoded))
            html_chunks.append(cleaned)

    if plain_chunks:
        return _WS_RE.sub(" ", " ".join(plain_chunks)).strip()
    if html_chunks:
        return _WS_RE.sub(" ", " ".join(html_chunks)).strip()
    if body_data:
        cleaned = html.unescape(_HTML_TAG_RE.sub(" ", _decode_b64url(body_data)))
        return _WS_RE.sub(" ", cleaned).strip()
    return ""


class GoogleCloudClient:
    """Minimal stateless Google Calendar & Gmail REST client."""

    def __init__(self) -> None:
        self.client_id = (os.getenv("GOOGLE_CLIENT_ID") or "").strip()
        self.client_secret = (os.getenv("GOOGLE_CLIENT_SECRET") or "").strip()
        self.refresh_token = (os.getenv("GOOGLE_REFRESH_TOKEN") or "").strip()
        if not (self.client_id and self.client_secret and self.refresh_token):
            raise RuntimeError(
                "Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN."
            )
        self._http = httpx.Client(
            timeout=25.0,
            transport=httpx.HTTPTransport(retries=3),
        )
        self._access_token = self._refresh_access_token()

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> GoogleCloudClient:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def _refresh_access_token(self) -> str:
        resp = self._http.post(
            OAUTH_TOKEN_URL,
            data={
                "client_id": self.client_id,
                "client_secret": self.client_secret,
                "refresh_token": self.refresh_token,
                "grant_type": "refresh_token",
            },
        )
        resp.raise_for_status()
        token = str(resp.json().get("access_token", "")).strip()
        if not token:
            raise RuntimeError("Failed to refresh Google OAuth access_token.")
        return token

    @property
    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._access_token}"}

    # -------------------- Google Calendar --------------------

    def list_calendars(self, ignore_names: list[str] | None = None) -> list[dict[str, Any]]:
        ignore_set = {name.strip().lower() for name in (ignore_names or []) if name.strip()}
        resp = self._http.get(f"{GCAL_BASE}/users/me/calendarList", headers=self._headers)
        resp.raise_for_status()
        calendars: list[dict[str, Any]] = []
        for item in resp.json().get("items", []):
            summary = str(item.get("summary", "")).strip()
            if summary.lower() in ignore_set:
                continue
            calendars.append(
                {
                    "id": str(item.get("id", "")),
                    "summary": summary,
                    "primary": bool(item.get("primary", False)),
                }
            )
        return calendars

    def list_events(
        self,
        calendars: list[dict[str, Any]],
        time_min: datetime,
        time_max: datetime,
        max_results: int = 50,
    ) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        for cal in calendars:
            cal_id = urllib.parse.quote(cal["id"], safe="")
            resp = self._http.get(
                f"{GCAL_BASE}/calendars/{cal_id}/events",
                headers=self._headers,
                params={
                    "timeMin": time_min.isoformat(),
                    "timeMax": time_max.isoformat(),
                    "singleEvents": "true",
                    "orderBy": "startTime",
                    "maxResults": max_results,
                },
            )
            if resp.status_code == 404:
                continue
            resp.raise_for_status()
            for ev in resp.json().get("items", []):
                if str(ev.get("status", "")).lower() == "cancelled":
                    continue
                start_obj = ev.get("start") or {}
                end_obj = ev.get("end") or {}
                is_all_day = "date" in start_obj and "dateTime" not in start_obj
                events.append(
                    {
                        "id": str(ev.get("id", "")),
                        "calendar": cal["summary"],
                        "summary": str(ev.get("summary") or "(无标题日程)").strip(),
                        "start": str(start_obj.get("dateTime") or start_obj.get("date") or ""),
                        "end": str(end_obj.get("dateTime") or end_obj.get("date") or ""),
                        "all_day": is_all_day,
                        "location": str(ev.get("location") or "").strip(),
                        "htmlLink": str(ev.get("htmlLink") or "").strip(),
                    }
                )
        events.sort(key=lambda e: e["start"])
        return events

    def create_personal_event(
        self,
        summary: str,
        start_iso: str,
        end_iso: str,
        description: str = "",
        location: str = "",
        calendar_id: str = "primary",
    ) -> dict[str, Any]:
        """Create a personal calendar event with sendUpdates=none (no external invites)."""
        is_date_only = len(start_iso.strip()) == 10 and "T" not in start_iso
        body: dict[str, Any] = {
            "summary": summary.strip(),
            "start": {"date": start_iso.strip()} if is_date_only else {"dateTime": start_iso.strip()},
            "end": {"date": end_iso.strip()} if is_date_only else {"dateTime": end_iso.strip()},
        }
        if description.strip():
            body["description"] = description.strip()
        if location.strip():
            body["location"] = location.strip()

        cal_encoded = urllib.parse.quote(calendar_id, safe="")
        resp = self._http.post(
            f"{GCAL_BASE}/calendars/{cal_encoded}/events",
            headers=self._headers,
            params={"sendUpdates": "none"},
            json=body,
        )
        resp.raise_for_status()
        created = resp.json()
        return {
            "id": str(created.get("id", "")),
            "summary": str(created.get("summary", summary)),
            "start": start_iso,
            "end": end_iso,
            "htmlLink": str(created.get("htmlLink", "")),
        }

    # -------------------- Gmail --------------------

    def list_unread_messages(
        self,
        query: str = "in:inbox is:unread newer_than:3d",
        max_results: int = 30,
    ) -> list[dict[str, Any]]:
        resp = self._http.get(
            f"{GMAIL_BASE}/messages",
            headers=self._headers,
            params={"q": query, "maxResults": max_results},
        )
        resp.raise_for_status()
        raw_refs = resp.json().get("messages", [])
        messages: list[dict[str, Any]] = []
        for ref in raw_refs:
            msg_id = str(ref.get("id", "")).strip()
            if not msg_id:
                continue
            detail_resp = self._http.get(
                f"{GMAIL_BASE}/messages/{msg_id}",
                headers=self._headers,
                params={"format": "full"},
            )
            if detail_resp.status_code != 200:
                continue
            detail = detail_resp.json()
            payload = detail.get("payload") or {}
            hdrs = {
                str(h.get("name", "")).lower(): str(h.get("value", "")).strip()
                for h in (payload.get("headers") or [])
            }
            body_text = _extract_body_text(payload)[:1200]
            messages.append(
                {
                    "id": msg_id,
                    "threadId": str(detail.get("threadId", "")),
                    "from": hdrs.get("from", ""),
                    "subject": hdrs.get("subject", "(无主题)"),
                    "date": hdrs.get("date", ""),
                    "message_id_header": hdrs.get("message-id", ""),
                    "snippet": html.unescape(str(detail.get("snippet", ""))).strip(),
                    "body_excerpt": body_text,
                }
            )
        return messages

    def archive_messages(self, message_ids: list[str]) -> int:
        """Archive and mark read ONLY (removes INBOX & UNREAD labels, never trashes)."""
        clean_ids = [mid.strip() for mid in message_ids if mid and mid.strip()]
        if not clean_ids:
            return 0
        resp = self._http.post(
            f"{GMAIL_BASE}/messages/batchModify",
            headers=self._headers,
            json={"ids": clean_ids, "removeLabelIds": ["INBOX", "UNREAD"]},
        )
        resp.raise_for_status()
        return len(clean_ids)

    def create_draft(
        self,
        to_addr: str,
        subject: str,
        body_text: str,
        thread_id: str = "",
        in_reply_to: str = "",
    ) -> dict[str, Any]:
        """Save a Gmail draft ONLY (never sends)."""
        mime_msg = MIMEText(body_text, "plain", "utf-8")
        mime_msg["To"] = to_addr.strip()
        mime_msg["Subject"] = str(Header(subject.strip(), "utf-8"))
        if in_reply_to.strip():
            mime_msg["In-Reply-To"] = in_reply_to.strip()
            mime_msg["References"] = in_reply_to.strip()

        raw_b64 = base64.urlsafe_b64encode(mime_msg.as_bytes()).decode("ascii")
        payload: dict[str, Any] = {"message": {"raw": raw_b64}}
        if thread_id.strip():
            payload["message"]["threadId"] = thread_id.strip()

        resp = self._http.post(
            f"{GMAIL_BASE}/drafts",
            headers=self._headers,
            json=payload,
        )
        resp.raise_for_status()
        draft = resp.json()
        return {
            "draft_id": str(draft.get("id", "")),
            "to": to_addr,
            "subject": subject,
        }


def detect_calendar_conflicts(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deterministically detect overlapping timed calendar events."""
    timed: list[tuple[datetime, datetime, dict[str, Any]]] = []
    for ev in events:
        if ev.get("all_day"):
            continue
        try:
            start_dt = datetime.fromisoformat(str(ev["start"]).replace("Z", "+00:00"))
            end_dt = datetime.fromisoformat(str(ev["end"]).replace("Z", "+00:00"))
            if end_dt > start_dt:
                timed.append((start_dt, end_dt, ev))
        except ValueError:
            continue

    timed.sort(key=lambda item: item[0])
    conflicts: list[dict[str, Any]] = []
    for i in range(len(timed)):
        s1, e1, ev1 = timed[i]
        for j in range(i + 1, len(timed)):
            s2, e2, ev2 = timed[j]
            if s2 >= e1:
                break
            conflicts.append(
                {
                    "event_a": f"{ev1['summary']} ({ev1['start']})",
                    "event_b": f"{ev2['summary']} ({ev2['start']})",
                }
            )
    return conflicts
