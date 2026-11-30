"""iCloud Mail IMAP fetcher reading password safely from macOS Keychain with SQLite caching."""

from __future__ import annotations

import email
import imaplib
import os
import re
import sqlite3
import subprocess
from datetime import datetime, timedelta, timezone
from email.header import decode_header
from email.message import Message
from pathlib import Path

from .config import get_icloud_account
from .email_parser import ParsedEmailEvent, parse_email_datetime, parse_order_email
from .gmail_client import _open_cache, get_sync_lookback_days, record_sync_watermark

ICLOUD_KEYCHAIN_SERVICE = "order-tracker-icloud"
IMAP_HOST = "imap.mail.me.com"
IMAP_PORT = 993

SUBJECT_FILTER_RE = re.compile(
    r"\b(order|shipped|dispatched|delivery|tracking|parcel|delivered|shipment|arriving|package|"
    r"on its way|on the way|out for delivery|ready to collect|ready for collection|ready for pickup|"
    r"we['’]?ve got your|we['’]?re expecting|kit\s+(?:has\s+been\s+)?registered)\b",
    re.I,
)


def _decode_mime_header(value: str | None) -> str:
    if not value:
        return ""
    parts = []
    for chunk, charset in decode_header(value):
        if isinstance(chunk, bytes):
            parts.append(chunk.decode(charset or "utf-8", errors="replace"))
        else:
            parts.append(chunk)
    return "".join(parts)


