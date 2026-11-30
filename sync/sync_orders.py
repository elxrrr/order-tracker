"""CLI entrypoint to sync orders from Gmail and iCloud Mail into SQLite and/or Cloudflare."""

from __future__ import annotations

import argparse
import sqlite3
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import get_gmail_accounts, get_icloud_account
from .email_parser import parse_email_datetime, parse_order_email
from .gmail_client import fetch_gmail_events
from .icloud_client import fetch_icloud_events
from .order_merger import merge_events
from .storage import (
    DEFAULT_CONFIG_PATH,
    DEFAULT_DB_PATH,
    diff_changed_orders,
    init_db,
    push_to_worker,
    query_orders,
    upsert_orders,
)


def print_summary(conn) -> None:
    open_res = query_orders(conn, view="open")
    past_2m_res = query_orders(conn, view="past", include_older=False)
    past_6m_res = query_orders(conn, view="past", include_older=True)
    counts = open_res["counts"]

    print("\n=== Order Tracker Summary ===")
    print(
        f"Open: {counts['open']} | Past (last 2 months): {counts['past_2m']} "
        f"| Past (2-6 months): {max(0, counts['past_6m'] - counts['past_2m'])} | Archived: {counts['archived']}"
    )

    by_acct = Counter(o["account"] for o in open_res["orders"])
    if by_acct:
        print("Open by account:", ", ".join(f"{k}: {v}" for k, v in sorted(by_acct.items())))

    print("\n--- Open Orders ---")
    if not open_res["orders"]:
        print("(none)")
    for o in open_res["orders"]:
        eff = o["effective_status"]
        trk = f" | {o['carrier']} {o['tracking_number']}" if o.get("tracking_number") else (f" | {o['carrier']}" if o.get("carrier") else "")
        ord_no = f" #{o['order_number']}" if o.get("order_number") else ""
        print(f"  [{eff}] {o['retailer']}{ord_no} ({o['account']}) - {o['title']} [{o['order_date']}]{trk}")

    print(f"\n--- Recent Past Orders (last 2 months: {len(past_2m_res['orders'])}) ---")
    for o in past_2m_res["orders"][:15]:
        eff = o["effective_status"]
        dt = o.get("delivered_date") or o["order_date"]
        ord_no = f" #{o['order_number']}" if o.get("order_number") else ""
        print(f"  [{eff}] {o['retailer']}{ord_no} ({o['account']}) - {o['title']} [{dt}]")
    if len(past_2m_res["orders"]) > 15:
        print(f"  ... and {len(past_2m_res['orders']) - 15} more in last 2 months")
    print(f"Total captured across 6 months (incl. 2-6m past): {len(open_res['orders']) + len(past_6m_res['orders'])}")


def load_local_orders(conn, accounts: list[str]) -> list[dict]:
    """Load merged order payloads from local SQLite for the specified accounts."""
    if not accounts:
        return []
    placeholders = ",".join("?" for _ in accounts)
    rows = conn.execute(
        f"""
        SELECT
          id, account, retailer, order_number, title, status,
          carrier, tracking_number, tracking_url,
          order_date, last_update_date, estimated_delivery, delivered_date,
          total_amount, image_url, items_json, email_count, last_subject
        FROM orders
        WHERE account IN ({placeholders})
        ORDER BY last_update_date DESC
        """,
        accounts,
    ).fetchall()
    return [dict(r) for r in rows]


