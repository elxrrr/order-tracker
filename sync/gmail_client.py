"""Gmail order email fetcher via Gmail IMAP (Keychain App Password) or Antigravity Gmail CLI."""

from __future__ import annotations

import base64
import email
import imaplib
import json
import os
import re
import sqlite3
import subprocess
import time
from datetime import datetime, timedelta, timezone
from email.header import decode_header
from email.message import Message
from pathlib import Path
from typing import Iterable

from .config import get_gmail_accounts
from .email_parser import ParsedEmailEvent, parse_email_datetime, parse_order_email

GMAIL_KEYCHAIN_SERVICE = "order-tracker-gmail"
GMAIL_IMAP_HOST = "imap.gmail.com"
GMAIL_IMAP_PORT = 993

SUBJECT_KEYWORDS = (
    'subject:(order OR shipped OR dispatched OR delivery OR tracking OR parcel OR delivered '
    'OR shipment OR arriving OR "on its way" OR "on the way" OR "out for delivery" '
    'OR "ready to collect" OR "ready for collection" OR "ready for pickup" OR "we got your" '
    'OR "kit has been registered" OR "kit registered") '
    '-category:promotions -category:social -from:me'
)


def _gmail_env(account: str) -> dict[str, str]:
    env = dict(os.environ)
    extra_bin = str(Path.home() / ".gemini" / "antigravity" / "bin")
    path = env.get("PATH", "")
    if extra_bin not in path.split(os.pathsep):
        env["PATH"] = f"{extra_bin}{os.pathsep}{path}" if path else extra_bin
    env["AGY_ACCOUNT"] = account
    return env


def _decode_b64url(data: str | None) -> str:
    if not data:
        return ""
    padded = data + "=" * (-len(data) % 4)
    try:
        return base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8", errors="replace")
    except Exception:
        return ""


def _extract_bodies(payload: dict | None) -> tuple[str, str]:
    if not payload:
        return "", ""
    plain_parts: list[str] = []
    html_parts: list[str] = []

    def walk(node: dict) -> None:
        mime = (node.get("mimeType") or "").lower()
        body_data = (node.get("body") or {}).get("data")
        if mime == "text/plain" and body_data:
            plain_parts.append(_decode_b64url(body_data))
        elif mime == "text/html" and body_data:
            html_parts.append(_decode_b64url(body_data))
        for child in node.get("parts") or []:
            walk(child)

    walk(payload)
    return "\n".join(plain_parts), "\n".join(html_parts)


def _header_map(payload: dict | None) -> dict[str, str]:
    out: dict[str, str] = {}
    for hdr in (payload or {}).get("headers") or []:
        name = (hdr.get("name") or "").lower()
        if name in ("from", "subject", "date") and name not in out:
            out[name] = hdr.get("value") or ""
    return out


