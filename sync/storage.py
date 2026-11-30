"""Local SQLite order storage and Cloudflare Worker sync pusher."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_PATH = PROJECT_ROOT / "worker" / "schema.sql"
DEFAULT_DB_PATH = PROJECT_ROOT / "data" / "orders.db"
DEFAULT_CONFIG_PATH = PROJECT_ROOT / "data" / "config.json"

OPEN_STATUSES = ("ordered", "shipped", "out_for_delivery")
PAST_STATUSES = ("delivered", "cancelled", "returned")
ALL_STATUSES = set(OPEN_STATUSES) | set(PAST_STATUSES)
PAST_DEFAULT_DAYS = 62


def _read_keychain(service: str, account: str = "order-tracker") -> str | None:
    res = subprocess.run(
        ["security", "find-generic-password", "-s", service, "-a", account, "-w"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return None
    val = res.stdout.strip()
    return val or None


def init_db(db_path: Path = DEFAULT_DB_PATH) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
    conn.executescript(schema_sql)
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(orders)").fetchall()}
    if "image_url" not in cols:
        conn.execute("ALTER TABLE orders ADD COLUMN image_url TEXT")
    if "items_json" not in cols:
        conn.execute("ALTER TABLE orders ADD COLUMN items_json TEXT")
    conn.commit()
    if db_path.exists():
        os.chmod(db_path, 0o600)
    return conn


def _cutoff_2m_iso() -> str:
    return (datetime.now(timezone.utc) - timedelta(days=PAST_DEFAULT_DAYS)).date().isoformat()


def get_counts_and_sync(conn: sqlite3.Connection) -> dict[str, Any]:
    cutoff = _cutoff_2m_iso()
    row = conn.execute(
        """
        SELECT
            SUM(CASE WHEN archived = 0 AND COALESCE(manual_status, status) IN ('ordered', 'shipped', 'out_for_delivery') THEN 1 ELSE 0 END) AS open_count,
            SUM(CASE WHEN archived = 0 AND COALESCE(manual_status, status) IN ('delivered', 'cancelled', 'returned') AND COALESCE(delivered_date, substr(last_update_date, 1, 10), order_date) >= ? THEN 1 ELSE 0 END) AS past_2m_count,
            SUM(CASE WHEN archived = 0 AND COALESCE(manual_status, status) IN ('delivered', 'cancelled', 'returned') THEN 1 ELSE 0 END) AS past_6m_count,
            SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END) AS archived_count
        FROM orders
        """,
        (cutoff,),
    ).fetchone()
    last_sync = conn.execute(
        "SELECT synced_at, accounts_json, upserted_count, open_count, past_2m_count FROM sync_runs ORDER BY id DESC LIMIT 1"
    ).fetchone()
    return {
        "counts": {
            "open": int(row["open_count"] or 0),
            "past_2m": int(row["past_2m_count"] or 0),
            "past_6m": int(row["past_6m_count"] or 0),
            "archived": int(row["archived_count"] or 0),
        },
        "last_sync": dict(last_sync) if last_sync else None,
        "cutoff_2m": cutoff,
    }


def diff_changed_orders(conn: sqlite3.Connection, orders: list[dict]) -> list[dict]:
    """Return only orders that are new or have changed syncable fields vs local orders.db."""
    if not orders:
        return []
    fields = (
        "account",
        "retailer",
        "order_number",
        "title",
        "status",
        "carrier",
        "tracking_number",
        "tracking_url",
        "order_date",
        "last_update_date",
        "estimated_delivery",
        "delivered_date",
        "total_amount",
        "image_url",
        "items_json",
        "email_count",
        "last_subject",
    )
    ids = [item["id"] for item in orders if isinstance(item, dict) and item.get("id")]
    existing_by_id: dict[str, dict[str, Any]] = {}
    for i in range(0, len(ids), 200):
        chunk = ids[i : i + 200]
        ph = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"SELECT id, {', '.join(fields)} FROM orders WHERE id IN ({ph})",
            chunk,
        ).fetchall()
        for r in rows:
            existing_by_id[r["id"]] = dict(r)

    coalesce_fields = {
        "order_number",
        "carrier",
        "tracking_number",
        "tracking_url",
        "delivered_date",
        "total_amount",
        "image_url",
        "items_json",
    }

    changed: list[dict] = []
    for item in orders:
        oid = item.get("id")
        if not oid:
            continue
        cur = existing_by_id.get(oid)
        if cur is None:
            changed.append(item)
            continue

        items_json_val = item.get("items_json")
        if not items_json_val and isinstance(item.get("items"), list) and item["items"]:
            items_json_val = json.dumps(item["items"], ensure_ascii=False)

        is_diff = False
        for f in fields:
            new_val = items_json_val if f == "items_json" else item.get(f)
            if f == "email_count":
                new_val = int(new_val or 1)
                old_val = int(cur.get(f) or 1)
            elif f == "estimated_delivery":
                old_val = cur.get(f)
                if item.get("status") == "delivered":
                    new_val = None
                elif new_val is None:
                    new_val = old_val
            elif f in coalesce_fields:
                old_val = cur.get(f)
                if new_val is None:
                    new_val = old_val
            elif f == "order_date":
                old_val = cur.get(f)
                if new_val and old_val:
                    new_val = min(old_val, new_val)
            elif f == "last_update_date":
                old_val = cur.get(f)
                if new_val and old_val:
                    new_val = max(old_val, new_val)
            else:
                old_val = cur.get(f)
            if new_val != old_val:
                is_diff = True
                break
        if is_diff:
            changed.append(item)
    return changed


def upsert_orders(
    conn: sqlite3.Connection,
    orders: list[dict],
    accounts: list[str],
    full_sync: bool = False,
) -> dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    upsert_sql = """
    INSERT INTO orders (
      id, account, retailer, order_number, title, status,
      manual_status, archived, note,
      carrier, tracking_number, tracking_url,
      order_date, last_update_date, estimated_delivery, delivered_date,
      total_amount, image_url, items_json, email_count, last_subject, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      account = excluded.account,
      retailer = excluded.retailer,
      order_number = COALESCE(excluded.order_number, orders.order_number),
      title = excluded.title,
      status = excluded.status,
      carrier = COALESCE(excluded.carrier, orders.carrier),
      tracking_number = COALESCE(excluded.tracking_number, orders.tracking_number),
      tracking_url = COALESCE(excluded.tracking_url, orders.tracking_url),
      order_date = MIN(orders.order_date, excluded.order_date),
      last_update_date = MAX(orders.last_update_date, excluded.last_update_date),
      estimated_delivery = CASE
        WHEN excluded.status = 'delivered' THEN NULL
        ELSE COALESCE(excluded.estimated_delivery, orders.estimated_delivery)
      END,
      delivered_date = COALESCE(excluded.delivered_date, orders.delivered_date),
      total_amount = COALESCE(excluded.total_amount, orders.total_amount),
      image_url = COALESCE(excluded.image_url, orders.image_url),
      items_json = COALESCE(excluded.items_json, orders.items_json),
      email_count = excluded.email_count,
      last_subject = excluded.last_subject,
      updated_at = excluded.updated_at
    """
    count = 0
    upserted_ids: set[str] = set()
    for item in orders:
        upserted_ids.add(item["id"])
        items_json_val = item.get("items_json")
        if not items_json_val and isinstance(item.get("items"), list) and item["items"]:
            items_json_val = json.dumps(item["items"], ensure_ascii=False)
        conn.execute(
            upsert_sql,
            (
                item["id"],
                item["account"],
                item["retailer"],
                item.get("order_number"),
                item["title"],
                item["status"],
                item.get("carrier"),
                item.get("tracking_number"),
                item.get("tracking_url"),
                item["order_date"],
                item["last_update_date"],
                item.get("estimated_delivery"),
                item.get("delivered_date"),
                item.get("total_amount"),
                item.get("image_url"),
                items_json_val,
                int(item.get("email_count", 1)),
                item.get("last_subject"),
                now,
            ),
        )
        count += 1

    if full_sync and accounts:
        placeholders = ",".join("?" for _ in accounts)
        existing_rows = conn.execute(
            f"""
            SELECT id FROM orders
            WHERE account IN ({placeholders})
              AND manual_status IS NULL
              AND archived = 0
              AND note IS NULL
            """,
            accounts,
        ).fetchall()
        stale_ids = [r["id"] for r in existing_rows if r["id"] not in upserted_ids]
        for i in range(0, len(stale_ids), 100):
            chunk = stale_ids[i : i + 100]
            ph = ",".join("?" for _ in chunk)
            conn.execute(f"DELETE FROM orders WHERE id IN ({ph})", chunk)

    conn.commit()
    meta = get_counts_and_sync(conn)
    conn.execute(
        "INSERT INTO sync_runs (synced_at, accounts_json, upserted_count, open_count, past_2m_count) VALUES (?, ?, ?, ?, ?)",
        (now, json.dumps(accounts), count, meta["counts"]["open"], meta["counts"]["past_2m"]),
    )
    conn.commit()
    return {"upserted": count, **meta}


def query_orders(
    conn: sqlite3.Connection,
    *,
    view: str = "open",
    account: str = "all",
    q: str = "",
    include_older: bool = False,
) -> dict[str, Any]:
    cutoff = _cutoff_2m_iso()
    where: list[str] = []
    params: list[Any] = []

    if view == "archived":
        where.append("archived = 1")
    else:
        where.append("archived = 0")
        if view == "past":
            where.append("COALESCE(manual_status, status) IN ('delivered', 'cancelled', 'returned')")
            if not include_older:
                where.append("COALESCE(delivered_date, substr(last_update_date, 1, 10), order_date) >= ?")
                params.append(cutoff)
        else:
            where.append("COALESCE(manual_status, status) IN ('ordered', 'shipped', 'out_for_delivery')")

    if account and account != "all":
        where.append("account = ?")
        params.append(account)

    if q.strip():
        like = f"%{q.strip()}%"
        where.append(
            "(retailer LIKE ? OR title LIKE ? OR COALESCE(order_number, '') LIKE ? OR COALESCE(carrier, '') LIKE ? OR COALESCE(tracking_number, '') LIKE ? OR COALESCE(items_json, '') LIKE ?)"
        )
        params.extend([like, like, like, like, like, like])

    order_by = (
        """
        CASE COALESCE(manual_status, status)
          WHEN 'out_for_delivery' THEN 0
          WHEN 'shipped' THEN 1
          WHEN 'ordered' THEN 2
          ELSE 3
        END ASC, last_update_date DESC
        """
        if view == "open"
        else "COALESCE(delivered_date, substr(last_update_date, 1, 10), order_date) DESC, last_update_date DESC"
    )

    sql = f"""
    SELECT
      id, account, retailer, order_number, title, status, manual_status,
      COALESCE(manual_status, status) AS effective_status,
      archived, note, carrier, tracking_number, tracking_url,
      order_date, last_update_date, estimated_delivery, delivered_date,
      total_amount, image_url, items_json, email_count, last_subject, updated_at
    FROM orders
    WHERE {' AND '.join(where)}
    ORDER BY {order_by}
    LIMIT 300
    """
    rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    meta = get_counts_and_sync(conn)
    return {
        "view": view,
        "cutoff_2m": cutoff,
        "orders": rows,
        "counts": meta["counts"],
        "last_sync": meta["last_sync"],
    }


def patch_order(conn: sqlite3.Connection, order_id: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    existing = conn.execute("SELECT id, delivered_date FROM orders WHERE id = ?", (order_id,)).fetchone()
    if not existing:
        return None

    updates: list[str] = []
    params: list[Any] = []

    if "manual_status" in payload:
        ms = payload["manual_status"]
        if ms is None:
            updates.append("manual_status = NULL")
        elif isinstance(ms, str) and ms in ALL_STATUSES:
            updates.append("manual_status = ?")
            params.append(ms)
            if ms == "delivered" and not existing["delivered_date"]:
                updates.append("delivered_date = ?")
                params.append(datetime.now(timezone.utc).date().isoformat())
        else:
            raise ValueError("Invalid manual_status")

    if "archived" in payload:
        updates.append("archived = ?")
        params.append(1 if payload["archived"] in (True, 1) else 0)

    if "note" in payload:
        note = payload["note"]
        if note is None or note == "":
            updates.append("note = NULL")
        elif isinstance(note, str):
            updates.append("note = ?")
            params.append(note.strip()[:200])
        else:
            raise ValueError("Invalid note")

    if not updates:
        raise ValueError("No valid fields to update")

    updates.append("updated_at = ?")
    params.append(datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"))
    params.append(order_id)

    conn.execute(f"UPDATE orders SET {', '.join(updates)} WHERE id = ?", params)
    conn.commit()
    row = conn.execute(
        """
        SELECT id, account, retailer, order_number, title, status, manual_status,
          COALESCE(manual_status, status) AS effective_status,
          archived, note, carrier, tracking_number, tracking_url,
          order_date, last_update_date, estimated_delivery, delivered_date,
          total_amount, image_url, items_json, email_count, last_subject, updated_at
        FROM orders WHERE id = ?
        """,
        (order_id,),
    ).fetchone()
    return dict(row) if row else None


def push_to_worker(
    orders: list[dict],
    accounts: list[str],
    config_path: Path = DEFAULT_CONFIG_PATH,
    full_sync: bool = False,
) -> dict[str, Any]:
    if not config_path.exists():
        raise RuntimeError(f"Remote config not found at {config_path}. Deploy Worker first or run with --local-only.")
    cfg = json.loads(config_path.read_text(encoding="utf-8"))
    worker_url = (cfg.get("worker_url") or "").rstrip("/")
    if not worker_url.startswith("https://"):
        raise RuntimeError("worker_url in data/config.json must be an https:// URL")

    sync_secret = os.environ.get("ORDER_TRACKER_SYNC_SECRET") or _read_keychain("order-tracker-sync-secret")
    if not sync_secret:
        raise RuntimeError("Missing sync secret in macOS Keychain ('order-tracker-sync-secret').")

    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "OrderTrackerSync/1.0",
        "X-Sync-Secret": sync_secret,
    }
    cf_id = os.environ.get("CF_ACCESS_CLIENT_ID") or _read_keychain("order-tracker-cf-access-id")
    cf_secret = os.environ.get("CF_ACCESS_CLIENT_SECRET") or _read_keychain("order-tracker-cf-access-secret")
    if cf_id and cf_secret:
        headers["CF-Access-Client-Id"] = cf_id
        headers["CF-Access-Client-Secret"] = cf_secret

    body = json.dumps({"orders": orders, "accounts": accounts, "full_sync": full_sync}).encode("utf-8")
    req = urllib.request.Request(f"{worker_url}/api/sync", data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Worker /api/sync returned HTTP {exc.code}: {detail}") from exc
