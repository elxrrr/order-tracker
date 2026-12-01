CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  retailer TEXT NOT NULL,
  order_number TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  manual_status TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  carrier TEXT,
  tracking_number TEXT,
  tracking_url TEXT,
  order_date TEXT NOT NULL,
  last_update_date TEXT NOT NULL,
  estimated_delivery TEXT,
  delivered_date TEXT,
  total_amount TEXT,
  image_url TEXT,
  items_json TEXT,
  email_count INTEGER NOT NULL DEFAULT 1,
  last_subject TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_order_date ON orders(order_date);
CREATE INDEX IF NOT EXISTS idx_orders_last_update ON orders(last_update_date);
CREATE INDEX IF NOT EXISTS idx_orders_account ON orders(account);
CREATE INDEX IF NOT EXISTS idx_orders_archived ON orders(archived);

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  synced_at TEXT NOT NULL,
  accounts_json TEXT NOT NULL,
  upserted_count INTEGER NOT NULL,
  open_count INTEGER NOT NULL,
  past_2m_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_quota (
  utc_day TEXT PRIMARY KEY,
  api_requests INTEGER NOT NULL DEFAULT 0,
  sync_runs INTEGER NOT NULL DEFAULT 0,
  write_ops INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seen_emails (
  account TEXT NOT NULL,
  message_id TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (account, message_id)
);

CREATE INDEX IF NOT EXISTS idx_seen_emails_seen_at ON seen_emails(seen_at);