def _open_cache(cache_path: Path) -> sqlite3.Connection:
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(cache_path))
    if cache_path.exists():
        os.chmod(cache_path, 0o600)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS cached_emails (
            account TEXT NOT NULL,
            message_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            from_header TEXT NOT NULL,
            subject TEXT NOT NULL,
            date_header TEXT,
            internal_ms TEXT,
            plain_body TEXT NOT NULL,
            html_body TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            PRIMARY KEY (account, message_id)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS sync_watermarks (
            account TEXT PRIMARY KEY,
            last_synced_at TEXT NOT NULL,
            last_full_sync_at TEXT
        )
        """
    )
    conn.commit()
    return conn


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def get_sync_lookback_days(
    conn: sqlite3.Connection,
    account: str,
    max_days: int = 183,
    full: bool = False,
    overlap_days: int = 2,
    now_dt: datetime | None = None,
) -> tuple[int, bool]:
    """Return (lookback_days, is_full_sync) from sync_watermarks or cached_emails."""
    if full:
        return max_days, True

    row = conn.execute(
        "SELECT last_synced_at FROM sync_watermarks WHERE account = ?",
        (account,),
    ).fetchone()
    last_raw = row[0] if row else None
    if not last_raw:
        cache_row = conn.execute(
            "SELECT MAX(fetched_at) FROM cached_emails WHERE account = ?",
            (account,),
        ).fetchone()
        last_raw = cache_row[0] if cache_row else None

    last_dt = _parse_iso_utc(last_raw)
    if last_dt is None:
        return max_days, True

    ref_now = (now_dt or datetime.now(timezone.utc)).astimezone(timezone.utc)
    elapsed_days = max(0, (ref_now - last_dt).days)
    delta_days = min(max_days, max(overlap_days, elapsed_days + overlap_days))
    return delta_days, False


def record_sync_watermark(
    conn: sqlite3.Connection,
    account: str,
    full: bool = False,
    now_dt: datetime | None = None,
) -> None:
    """Persist per-account sync watermark so subsequent syncs fetch deltas only."""
    now_iso = (now_dt or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat()
    full_iso = now_iso if full else None
    conn.execute(
        """
        INSERT INTO sync_watermarks (account, last_synced_at, last_full_sync_at)
        VALUES (?, ?, ?)
        ON CONFLICT(account) DO UPDATE SET
            last_synced_at = excluded.last_synced_at,
            last_full_sync_at = COALESCE(excluded.last_full_sync_at, sync_watermarks.last_full_sync_at)
        """,
        (account, now_iso, full_iso),
    )
    conn.commit()


def decode_mime_header(value: str | None) -> str:
    """Decode an RFC 2047 MIME-encoded email header into Unicode text."""
    if not value:
        return ""
    parts: list[str] = []
    for chunk, charset in decode_header(value):
        if isinstance(chunk, bytes):
            parts.append(chunk.decode(charset or "utf-8", errors="replace"))
        else:
            parts.append(chunk)
    return "".join(parts)


def extract_email_bodies(msg: Message) -> tuple[str, str]:
    """Extract concatenated (plain_body, html_body) parts from an email Message."""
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


def _normalize_app_password(raw: str) -> str:
    return "".join(raw.split())


def get_gmail_app_password(account: str) -> str | None:
    """Read Google App Password from env var or macOS Keychain (`order-tracker-gmail`)."""
    acct = (account or "").strip()
    if not acct:
        return None
    env_key = "GMAIL_APP_PASSWORD_" + re.sub(r"[^A-Z0-9]+", "_", acct.upper()).strip("_")
    for var_name in (env_key, "GMAIL_APP_PASSWORD"):
        env_pw = (os.environ.get(var_name) or "").strip()
        if env_pw:
            norm = _normalize_app_password(env_pw)
            if norm:
                return norm

    res = subprocess.run(
        ["security", "find-generic-password", "-s", GMAIL_KEYCHAIN_SERVICE, "-a", acct, "-w"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return None
    norm = _normalize_app_password(res.stdout)
    return norm or None


def _quote_imap_string(value: str) -> str:
    """Escape backslashes/quotes and wrap a string as an IMAP quoted literal."""
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _discover_gmail_all_mail(imap: imaplib.IMAP4_SSL) -> str:
    """Return the selectable Gmail All Mail folder (locale-safe via \\All), else fallback."""
    status, lines = imap.list()
    if status == "OK" and lines:
        for raw in lines:
            line = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
            if "\\Noselect" in line:
                continue
            m = re.search(r'"([^"]+)"\s*$|(\S+)\s*$', line)
            if not m:
                continue
            box = (m.group(1) or m.group(2) or "").strip()
            if not box:
                continue
            if "\\All" in line:
                return box
        for raw in lines:
            line = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
            if "\\Noselect" in line:
                continue
            m = re.search(r'"([^"]+)"\s*$|(\S+)\s*$', line)
            if not m:
                continue
            box = (m.group(1) or m.group(2) or "").strip()
            if box.lower() == "[gmail]/all mail":
                return box
    return "INBOX"


def _parse_imap_internaldate_ms(meta_line: str) -> str:
    """Convert IMAP INTERNALDATE attribute string into UTC epoch milliseconds string."""
    m = re.search(r'INTERNALDATE\s+"([^"]+)"', meta_line, re.I)
    if not m:
        return ""
    val = m.group(1).strip()
    try:
        dt = datetime.strptime(val, "%d-%b-%Y %H:%M:%S %z")
    except ValueError:
        return ""
    return str(int(dt.timestamp() * 1000))


def _xgm_id_to_hex(raw_int_str: str) -> str:
    """Convert a decimal 64-bit Gmail X-GM-MSGID/THRID into 16-char lowercase hex."""
    return f"{int(raw_int_str):016x}"


class _MissingGmailCredentialsError(RuntimeError):
    """Raised when neither Keychain App Password nor CLI credentials exist for a Gmail account."""


def _run_gmail(account: str, args: list[str], retries: int = 4) -> str:
    backoffs = [20, 45, 65, 75]
    for attempt in range(retries + 1):
        try:
            res = subprocess.run(
                ["gmail", *args],
                env=_gmail_env(account),
                capture_output=True,
                text=True,
                check=False,
            )
        except FileNotFoundError as exc:
            raise _MissingGmailCredentialsError(
                f"No App Password in macOS Keychain for {account} and 'gmail' CLI was not found. "
                f'Store a Google App Password with: security add-generic-password -U -s {GMAIL_KEYCHAIN_SERVICE} -a "{account}" -w'
            ) from exc
        if res.returncode == 0:
            return res.stdout
        err = res.stderr.strip() or res.stdout.strip()
        is_rate_limit = "rateLimitExceeded" in err or "Quota exceeded" in err or "429" in err
        if is_rate_limit and attempt < retries:
            wait_s = backoffs[min(attempt, len(backoffs) - 1)]
            print(f"[gmail] Rate limit hit for {account}; waiting {wait_s}s before retry...")
            time.sleep(wait_s)
            continue
        if "no credentials found" in err or "failed to obtain credentials" in err:
            raise _MissingGmailCredentialsError(
                f"No credentials available for {account}. "
                f'Store a Google App Password in macOS Keychain with: '
                f'security add-generic-password -U -s {GMAIL_KEYCHAIN_SERVICE} -a "{account}" -w'
            )
        raise RuntimeError(f"gmail CLI error for {account}: {err}")
    raise RuntimeError(f"gmail CLI error for {account}: exhausted retries")


def _date_windows(days: int, step_days: int = 30) -> list[tuple[str, str]]:
    end = datetime.now(timezone.utc).date() + timedelta(days=1)
    start = end - timedelta(days=days + 1)
    windows: list[tuple[str, str]] = []
    cur = start
    while cur < end:
        nxt = min(cur + timedelta(days=step_days), end)
        windows.append((cur.strftime("%Y/%m/%d"), nxt.strftime("%Y/%m/%d")))
        cur = nxt
    return windows


def _store_raw_message(conn: sqlite3.Connection, account: str, msg: dict) -> None:
    payload = msg.get("payload") or {}
    headers = _header_map(payload)
    plain_body, html_body = _extract_bodies(payload)
    conn.execute(
        """
        INSERT OR REPLACE INTO cached_emails (
            account, message_id, thread_id, from_header, subject, date_header,
            internal_ms, plain_body, html_body, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            account,
            msg.get("id") or "",
            msg.get("threadId") or msg.get("id") or "",
            headers.get("from", ""),
            headers.get("subject", ""),
            headers.get("date", ""),
            str(msg.get("internalDate") or ""),
            plain_body,
            html_body,
            datetime.now(timezone.utc).isoformat(),
        ),
    )