def load_cached_events(
    accounts: list[str],
    days: int = 183,
    cache_path: Path = Path("data/email_cache.sqlite"),
) -> list:
    """Re-parse cached raw emails locally without calling Gmail or iCloud network APIs."""
    if not accounts or not cache_path.exists():
        return []
    cutoff_dt = datetime.now(timezone.utc) - timedelta(days=days)
    conn = sqlite3.connect(str(cache_path))
    conn.row_factory = sqlite3.Row
    try:
        placeholders = ",".join("?" for _ in accounts)
        rows = conn.execute(
            f"""
            SELECT account, message_id, thread_id, from_header, subject, date_header,
                   internal_ms, plain_body, html_body
            FROM cached_emails
            WHERE account IN ({placeholders})
            """,
            accounts,
        ).fetchall()
    finally:
        conn.close()

    events = []
    for row in rows:
        ev_dt = parse_email_datetime(row["date_header"], row["internal_ms"] or None)
        if ev_dt < cutoff_dt:
            continue
        ev = parse_order_email(
            account=row["account"],
            message_id=row["message_id"],
            thread_id=row["thread_id"],
            from_header=row["from_header"],
            subject=row["subject"],
            date_header=row["date_header"],
            internal_ms=row["internal_ms"] or None,
            plain_body=row["plain_body"] or "",
            html_body=row["html_body"] or "",
        )
        if ev is not None:
            events.append(ev)
    return events


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync order emails from Gmail & iCloud Mail.")
    parser.add_argument("--accounts", choices=("all", "gmail", "icloud"), default="all")
    parser.add_argument("--days", type=int, default=183, help="Lookback window in days (default: 183)")
    parser.add_argument("--local-only", action="store_true", help="Save to local SQLite only (skip Cloudflare push)")
    parser.add_argument("--push", action="store_true", help="Push merged orders to Cloudflare Worker /api/sync")
    parser.add_argument(
        "--push-local",
        action="store_true",
        help="Push existing orders from local SQLite to Cloudflare Worker without re-fetching emails",
    )
    parser.add_argument(
        "--reparse-cache",
        action="store_true",
        help="Re-parse cached raw emails locally without calling Gmail or iCloud APIs",
    )
    parser.add_argument(
        "--full",
        action="store_true",
        help="Force a full 6-month email rescan and full D1 sync instead of incremental delta sync",
    )
    parser.add_argument("--dry-run", action="store_true", help="Parse and merge without writing DB or pushing")
    parser.add_argument("--summary", action="store_true", help="Print a privacy-safe summary of open & past orders")
    args = parser.parse_args(argv)

    gmail_accounts = get_gmail_accounts()
    icloud_account = get_icloud_account()

    synced_accounts: list[str] = []
    if args.accounts in ("all", "gmail"):
        synced_accounts.extend(gmail_accounts)
    if args.accounts in ("all", "icloud") and icloud_account:
        synced_accounts.append(icloud_account)

    if args.push_local:
        conn = init_db(DEFAULT_DB_PATH)
        try:
            local_orders = load_local_orders(conn, synced_accounts)
            remote_res = push_to_worker(local_orders, synced_accounts, config_path=DEFAULT_CONFIG_PATH, full_sync=True)
            print(f"Pushed {len(local_orders)} local orders to Cloudflare Worker: {remote_res}")
            if args.summary:
                print_summary(conn)
        finally:
            conn.close()
        return 0

    events = []
    if args.reparse_cache:
        events = load_cached_events(synced_accounts, days=args.days)
    else:
        if args.accounts in ("all", "gmail") and gmail_accounts:
            events.extend(fetch_gmail_events(gmail_accounts, days=args.days, full=args.full))

        if args.accounts in ("all", "icloud") and icloud_account:
            events.extend(fetch_icloud_events(icloud_account, days=args.days, full=args.full))

    orders = merge_events(events)
    print(f"Parsed {len(events)} order/delivery emails -> {len(orders)} unique orders.")

    if args.dry_run:
        return 0

    full_sync = bool(args.full or args.reparse_cache)
    conn = init_db(DEFAULT_DB_PATH)
    try:
        changed_orders = orders if full_sync else diff_changed_orders(conn, orders)
        res = upsert_orders(conn, orders, synced_accounts, full_sync=full_sync)
        print(
            f"Saved locally to {DEFAULT_DB_PATH}: {res['upserted']} upserted "
            f"(open={res['counts']['open']}, past_2m={res['counts']['past_2m']}, past_6m={res['counts']['past_6m']})."
        )
        if args.push and not args.local_only:
            push_payload = orders if full_sync else changed_orders
            if not full_sync and not push_payload:
                print("No order changes detected — skipping Cloudflare push (0 D1 writes).")
            else:
                mode_label = "full" if full_sync else "delta"
                remote_res = push_to_worker(
                    push_payload,
                    synced_accounts,
                    config_path=DEFAULT_CONFIG_PATH,
                    full_sync=full_sync,
                )
                print(f"Pushed {len(push_payload)}/{len(orders)} orders ({mode_label}) to Cloudflare Worker: {remote_res}")
        if args.summary:
            print_summary(conn)
    finally:
        conn.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