def get_icloud_app_password(account: str | None = None) -> str | None:
    """Read Apple App-Specific Password from environment or macOS Keychain."""
    resolved = (account or get_icloud_account()).strip()
    if not resolved:
        raise RuntimeError("No iCloud account configured in data/config.json")
    env_pw = os.environ.get("ICLOUD_APP_PASSWORD", "").strip()
    if env_pw:
        return env_pw
    res = subprocess.run(
        ["security", "find-generic-password", "-s", ICLOUD_KEYCHAIN_SERVICE, "-a", resolved, "-w"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return None
    pw = res.stdout.strip()
    return pw or None


def _extract_email_bodies(msg: Message) -> tuple[str, str]:
    plain_parts: list[str] = []
    html_parts: list[str] = []
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_disposition() == "attachment":
                continue
            ctype = (part.get_content_type() or "").lower()
            if ctype not in ("text/plain", "text/html"):
                continue
            payload = part.get_payload(decode=True)
            if not payload:
                continue
            charset = part.get_content_charset() or "utf-8"
            text = payload.decode(charset, errors="replace")
            if ctype == "text/plain":
                plain_parts.append(text)
            else:
                html_parts.append(text)
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            charset = msg.get_content_charset() or "utf-8"
            text = payload.decode(charset, errors="replace")
            if (msg.get_content_type() or "").lower() == "text/html":
                html_parts.append(text)
            else:
                plain_parts.append(text)
    return "\n".join(plain_parts), "\n".join(html_parts)


def _discover_mailboxes(imap: imaplib.IMAP4_SSL) -> list[str]:
    status, lines = imap.list()
    if status != "OK" or not lines:
        return ["INBOX"]
    found: list[str] = []
    seen_lower: set[str] = set()
    for raw in lines:
        line = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
        if any(flag in line for flag in ("\\Noselect", "\\Junk", "\\Trash", "\\Sent", "\\Drafts")):
            continue
        m = re.search(r'"([^"]+)"\s*$|(\S+)\s*$', line)
        if not m:
            continue
        box = (m.group(1) or m.group(2) or "").strip()
        low = box.lower()
        is_archive = "\\Archive" in line or low in ("inbox", "archive", "archived")
        is_order_folder = any(kw in low for kw in ("order", "shopping", "receipt"))
        if (is_archive or is_order_folder) and low not in seen_lower:
            seen_lower.add(low)
            found.append(box)
    return found or ["INBOX"]


def _cache_icloud_message(
    conn: sqlite3.Connection,
    account: str,
    cache_id: str,
    msg_id: str,
    from_h: str,
    subj: str,
    date_h: str,
    plain_b: str,
    html_b: str,
) -> None:
    conn.execute(
        """
        INSERT OR REPLACE INTO cached_emails (
            account, message_id, thread_id, from_header, subject, date_header,
            internal_ms, plain_body, html_body, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            account,
            cache_id,
            msg_id,
            from_h,
            subj,
            date_h,
            "",
            plain_b,
            html_b,
            datetime.now(timezone.utc).isoformat(),
        ),
    )


def fetch_icloud_events(
    account: str | None = None,
    days: int = 183,
    cache_path: Path = Path("data/email_cache.sqlite"),
    full: bool = False,
) -> list[ParsedEmailEvent]:
    """Fetch and parse order/shipping emails from iCloud Mail via IMAP."""
    account = (account or get_icloud_account()).strip()
    if not account:
        raise RuntimeError("No iCloud account configured in data/config.json")
    password = get_icloud_app_password(account)
    if not password:
        print(
            f"[icloud] Skipping {account}: no macOS Keychain password found for service '{ICLOUD_KEYCHAIN_SERVICE}'."
        )
        return []

    conn = _open_cache(cache_path)
    events: list[ParsedEmailEvent] = []
    seen_msg_ids: set[str] = set()
    cutoff_dt = datetime.now(timezone.utc) - timedelta(days=days)

    try:
        lookback_days, is_full = get_sync_lookback_days(conn, account, max_days=days, full=full)
        print(f"[icloud] {account}: {'full' if is_full else 'delta'} sync ({lookback_days}d window)")
        since_str = (datetime.now(timezone.utc) - timedelta(days=lookback_days)).strftime("%d-%b-%Y")

        imap = imaplib.IMAP4_SSL(IMAP_HOST, IMAP_PORT)
        try:
            imap.login(account, password)
            for mailbox in _discover_mailboxes(imap):
                sel_status, _ = imap.select(f'"{mailbox}"', readonly=True)
                if sel_status != "OK":
                    continue
                srch_status, data = imap.uid("search", None, "SINCE", since_str)
                if srch_status != "OK" or not data or not data[0]:
                    continue
                uids = data[0].split()
                candidate_uids: list[str] = []

                # Fetch headers only (BODY.PEEK leaves emails unread)
                for i in range(0, len(uids), 100):
                    batch = b",".join(uids[i : i + 100])
                    f_status, f_data = imap.uid(
                        "fetch",
                        batch,
                        "(BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])",
                    )
                    if f_status != "OK" or not f_data:
                        continue
                    for item in f_data:
                        if not isinstance(item, tuple):
                            continue
                        meta_line = item[0].decode("ascii", errors="ignore")
                        uid_m = re.search(r"UID\s+(\d+)", meta_line)
                        if not uid_m:
                            continue
                        hdr_msg = email.message_from_bytes(item[1])
                        subj = _decode_mime_header(hdr_msg.get("Subject"))
                        if SUBJECT_FILTER_RE.search(subj):
                            candidate_uids.append(uid_m.group(1))

                if not candidate_uids:
                    continue

                mbox_cache_ids = [f"{mailbox}:{u}" for u in candidate_uids]
                cached_set: set[str] = set()
                for i in range(0, len(mbox_cache_ids), 200):
                    chunk = mbox_cache_ids[i : i + 200]
                    ph = ",".join("?" for _ in chunk)
                    rows = conn.execute(
                        f"SELECT message_id FROM cached_emails WHERE account = ? AND message_id IN ({ph})",
                        (account, *chunk),
                    ).fetchall()
                    cached_set.update(r[0] for r in rows)

                missing_uids = [u for u in candidate_uids if f"{mailbox}:{u}" not in cached_set]
                for i in range(0, len(missing_uids), 25):
                    batch = ",".join(missing_uids[i : i + 25]).encode("ascii")
                    f_status, f_data = imap.uid("fetch", batch, "(BODY.PEEK[])")
                    if f_status != "OK" or not f_data:
                        continue
                    for item in f_data:
                        if not isinstance(item, tuple):
                            continue
                        meta_line = item[0].decode("ascii", errors="ignore")
                        uid_m = re.search(r"UID\s+(\d+)", meta_line)
                        uid_str = uid_m.group(1) if uid_m else "0"
                        cache_id = f"{mailbox}:{uid_str}"
                        msg = email.message_from_bytes(item[1])
                        msg_id = (msg.get("Message-ID") or cache_id).strip()
                        plain_b, html_b = _extract_email_bodies(msg)
                        _cache_icloud_message(
                            conn,
                            account=account,
                            cache_id=cache_id,
                            msg_id=msg_id,
                            from_h=_decode_mime_header(msg.get("From")),
                            subj=_decode_mime_header(msg.get("Subject")),
                            date_h=msg.get("Date") or "",
                            plain_b=plain_b,
                            html_b=html_b,
                        )
                    conn.commit()
        finally:
            try:
                imap.logout()
            except Exception:
                pass

        record_sync_watermark(conn, account, full=is_full)

        rows = conn.execute(
            """
            SELECT message_id, thread_id, from_header, subject, date_header, plain_body, html_body
            FROM cached_emails
            WHERE account = ?
            """,
            (account,),
        ).fetchall()
        for cache_id, real_msg_id, from_h, subj, date_h, plain_b, html_b in rows:
            if parse_email_datetime(date_h) < cutoff_dt:
                continue
            dedup_id = real_msg_id or cache_id
            if dedup_id in seen_msg_ids:
                continue
            seen_msg_ids.add(dedup_id)
            ev = parse_order_email(
                account=account,
                message_id=dedup_id,
                thread_id=dedup_id,
                from_header=from_h,
                subject=subj,
                date_header=date_h,
                plain_body=plain_b,
                html_body=html_b,
            )
            if ev is not None:
                events.append(ev)
    finally:
        conn.close()

    return events