def _store_raw_imap_message(
    conn: sqlite3.Connection,
    account: str,
    message_id: str,
    thread_id: str,
    internal_ms: str,
    raw_bytes: bytes,
) -> None:
    msg = email.message_from_bytes(raw_bytes)
    plain_body, html_body = extract_email_bodies(msg)
    conn.execute(
        """
        INSERT OR REPLACE INTO cached_emails (
            account, message_id, thread_id, from_header, subject, date_header,
            internal_ms, plain_body, html_body, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            account,
            message_id,
            thread_id or message_id,
            decode_mime_header(msg.get("From")),
            decode_mime_header(msg.get("Subject")),
            msg.get("Date") or "",
            internal_ms,
            plain_body,
            html_body,
            datetime.now(timezone.utc).isoformat(),
        ),
    )


def _sync_gmail_account_imap(
    conn: sqlite3.Connection,
    account: str,
    password: str,
    lookback_days: int,
) -> None:
    """Sync one Gmail account over IMAPS using Google App Password + X-GM-RAW."""
    imap = imaplib.IMAP4_SSL(GMAIL_IMAP_HOST, GMAIL_IMAP_PORT)
    try:
        imap.login(account, password)
        all_mail = _discover_gmail_all_mail(imap)
        sel_status, _ = imap.select(_quote_imap_string(all_mail), readonly=True)
        if sel_status != "OK":
            sel_status, _ = imap.select("INBOX", readonly=True)
            if sel_status != "OK":
                raise RuntimeError(f"Unable to select Gmail mailbox '{all_mail}' or 'INBOX' for {account}")

        for after_s, before_s in _date_windows(days=lookback_days, step_days=30):
            query = f"{SUBJECT_KEYWORDS} after:{after_s} before:{before_s}"
            srch_status, data = imap.uid("search", None, "X-GM-RAW", _quote_imap_string(query))
            if srch_status != "OK" or not data or not data[0]:
                continue
            raw_uids = data[0].split()
            uids = [u.decode("ascii", errors="ignore") if isinstance(u, bytes) else str(u) for u in raw_uids]
            uids = [u for u in uids if u]
            if not uids:
                continue

            uid_to_ids: dict[str, tuple[str, str]] = {}
            for i in range(0, len(uids), 100):
                batch = ",".join(uids[i : i + 100])
                f_status, f_data = imap.uid("fetch", batch, "(X-GM-MSGID X-GM-THRID)")
                if f_status != "OK" or not f_data:
                    continue
                for item in f_data:
                    meta_raw = item[0] if isinstance(item, tuple) else item
                    if not isinstance(meta_raw, (bytes, str)):
                        continue
                    meta_line = meta_raw.decode("ascii", errors="ignore") if isinstance(meta_raw, bytes) else meta_raw
                    uid_m = re.search(r"\bUID\s+(\d+)", meta_line, re.I)
                    msgid_m = re.search(r"\bX-GM-MSGID\s+(\d+)", meta_line, re.I)
                    thrid_m = re.search(r"\bX-GM-THRID\s+(\d+)", meta_line, re.I)
                    if not (uid_m and msgid_m):
                        continue
                    hex_msgid = _xgm_id_to_hex(msgid_m.group(1))
                    hex_thrid = _xgm_id_to_hex(thrid_m.group(1)) if thrid_m else hex_msgid
                    uid_to_ids[uid_m.group(1)] = (hex_msgid, hex_thrid)

            if not uid_to_ids:
                continue

            all_hex_ids = [pair[0] for pair in uid_to_ids.values()]
            cached_set: set[str] = set()
            for i in range(0, len(all_hex_ids), 200):
                chunk = all_hex_ids[i : i + 200]
                ph = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"SELECT message_id FROM cached_emails WHERE account = ? AND message_id IN ({ph})",
                    (account, *chunk),
                ).fetchall()
                cached_set.update(r[0] for r in rows)

            missing_uids = [uid for uid, (hex_msgid, _) in uid_to_ids.items() if hex_msgid not in cached_set]
            for i in range(0, len(missing_uids), 25):
                batch = ",".join(missing_uids[i : i + 25])
                f_status, f_data = imap.uid(
                    "fetch",
                    batch,
                    "(X-GM-MSGID X-GM-THRID INTERNALDATE BODY.PEEK[])",
                )
                if f_status != "OK" or not f_data:
                    continue
                for item in f_data:
                    if not isinstance(item, tuple) or not isinstance(item[1], bytes):
                        continue
                    meta_line = (
                        item[0].decode("ascii", errors="ignore") if isinstance(item[0], bytes) else str(item[0])
                    )
                    uid_m = re.search(r"\bUID\s+(\d+)", meta_line, re.I)
                    msgid_m = re.search(r"\bX-GM-MSGID\s+(\d+)", meta_line, re.I)
                    thrid_m = re.search(r"\bX-GM-THRID\s+(\d+)", meta_line, re.I)
                    if msgid_m:
                        hex_msgid = _xgm_id_to_hex(msgid_m.group(1))
                        hex_thrid = _xgm_id_to_hex(thrid_m.group(1)) if thrid_m else hex_msgid
                    elif uid_m and uid_m.group(1) in uid_to_ids:
                        hex_msgid, hex_thrid = uid_to_ids[uid_m.group(1)]
                    else:
                        continue
                    internal_ms = _parse_imap_internaldate_ms(meta_line)
                    _store_raw_imap_message(
                        conn,
                        account=account,
                        message_id=hex_msgid,
                        thread_id=hex_thrid,
                        internal_ms=internal_ms,
                        raw_bytes=item[1],
                    )
                conn.commit()
    finally:
        try:
            imap.logout()
        except Exception:
            pass


def _sync_gmail_account_cli(conn: sqlite3.Connection, account: str, lookback_days: int) -> None:
    """Fallback sync using the Antigravity Gmail CLI when no App Password is stored."""
    for after_s, before_s in _date_windows(days=lookback_days, step_days=30):
        query = f"{SUBJECT_KEYWORDS} after:{after_s} before:{before_s}"
        raw_search = _run_gmail(account, ["readonly", "search", query, "--max", "350", "--json"]).strip()
        items = json.loads(raw_search) if raw_search else []
        if not isinstance(items, list) or not items:
            continue

        window_ids = [it["id"] for it in items if isinstance(it, dict) and it.get("id")]
        placeholders = ",".join("?" for _ in window_ids)
        cached_rows = conn.execute(
            f"SELECT message_id FROM cached_emails WHERE account = ? AND message_id IN ({placeholders})",
            (account, *window_ids),
        ).fetchall()
        cached_set = {r[0] for r in cached_rows}
        missing = [mid for mid in window_ids if mid not in cached_set]

        if not missing:
            continue

        if len(missing) <= 5:
            for mid in missing:
                raw_msg = _run_gmail(account, ["readonly", "get", mid, "--json"]).strip()
                if raw_msg:
                    _store_raw_message(conn, account, json.loads(raw_msg))
        else:
            max_fetch = min(350, max(len(window_ids) + 5, 50))
            raw_msgs = _run_gmail(
                account,
                ["readonly", "read", query, "--max", str(max_fetch), "--json"],
            ).strip()
            msg_list = json.loads(raw_msgs) if raw_msgs else []
            if isinstance(msg_list, list):
                for msg in msg_list:
                    if isinstance(msg, dict) and msg.get("id"):
                        _store_raw_message(conn, account, msg)
        conn.commit()
        time.sleep(0.5)


def fetch_gmail_events(
    accounts: Iterable[str] | None = None,
    days: int = 183,
    cache_path: Path = Path("data/email_cache.sqlite"),
    full: bool = False,
) -> list[ParsedEmailEvent]:
    """Fetch and parse order/shipping emails from connected Gmail accounts."""
    account_list = list(accounts) if accounts is not None else get_gmail_accounts()
    if not account_list:
        return []
    conn = _open_cache(cache_path)
    events: list[ParsedEmailEvent] = []
    cutoff_dt = datetime.now(timezone.utc) - timedelta(days=days)
    cutoff_ms = int(cutoff_dt.timestamp() * 1000)

    try:
        for account in account_list:
            lookback_days, is_full = get_sync_lookback_days(conn, account, max_days=days, full=full)
            app_password = get_gmail_app_password(account)
            mode_label = "full" if is_full else "delta"
            live_synced = True
            if app_password:
                print(f"[gmail] {account}: {mode_label} sync via IMAP ({lookback_days}d window)")
                _sync_gmail_account_imap(conn, account, app_password, lookback_days)
            else:
                print(f"[gmail] {account}: {mode_label} sync via CLI ({lookback_days}d window)")
                try:
                    _sync_gmail_account_cli(conn, account, lookback_days)
                except _MissingGmailCredentialsError as exc:
                    live_synced = False
                    print(f"[gmail] Skipping live fetch for {account}: {exc} (using cached emails).")

            if live_synced:
                record_sync_watermark(conn, account, full=is_full)

            rows = conn.execute(
                """
                SELECT message_id, thread_id, from_header, subject, date_header,
                       internal_ms, plain_body, html_body
                FROM cached_emails
                WHERE account = ?
                """,
                (account,),
            ).fetchall()
            for row in rows:
                msg_id, thread_id, from_h, subj, date_h, internal_ms, plain_b, html_b = row
                if internal_ms and internal_ms.isdigit():
                    if int(internal_ms) < cutoff_ms:
                        continue
                elif parse_email_datetime(date_h) < cutoff_dt:
                    continue
                ev = parse_order_email(
                    account=account,
                    message_id=msg_id,
                    thread_id=thread_id,
                    from_header=from_h,
                    subject=subj,
                    date_header=date_h,
                    internal_ms=internal_ms or None,
                    plain_body=plain_b,
                    html_body=html_b,
                )
                if ev is not None:
                    events.append(ev)
    finally:
        conn.close()

    return events
