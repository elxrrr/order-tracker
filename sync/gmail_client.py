"""Gmail order email fetcher using the Antigravity Gmail CLI and local SQLite cache."""

from __future__ import annotations

import base64
import json
import os
import sqlite3
import subprocess
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterable

from .config import get_gmail_accounts
from .email_parser import ParsedEmailEvent, parse_order_email

SUBJECT_KEYWORDS = (
    'subject:(order OR shipped OR dispatched OR delivery OR tracking OR parcel OR delivered '
    'OR shipment OR arriving OR "on its way" OR "on the way" OR "out for delivery" '
    'OR "ready to collect" OR "ready for collection" OR "ready for pickup" OR "we got your") '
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
    conn.commit()
    return conn


def _run_gmail(account: str, args: list[str], retries: int = 4) -> str:
    backoffs = [20, 45, 65, 75]
    for attempt in range(retries + 1):
        res = subprocess.run(
            ["gmail", *args],
            env=_gmail_env(account),
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode == 0:
            return res.stdout
        err = res.stderr.strip() or res.stdout.strip()
        is_rate_limit = "rateLimitExceeded" in err or "Quota exceeded" in err or "429" in err
        if is_rate_limit and attempt < retries:
            wait_s = backoffs[min(attempt, len(backoffs) - 1)]
            print(f"[gmail] Rate limit hit for {account}; waiting {wait_s}s before retry...")
            time.sleep(wait_s)
            continue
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


def fetch_gmail_events(
    accounts: Iterable[str] | None = None,
    days: int = 183,
    cache_path: Path = Path("data/email_cache.sqlite"),
) -> list[ParsedEmailEvent]:
    """Fetch and parse order/shipping emails from connected Gmail accounts."""
    account_list = list(accounts) if accounts is not None else get_gmail_accounts()
    if not account_list:
        return []
    conn = _open_cache(cache_path)
    events: list[ParsedEmailEvent] = []
    cutoff_ms = int((datetime.now(timezone.utc) - timedelta(days=days)).timestamp() * 1000)

    try:
        for account in account_list:
            seen_ids: list[str] = []
            for after_s, before_s in _date_windows(days=days, step_days=30):
                query = f"{SUBJECT_KEYWORDS} after:{after_s} before:{before_s}"
                raw_search = _run_gmail(account, ["readonly", "search", query, "--max", "350", "--json"]).strip()
                items = json.loads(raw_search) if raw_search else []
                if not isinstance(items, list) or not items:
                    continue

                window_ids = [it["id"] for it in items if isinstance(it, dict) and it.get("id")]
                seen_ids.extend(window_ids)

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
                    # Fetch the slice in one batch using readonly read --json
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

            if not seen_ids:
                continue

            unique_ids = list(dict.fromkeys(seen_ids))
            for i in range(0, len(unique_ids), 200):
                chunk = unique_ids[i : i + 200]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"""
                    SELECT message_id, thread_id, from_header, subject, date_header,
                           internal_ms, plain_body, html_body
                    FROM cached_emails
                    WHERE account = ? AND message_id IN ({placeholders})
                    """,
                    (account, *chunk),
                ).fetchall()
                for row in rows:
                    msg_id, thread_id, from_h, subj, date_h, internal_ms, plain_b, html_b = row
                    if internal_ms and internal_ms.isdigit() and int(internal_ms) < cutoff_ms:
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
