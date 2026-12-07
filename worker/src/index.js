import { handleCloudSync } from "./cloud_sync.js";

const OPEN_STATUSES = ["ordered", "shipped", "out_for_delivery"];
const PAST_STATUSES = ["delivered", "cancelled", "returned"];
const ALL_STATUSES = new Set([...OPEN_STATUSES, ...PAST_STATUSES]);
const PAST_DEFAULT_DAYS = 62;
const MAX_PATCH_BYTES = 16 * 1024;
const MAX_NOTE_LEN = 200;
const MAX_SYNCS_PER_DAY = 24;
const MAX_TOTAL_ORDERS = 1500;
const MAX_SYNC_RUNS_HISTORY = 100;
const MAX_QUOTA_HISTORY_DAYS = 35;
const MAX_DAILY_API_REQUESTS = 2500;
const MAX_DAILY_WRITE_OPS = 300;
const MAX_DAILY_D1_WRITES = 25000;
const MAX_DAILY_D1_READS = 1200000;
const READ_BURST_LIMIT = 45;
const PATCH_BURST_LIMIT = 20;
const PAGE_BURST_LIMIT = 30;
const BURST_WINDOW_MS = 60 * 1000;
const _rateBuckets = new Map();
const ACCOUNT_COLORS = ["#3b82f6", "#af52de", "#30d158", "#ff9500", "#ff2d55"];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function checkBurstLimit(bucketKey, limit) {
  const now = Date.now();
  const cutoff = now - BURST_WINDOW_MS;
  const arr = (_rateBuckets.get(bucketKey) || []).filter((ts) => ts > cutoff);
  if (arr.length >= limit) {
    const oldest = arr[0] || now;
    const retryAfter = Math.max(1, Math.ceil((oldest + BURST_WINDOW_MS - now) / 1000));
    _rateBuckets.set(bucketKey, arr);
    return { ok: false, retryAfter };
  }
  arr.push(now);
  _rateBuckets.set(bucketKey, arr);
  return { ok: true, retryAfter: 0 };
}

function utcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function secondsUntilUtcMidnight(nowMs = Date.now()) {
  const nextUtcMidnight = new Date(nowMs);
  nextUtcMidnight.setUTCHours(24, 0, 0, 0);
  return Math.max(60, Math.ceil((nextUtcMidnight.getTime() - nowMs) / 1000));
}

function extractD1Meta(resultOrBatch) {
  let rowsRead = 0;
  let rowsWritten = 0;
  const list = Array.isArray(resultOrBatch) ? resultOrBatch : [resultOrBatch];
  for (const entry of list) {
    const meta = entry && typeof entry === "object" ? entry.meta : null;
    if (meta && typeof meta === "object") {
      const rr = Number(meta.rows_read ?? 0);
      const rw = Number(meta.rows_written ?? 0);
      if (Number.isFinite(rr) && rr > 0) rowsRead += rr;
      if (Number.isFinite(rw) && rw > 0) rowsWritten += rw;
    }
  }
  return { rowsRead, rowsWritten };
}

function getQuotaLimitsSnapshot() {
  return {
    max_daily_api_requests: MAX_DAILY_API_REQUESTS,
    max_syncs_per_day: MAX_SYNCS_PER_DAY,
    max_daily_write_ops: MAX_DAILY_WRITE_OPS,
    max_daily_d1_writes: MAX_DAILY_D1_WRITES,
    max_daily_d1_reads: MAX_DAILY_D1_READS,
    max_total_orders: MAX_TOTAL_ORDERS,
  };
}

async function getTodayQuota(db, day = utcDayKey()) {
  const row = await db
    .prepare(
      "SELECT utc_day, api_requests, sync_runs, write_ops, rows_written, rows_read, updated_at FROM daily_quota WHERE utc_day = ?",
    )
    .bind(day)
    .first();
  return {
    utc_day: row?.utc_day || day,
    api_requests: Number(row?.api_requests ?? 0),
    sync_runs: Number(row?.sync_runs ?? 0),
    write_ops: Number(row?.write_ops ?? 0),
    rows_written: Number(row?.rows_written ?? 0),
    rows_read: Number(row?.rows_read ?? 0),
    updated_at: row?.updated_at ?? null,
  };
}

async function checkDailyQuota(db, { kind = "read", estimatedWrites = 0, estimatedReads = 0 } = {}) {
  const nowMs = Date.now();
  const day = utcDayKey(nowMs);
  const quota = await getTodayQuota(db, day);
  const retryAfter = secondsUntilUtcMidnight(nowMs);

  if (quota.api_requests >= MAX_DAILY_API_REQUESTS) {
    return { ok: false, error: "Daily API request limit reached", retryAfter, quota };
  }
  if (quota.rows_read >= MAX_DAILY_D1_READS || quota.rows_read + estimatedReads > MAX_DAILY_D1_READS) {
    return { ok: false, error: "Daily D1 row read budget reached", retryAfter, quota };
  }
  if (quota.rows_written >= MAX_DAILY_D1_WRITES || quota.rows_written + estimatedWrites > MAX_DAILY_D1_WRITES) {
    return { ok: false, error: "Daily D1 row write budget reached", retryAfter, quota };
  }
  if (kind === "write" && quota.write_ops >= MAX_DAILY_WRITE_OPS) {
    return { ok: false, error: "Daily write operation limit reached", retryAfter, quota };
  }
  if (kind === "sync" && quota.sync_runs >= MAX_SYNCS_PER_DAY) {
    return { ok: false, error: "Daily free-tier safety sync limit reached", retryAfter, quota };
  }
  return { ok: true, retryAfter: 0, quota };
}

async function recordDailyQuota(
  db,
  { apiRequests = 1, syncRuns = 0, writeOps = 0, rowsWritten = 0, rowsRead = 0 } = {},
) {
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const addApi = Math.max(0, Math.trunc(Number(apiRequests || 0)));
  const addSync = Math.max(0, Math.trunc(Number(syncRuns || 0)));
  const addWriteOps = Math.max(0, Math.trunc(Number(writeOps || 0)));
  const addRowsWritten = Math.max(0, Math.trunc(Number(rowsWritten || 0))) + 1;
  const addRowsRead = Math.max(0, Math.trunc(Number(rowsRead || 0)));
  await db
    .prepare(
      `INSERT INTO daily_quota (
        utc_day, api_requests, sync_runs, write_ops, rows_written, rows_read, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(utc_day) DO UPDATE SET
        api_requests = daily_quota.api_requests + excluded.api_requests,
        sync_runs = daily_quota.sync_runs + excluded.sync_runs,
        write_ops = daily_quota.write_ops + excluded.write_ops,
        rows_written = daily_quota.rows_written + excluded.rows_written,
        rows_read = daily_quota.rows_read + excluded.rows_read,
        updated_at = excluded.updated_at`,
    )
    .bind(day, addApi, addSync, addWriteOps, addRowsWritten, addRowsRead, now)
    .run();
}

async function guardEndpoint(env, { bucket, burstLimit, quotaKind = null, estimatedWrites = 0, estimatedReads = 0 }) {
  const burst = checkBurstLimit(bucket, burstLimit);
  if (!burst.ok) {
    return jsonResponse(
      { error: "Cooldown active", retry_after_seconds: burst.retryAfter },
      429,
      { "Retry-After": String(burst.retryAfter) },
    );
  }
  if (quotaKind && env.DISABLE_QUOTA !== "true") {
    const q = await checkDailyQuota(env.DB, { kind: quotaKind, estimatedWrites, estimatedReads });
    if (!q.ok) {
      return jsonResponse(
        { error: q.error, retry_after_seconds: q.retryAfter, quota: q.quota, limits: getQuotaLimitsSnapshot() },
        429,
        { "Retry-After": String(q.retryAfter) },
      );
    }
  }
  return null;
}

function parseAccountsConfig(env) {
  let parsed = [];
  if (env && typeof env.ACCOUNTS_JSON === "string" && env.ACCOUNTS_JSON.trim()) {
    try {
      const candidate = JSON.parse(env.ACCOUNTS_JSON);
      if (Array.isArray(candidate)) parsed = candidate;
    } catch {
      parsed = [];
    }
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!item || typeof item !== "object") continue;
    const email = typeof item.email === "string" ? item.email.trim() : "";
    if (!email) continue;
    const low = email.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim().slice(0, 32)
        : email.split("@")[0];
    const rawColor = typeof item.color === "string" ? item.color.trim() : "";
    const color = HEX_COLOR_RE.test(rawColor) ? rawColor : ACCOUNT_COLORS[out.length % ACCOUNT_COLORS.length];
    out.push({ email, label, color });
  }
  return out;
}
const IMAGE_URL_REJECT_TOKENS = [
  "zip=",
  "postcode",
  "trackingno=",
  "email=",
  "pixel",
  "/open/",
  "open?",
  "awstrack",
  "parcellab",
  "tracking-image",
];

export const ICON_180_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAIhElEQVR42u3dVZPbVhjG8fcj9LJNmyZNYy94ecvMSXbDaZgZbtumDCkzM0OYU07KmEJKKaWcu36LbnV0JFu233jXu5b82OfR/C89np3Z39iWdHReObr5skiXmzJeV4StNbWsPcZ0ZVDrVWFXB7VdYxtmunZYu+26sOuHddhusB3b6XVj2E2mLq91ubpv9jrOdEvQSbeG3WY62Xa713DTHcNPsd0ZdOpdke72Ov40r3vC7jWdbrsv6Iz7RwQ9EHTmg5EeGnGW7eGRQY+MPNv2aNA5Xo+FPX6C17leT+Q678mwp4LOf3pU0DOmC2zPhj036kLb8yfaLnoh0oumi71eCnt5tNcltleCxqwP2xA0dmMq16bUONvmsC2pHpNQBmWoMtI9W4UyKEOVkcVBGZRRKMPioAzKUGSkey0OyqCMIhnp3m1CGZShyrA4KIMyFBlRHJRBGXky0r3bhTIoQ5VhcVAGZSgy0uMtDsqgjCIZ6fE7hDIoQ5VhcFAGZagyLA7KoAxFRkMOB2VQRr6Mhgk7hTIoQ5Xh46AMytBkRHFQBmXkyWiYsEsogzJUGRYHZVCGIiOCgzIoI19Gw8TdQhmUocrwcVAGZWgycjgogzIKZDRM3COUQRmqDIODMihDldEwyeCgDMpQZDQaHJRBGZqMxkmvCmVQhirD4qAMylBkRHFQBmXkyWic9JpQBmWoMhonGxyUQRmKDB8HZVCGJqNx8utCGZShyrA4KIMyFBk5HJRBGQUyGqe8IZRBGaoMg4MyKEOVYXFQBmUoMpoiOCiDMvJkNE15UyiDMlQZFgdlUIYio2mqxUEZlFEko2nqW0IZlKHKsDgogzIUGfk4KIMyIjKapr4tlEEZqowQB2VQRpGMpmkeDsqgDE1GgIMyKKNYRtO0vVIrMvoqfRz+t4wqfuDLsDigZfTFdlQXR/aAldGcw4Enoy/mAwRHQARPRvOl+8RNGWg4Qh9AMnwcjn2bAOPAkhHF4ZYMQBzGB5KM5kvfEcBzE4dxAMmwOOr/rLW2cIDICHG4JwMTh3fgyGie/q6gXQN1HQeMjCwOoKvjxAEiw+LAum9CHCAyAhxQd9Scx4Eio3n6e4J2r5U4QGQ0zzA4sO7CEweIjIzBAbY+w3UcMDIyM94XtJU7xAEiw+LAWtNFHCAyIjhgVvs5jwNFRmbGB4K2DpQ4QGRkZno4wFYIu44DRkYBDoi1447jwJGRmfmhoD1VsP/gf8lUFo7E/iocGVkcQM+bEAeIDIsD60kk4gCRkZnl44B6Rs15HCgyMrM+ErSnF13HASPD4sB6rtX1sxUYGS0RHChPPDuPA0VGy6yPBe1ZeOIAkWFxYO2SQBwgMlpmWxxI+2e4jgNGRsvsTwRtZxXiAJGRxQG05w5xgMiwOLB2Y3IcB46MCA6Yfbqcx4Eio2XOp4K2gxtxgMjwcYDt7ec6DhgZBgfaro/O40CR0TLnM0HbD5Q4QGS0+jiwdoolDhAZERwwewg7jwNFRuvczwVtd2niAJHh4wDbd7zP7QNHRgEOiB3piQNERuvc/YI2q8B5HCgysjiAplgQB4iM1nkGB9Z8E8dx4MjwcYBNvnEdB4yM1nlfCNpMJOIAkWFxYE3LIg4QGQYH2hy1PucPEBmt874UtAl7Lvz7j9q7rn8i1ZbRNt/gwJq9WJcUBtIRfFRNho8DbCqngyxKE6mWjLb5XwnavFZnWZQgUhUZFgfWJF/HWRyJSPIyIjhgZjxTxhF9JCujbcHXgjb9mzJK+khOho8DbC48ZZTwkaQMiwNIRo3iiFVGoY+kZERxQMggjoF8uSQjo23BAYGSMXrMesro10cyMiwOIBnEYRH0/+ERv4y2hQcESkbN4Yjp46H/D4/4ZbQt/EagZIwes8FlHP2+rYIjNhntPg4gGbWFI76fnAP65RGzjHwcADKIowwcMctoX/itQMkYPXYjb6MM9JwlZhkhDhgZKSdxlPWe+ThilNG+yMOBJKNucAxujU95VztilhHFASGjnnCU9TEwCExxy2hf9J1AyUiN3VQf3yll/bQs9xsq5yNOGRYHkIzUOFPdfHKUeBm+jAgOGBmpcZvrDEfxK4fyq7YIR1wy2hd/L2gy6gNHCR+VWoEctwwfB5gMvy31cSpb/PqhnwlHcMQrw+AAlJHqqRMcJR5eGvpFkbhltC/+QQBleKV7ttbNRbC4cMQso8PHgSgjqHdrXfqoCRkhDlQZ6d5tYdtr/Qp6RS665+OIV0bHkoNSEzJM47122Bq8JuwM2xU0cXfYHpMZCh/XXPhB+6jULZgEZGRxUEbZswqquIY0GRkWB2UMZopFFVefJyMjioMyyt6Rvio4EpPRseRHoYyhTLFI+Im3JGV0LDU4KGPwUywS+HIp+kJJSIaPgzKGNsUigScVqiKjY+lPQhlDn2KRwMLS5GVYHJRRgSkWlV1eWvBuVZFhcFBGpaZYVOQGSvGbVEtGx9KfhTIqO8WigvfnEj43KZDRuczDQRmVnmIxkDsy/b6m6jIKcFBGJfcdH/TNvMSujpeW0bnsF6GMuKdYDNjE/mTutQ5QRhYHZSQ6qyCZteNDlGFxUMY+qFkFIDI6l1sclEEZRTI6l/8qlEEZqgyLgzIoQ5ERxUEZlJEno3P5IaEMylBlWByUQRmKjM4Vh4QyKEOV0bniN6EMylBldIU4KIMyCmVYHJRBGYqMCA7KoIx8GV0rfxfKoAxVho+DMihDkxHFQRmUkSeja+UfQhmUocqwOCiDMhQZERyUQRn5MrpW/SmUQRmqDB8HZVCGJsPgoAzKUGV0rfpLKIMyVBndIQ7KoIxCGd2rDQ7KoAxFho+DMihDk9G9+m+hDMpQZVgclEEZiowoDsqgjDwZ3av/EcqgDFVG9xqDgzIoQ5Hh46AMytBkdK85LJRBGaoMr/8Br1xmaMhBEG8AAAAASUVORK5CYII=";

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#182a73"/>
      <stop offset="100%" stop-color="#346be1"/>
    </linearGradient>
  </defs>
  <rect width="180" height="180" rx="40" fill="url(#bg)"/>
  <rect x="48" y="52" width="84" height="80" rx="10" fill="#ffffff"/>
  <rect x="83" y="52" width="14" height="42" fill="#e0e7ff"/>
  <rect x="48" y="74" width="84" height="4" fill="#c7d2fe"/>
  <circle cx="124" cy="124" r="22" fill="#ffffff"/>
  <circle cx="124" cy="124" r="19" fill="#10b981"/>
  <path d="M114 124l7 7 13-14" fill="none" stroke="#ffffff" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

export const MANIFEST_JSON = JSON.stringify({
  name: "Order Tracker",
  short_name: "Orders",
  description: "Private parcel and delivery tracker across your email accounts.",
  start_url: "/",
  display: "standalone",
  background_color: "#f2f2f7",
  theme_color: "#007aff",
  icons: [
    { src: "/icon-180.png", sizes: "180x180", type: "image/png" },
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
  ],
});

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function sanitizeHttpUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeImageUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500) return null;
  const low = trimmed.toLowerCase();
  if (IMAGE_URL_REJECT_TOKENS.some((tok) => low.includes(tok))) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeItemsJson(rawValue) {
  let list = null;
  if (typeof rawValue === "string") {
    try {
      const parsed = JSON.parse(rawValue);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return null;
    }
  } else if (Array.isArray(rawValue)) {
    list = rawValue;
  }
  if (!list || list.length === 0) return null;

  const clean = [];
  for (const rawItem of list) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const name = cleanText(rawItem.name, 140);
    if (!name) continue;
    const qtyNum = Number(rawItem.qty || 1);
    const qty = Number.isFinite(qtyNum) ? Math.min(99, Math.max(1, Math.round(qtyNum))) : 1;
    clean.push({
      name,
      qty,
      variant: cleanText(rawItem.variant, 70),
      price: cleanText(rawItem.price, 24),
      image_url: sanitizeImageUrl(rawItem.image_url),
    });
    if (clean.length >= 12) break;
  }
  if (clean.length === 0) return null;
  const serialized = JSON.stringify(clean);
  if (serialized.length <= 4096) return serialized;
  while (clean.length > 1 && JSON.stringify(clean).length > 4096) {
    clean.pop();
  }
  return JSON.stringify(clean).slice(0, 4096);
}

async function requireUserAccess(request, env, ctx) {
  if (env.REQUIRE_ACCESS !== "true") {
    return { ok: true, email: env.ALLOWED_EMAIL || "local-preview" };
  }
  if (!ctx?.access) {
    return { ok: false, status: 403, error: "Cloudflare Access required" };
  }
  const identity = await ctx.access.getIdentity();
  const email = identity?.email?.toLowerCase() ?? "";
  const allowed = (env.ALLOWED_EMAIL || "").trim().toLowerCase();
  if (!allowed || !email || email !== allowed) {
    return { ok: false, status: 403, error: "Forbidden identity" };
  }
  return { ok: true, email };
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function isoDaysAgoDate(days) {
  const d = new Date(Date.now() - days * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

function buildOrdersQuery({ view, account, q, includeOlder }) {
  const cutoff2m = isoDaysAgoDate(PAST_DEFAULT_DAYS);
  const where = [];
  const params = [];

  if (view === "archived") {
    where.push("archived = 1");
  } else {
    where.push("archived = 0");
    if (view === "past") {
      where.push("COALESCE(manual_status, status) IN ('delivered', 'cancelled', 'returned')");
      if (!includeOlder) {
        where.push("COALESCE(delivered_date, substr(last_update_date, 1, 10), order_date) >= ?");
        params.push(cutoff2m);
      }
    } else {
      where.push("COALESCE(manual_status, status) IN ('ordered', 'shipped', 'out_for_delivery')");
    }
  }

  if (account && account !== "all") {
    where.push("account = ?");
    params.push(account);
  }

  if (q) {
    const like = `%${q}%`;
    where.push("(retailer LIKE ? OR title LIKE ? OR COALESCE(order_number, '') LIKE ? OR COALESCE(carrier, '') LIKE ? OR COALESCE(tracking_number, '') LIKE ? OR COALESCE(items_json, '') LIKE ?)");
    params.push(like, like, like, like, like, like);
  }

  const orderBy =
    view === "open"
      ? `CASE COALESCE(manual_status, status)
          WHEN 'out_for_delivery' THEN 0
          WHEN 'shipped' THEN 1
          WHEN 'ordered' THEN 2
          ELSE 3
        END ASC, last_update_date DESC`
      : "COALESCE(delivered_date, substr(last_update_date, 1, 10), order_date) DESC, last_update_date DESC";

  const sql = `
    SELECT
      id, account, retailer, order_number, title, status, manual_status,
      COALESCE(manual_status, status) AS effective_status,
      archived, note, carrier, tracking_number, tracking_url,
      order_date, last_update_date, estimated_delivery, delivered_date,
      total_amount, image_url, items_json, email_count, last_subject, updated_at
    FROM orders
    WHERE ${where.join(" AND ")}
    ORDER BY ${orderBy}
    LIMIT 300
  `;
  return { sql, params, cutoff2m };
}

async function getCountsAndSync(db, cutoff2m) {
  const day = utcDayKey();
  const batchRes = await db.batch([
    db
      .prepare(
        `SELECT
          SUM(CASE WHEN archived = 0 AND COALESCE(manual_status, status) IN ('ordered', 'shipped', 'out_for_delivery') THEN 1 ELSE 0 END) AS open_count,
          SUM(CASE WHEN archived = 0 AND COALESCE(manual_status, status) IN ('delivered', 'cancelled', 'returned') AND COALESCE(delivered_date, substr(last_update_date, 1, 10), order_date) >= ? THEN 1 ELSE 0 END) AS past_2m_count,
          SUM(CASE WHEN archived = 0 AND COALESCE(manual_status, status) IN ('delivered', 'cancelled', 'returned') THEN 1 ELSE 0 END) AS past_6m_count,
          SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END) AS archived_count
        FROM orders`,
      )
      .bind(cutoff2m),
    db.prepare(
      "SELECT synced_at, accounts_json, upserted_count, open_count, past_2m_count FROM sync_runs ORDER BY id DESC LIMIT 1",
    ),
    db.prepare(
      "SELECT utc_day, api_requests, sync_runs, write_ops, rows_written, rows_read, updated_at FROM daily_quota WHERE utc_day = ?",
    ).bind(day),
  ]);
  const countsRow = batchRes?.[0]?.results?.[0];
  const lastSync = batchRes?.[1]?.results?.[0] ?? null;
  const qRow = batchRes?.[2]?.results?.[0];
  const d1Meta = extractD1Meta(batchRes);

  return {
    counts: {
      open: Number(countsRow?.open_count ?? 0),
      past_2m: Number(countsRow?.past_2m_count ?? 0),
      past_6m: Number(countsRow?.past_6m_count ?? 0),
      archived: Number(countsRow?.archived_count ?? 0),
    },
    last_sync: lastSync,
    quota: {
      usage: {
        utc_day: qRow?.utc_day || day,
        api_requests: Number(qRow?.api_requests ?? 0),
        sync_runs: Number(qRow?.sync_runs ?? 0),
        write_ops: Number(qRow?.write_ops ?? 0),
        rows_written: Number(qRow?.rows_written ?? 0),
        rows_read: Number(qRow?.rows_read ?? 0),
        updated_at: qRow?.updated_at ?? null,
      },
      limits: getQuotaLimitsSnapshot(),
    },
    d1Meta,
  };
}

function cleanText(value, maxLen) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

async function handlePatchOrder(request, env, orderId) {
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > MAX_PATCH_BYTES) {
    return jsonResponse({ error: "Payload too large" }, 413);
  }
  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_PATCH_BYTES) {
    return jsonResponse({ error: "Payload too large" }, 413);
  }
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }
  if (!body || typeof body !== "object") {
    return jsonResponse({ error: "Invalid request body" }, 400);
  }

  const existing = await env.DB.prepare("SELECT id, delivered_date FROM orders WHERE id = ?")
    .bind(orderId)
    .first();
  if (!existing) {
    return jsonResponse({ error: "Order not found" }, 404);
  }

  const updates = [];
  const params = [];

  if ("manual_status" in body) {
    if (body.manual_status === null) {
      updates.push("manual_status = NULL");
    } else if (typeof body.manual_status === "string" && ALL_STATUSES.has(body.manual_status)) {
      updates.push("manual_status = ?");
      params.push(body.manual_status);
      if (body.manual_status === "delivered" && !existing.delivered_date) {
        updates.push("delivered_date = ?");
        params.push(new Date().toISOString().slice(0, 10));
      }
    } else {
      return jsonResponse({ error: "Invalid manual_status" }, 400);
    }
  }

  if ("archived" in body) {
    const archivedVal = body.archived === true || body.archived === 1 ? 1 : 0;
    updates.push("archived = ?");
    params.push(archivedVal);
  }

  if ("note" in body) {
    if (body.note === null || body.note === "") {
      updates.push("note = NULL");
    } else if (typeof body.note === "string") {
      updates.push("note = ?");
      params.push(body.note.trim().slice(0, MAX_NOTE_LEN));
    } else {
      return jsonResponse({ error: "Invalid note" }, 400);
    }
  }

  if (updates.length === 0) {
    return jsonResponse({ error: "No valid fields to update" }, 400);
  }

  updates.push("updated_at = ?");
  params.push(new Date().toISOString());
  params.push(orderId);

  const updRunRes = await env.DB.prepare(`UPDATE orders SET ${updates.join(", ")} WHERE id = ?`).bind(...params).run();

  const updatedRes = await env.DB.prepare(
    `SELECT id, account, retailer, order_number, title, status, manual_status,
      COALESCE(manual_status, status) AS effective_status,
      archived, note, carrier, tracking_number, tracking_url,
      order_date, last_update_date, estimated_delivery, delivered_date,
      total_amount, image_url, items_json, email_count, last_subject, updated_at
    FROM orders WHERE id = ?`,
  )
    .bind(orderId)
    .all();

  const updMeta = extractD1Meta([updRunRes, updatedRes]);
  await recordDailyQuota(env.DB, {
    apiRequests: 1,
    writeOps: 1,
    rowsWritten: updMeta.rowsWritten,
    rowsRead: updMeta.rowsRead + 1,
  });

  return jsonResponse({ ok: true, order: updatedRes?.results?.[0] ?? null });
}

async function handleGetUsage(env) {
  const day = utcDayKey();
  const batchRes = await env.DB.batch([
    env.DB.prepare(
      "SELECT utc_day, api_requests, sync_runs, write_ops, rows_written, rows_read, updated_at FROM daily_quota WHERE utc_day = ?",
    ).bind(day),
    env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM orders) AS orders_cnt, (SELECT COUNT(*) FROM sync_runs) AS sync_runs_cnt",
    ),
  ]);
  const qRow = batchRes?.[0]?.results?.[0];
  const cntRow = batchRes?.[1]?.results?.[0];
  return jsonResponse({
    ok: true,
    utc_day: day,
    usage: {
      utc_day: qRow?.utc_day || day,
      api_requests: Number(qRow?.api_requests ?? 0),
      sync_runs: Number(qRow?.sync_runs ?? 0),
      write_ops: Number(qRow?.write_ops ?? 0),
      rows_written: Number(qRow?.rows_written ?? 0),
      rows_read: Number(qRow?.rows_read ?? 0),
      updated_at: qRow?.updated_at ?? null,
    },
    limits: getQuotaLimitsSnapshot(),
    db_rows: {
      orders: Number(cntRow?.orders_cnt ?? 0),
      sync_runs: Number(cntRow?.sync_runs_cnt ?? 0),
    },
    free_tier_budget: {
      d1_writes_account_limit: 100000,
      d1_reads_account_limit: 5000000,
      worker_requests_account_limit: 100000,
      order_tracker_allocation: {
        d1_writes: MAX_DAILY_D1_WRITES,
        d1_reads: MAX_DAILY_D1_READS,
        api_requests: MAX_DAILY_API_REQUESTS,
      },
    },
  });
}

export const APP_HTML_TEMPLATE = `<!doctype html>
<html lang="en" data-theme="auto">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="Orders">
  <meta id="themeColorMeta" name="theme-color" content="#f2f2f7">
  <title>Order Tracker</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icon-180.png">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <script>
    (function () {
      var mode = "auto";
      try {
        var saved = localStorage.getItem("order_tracker_theme");
        if (saved === "auto" || saved === "light" || saved === "dark") mode = saved;
      } catch (e) {}
      var ua = (navigator.userAgent || "").toLowerCase();
      var plat = ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "").toLowerCase();
      var isAppleMob = /iphone|ipad|ipod/.test(ua) || (plat.indexOf("mac") !== -1 && (navigator.maxTouchPoints || 0) > 1);
      var r = document.documentElement;
      r.setAttribute("data-theme", mode);
      if (isAppleMob) r.setAttribute("data-apple-mobile", "true");
      if (window.navigator && window.navigator.standalone === true) {
        r.classList.add("pwa-standalone");
      }
      var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      var isDark = mode === "dark" || (mode === "auto" && prefersDark);
      r.style.colorScheme = isDark ? "dark" : "light";
      var meta = document.getElementById("themeColorMeta");
      if (meta) meta.setAttribute("content", isDark ? (isAppleMob ? "#000000" : "#1c1c1e") : "#f2f2f7");
    })();
  </script>
  <style>
    :root, :root[data-theme="light"] {
      color-scheme: light;
      --bg: #f2f2f7;
      --surface: #ffffff;
      --surface-elev: #ffffff;
      --fill: rgba(118, 118, 128, 0.12);
      --fill-2: rgba(118, 118, 128, 0.18);
      --glass: rgba(249, 249, 251, 0.78);
      --glass-border: rgba(60, 60, 67, 0.14);
      --sep: rgba(60, 60, 67, 0.12);
      --label: #000000;
      --label-2: rgba(60, 60, 67, 0.68);
      --label-3: rgba(60, 60, 67, 0.42);
      --blue: #007aff;
      --blue-soft: rgba(0, 122, 255, 0.12);
      --orange: #ff9500;
      --orange-soft: rgba(255, 149, 0, 0.14);
      --green: #248a3d;
      --green-soft: rgba(52, 199, 89, 0.15);
      --purple: #af52de;
      --purple-soft: rgba(175, 82, 222, 0.14);
      --red: #ff3b30;
      --red-soft: rgba(255, 59, 48, 0.13);
      --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.04), 0 4px 14px rgba(0, 0, 0, 0.03);
      --shadow-dock: 0 8px 32px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.06);
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #000000;
      --surface: #1c1c1e;
      --surface-elev: #2c2c2e;
      --fill: rgba(118, 118, 128, 0.24);
      --fill-2: rgba(118, 118, 128, 0.34);
      --glass: rgba(24, 24, 28, 0.80);
      --glass-border: rgba(255, 255, 255, 0.13);
      --sep: rgba(84, 84, 88, 0.55);
      --label: #ffffff;
      --label-2: rgba(235, 235, 245, 0.68);
      --label-3: rgba(235, 235, 245, 0.38);
      --blue: #0a84ff;
      --blue-soft: rgba(10, 132, 255, 0.20);
      --orange: #ff9f0a;
      --orange-soft: rgba(255, 159, 10, 0.20);
      --green: #30d158;
      --green-soft: rgba(48, 209, 88, 0.20);
      --purple: #bf5af2;
      --purple-soft: rgba(191, 90, 242, 0.20);
      --red: #ff453a;
      --red-soft: rgba(255, 69, 58, 0.20);
      --shadow-card: 0 2px 10px rgba(0, 0, 0, 0.45);
      --shadow-dock: 0 10px 36px rgba(0, 0, 0, 0.65);
    }
    @media (prefers-color-scheme: dark) {
      :root[data-theme="auto"] {
        color-scheme: dark;
        --bg: #000000;
        --surface: #1c1c1e;
        --surface-elev: #2c2c2e;
        --fill: rgba(118, 118, 128, 0.24);
        --fill-2: rgba(118, 118, 128, 0.34);
        --glass: rgba(24, 24, 28, 0.80);
        --glass-border: rgba(255, 255, 255, 0.13);
        --sep: rgba(84, 84, 88, 0.55);
        --label: #ffffff;
        --label-2: rgba(235, 235, 245, 0.68);
        --label-3: rgba(235, 235, 245, 0.38);
        --blue: #0a84ff;
        --blue-soft: rgba(10, 132, 255, 0.20);
        --orange: #ff9f0a;
        --orange-soft: rgba(255, 159, 10, 0.20);
        --green: #30d158;
        --green-soft: rgba(48, 209, 88, 0.20);
        --purple: #bf5af2;
        --purple-soft: rgba(191, 90, 242, 0.20);
        --red: #ff453a;
        --red-soft: rgba(255, 69, 58, 0.20);
        --shadow-card: 0 2px 10px rgba(0, 0, 0, 0.45);
        --shadow-dock: 0 10px 36px rgba(0, 0, 0, 0.65);
      }
    }
    * {
      box-sizing: border-box;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--label);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
      line-height: 1.38;
      transition: background-color 0.2s ease, color 0.2s ease;
    }
    body.sheet-open {
      position: fixed;
      left: 0;
      right: 0;
      width: 100%;
      overflow: hidden;
      overscroll-behavior: none;
    }
    .shell {
      max-width: 600px;
      margin: 0 auto;
    }
    .navbar {
      position: sticky;
      top: 0;
      z-index: 30;
      padding: calc(env(safe-area-inset-top, 0px) + 6px) 16px 2px;
      background: transparent;
      border-bottom: 0.5px solid transparent;
      transition: background-color 0.2s ease, border-color 0.2s ease, backdrop-filter 0.2s ease;
    }
    .navbar.scrolled {
      background: var(--glass);
      backdrop-filter: saturate(180%) blur(24px);
      -webkit-backdrop-filter: saturate(180%) blur(24px);
      border-bottom-color: var(--sep);
    }
    .navbar-inner {
      height: 44px;
      display: grid;
      grid-template-columns: 88px 1fr 88px;
      align-items: center;
    }
    .nav-center {
      text-align: center;
      font-size: 17px;
      font-weight: 600;
      letter-spacing: -0.015em;
      opacity: 0;
      transform: translateY(4px);
      transition: opacity 0.18s ease, transform 0.18s ease;
      pointer-events: none;
    }
    .navbar.scrolled .nav-center {
      opacity: 1;
      transform: translateY(0);
    }
    .nav-actions {
      grid-column: 3;
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .icon-btn {
      appearance: none;
      width: 36px;
      height: 36px;
      border-radius: 999px;
      border: 0.5px solid var(--glass-border);
      background: var(--fill);
      color: var(--blue);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      position: relative;
      transition: transform 0.12s ease, background-color 0.15s ease;
    }
    .icon-btn:active {
      transform: scale(0.92);
      background: var(--fill-2);
    }
    .icon-btn svg {
      width: 19px;
      height: 19px;
      stroke: currentColor;
      fill: none;
      stroke-width: 1.85;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    .icon-btn.spinning svg {
      animation: spin 0.75s linear infinite;
    }
    @keyframes spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    main {
      padding: 4px 16px calc(112px + env(safe-area-inset-bottom));
    }
    .large-header {
      margin-bottom: 12px;
    }
    .large-title {
      margin: 0;
      font-size: 34px;
      font-weight: 700;
      letter-spacing: -0.025em;
      line-height: 1.15;
    }
    .subtitle {
      margin-top: 3px;
      font-size: 13px;
      font-weight: 500;
      color: var(--label-2);
    }
    .search-box {
      position: relative;
      display: flex;
      align-items: center;
      margin-bottom: 10px;
    }
    .search-icon {
      position: absolute;
      left: 12px;
      width: 16px;
      height: 16px;
      color: var(--label-3);
      pointer-events: none;
    }
    .search-input {
      width: 100%;
      height: 38px;
      border-radius: 12px;
      border: 0;
      background: var(--fill);
      color: var(--label);
      font: inherit;
      font-size: 16px;
      padding: 0 36px 0 36px;
      outline: none;
      transition: background-color 0.15s ease;
    }
    .search-input::placeholder {
      color: var(--label-3);
    }
    .search-input:focus {
      background: var(--fill-2);
    }
    .clear-btn {
      position: absolute;
      right: 8px;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      border: 0;
      background: var(--label-3);
      color: var(--surface);
      font-size: 14px;
      font-weight: 700;
      line-height: 1;
      display: none;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .clear-btn.show {
      display: inline-flex;
    }
    .chips {
      display: flex;
      gap: 7px;
      overflow-x: auto;
      scrollbar-width: none;
      padding: 2px 0 12px;
    }
    .chips::-webkit-scrollbar { display: none; }
    .chip {
      appearance: none;
      border: 0.5px solid var(--sep);
      background: var(--surface);
      color: var(--label-2);
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 7px 13px;
      min-height: 34px;
      border-radius: 999px;
      cursor: pointer;
      white-space: nowrap;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: transform 0.1s ease, background-color 0.15s ease, color 0.15s ease;
    }
    .chip:active { transform: scale(0.96); }
    .chip.active {
      border-color: transparent;
      background: var(--blue);
      color: #ffffff;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
    }
    .chip.active .dot {
      box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.85);
    }
    .inset-row {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
      padding: 11px 14px;
      border-radius: 14px;
      background: var(--surface);
      border: 0.5px solid var(--sep);
      font-size: 14px;
    }
    .inset-row.show { display: flex; }
    .inset-sub {
      font-size: 12px;
      color: var(--label-2);
      margin-top: 1px;
    }
    .banner {
      display: none;
      margin-bottom: 12px;
      padding: 10px 14px;
      border-radius: 14px;
      background: var(--orange-soft);
      color: var(--orange);
      font-size: 13px;
      font-weight: 600;
    }
    .banner.show { display: block; }
    .ios-switch {
      appearance: none;
      width: 51px;
      height: 31px;
      border-radius: 999px;
      border: 0;
      background: var(--fill-2);
      position: relative;
      cursor: pointer;
      flex-shrink: 0;
      transition: background-color 0.2s ease;
    }
    .ios-switch::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 27px;
      height: 27px;
      border-radius: 50%;
      background: #ffffff;
      box-shadow: 0 2px 5px rgba(0, 0, 0, 0.2);
      transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .ios-switch.on {
      background: var(--green);
    }
    .ios-switch.on::after {
      transform: translateX(20px);
    }
    .cards {
      display: flex;
      flex-direction: column;
      gap: 11px;
    }
    .card {
      background: var(--surface);
      border: 0.5px solid var(--sep);
      border-radius: 20px;
      padding: 14px;
      box-shadow: var(--shadow-card);
      transition: transform 0.14s ease, background-color 0.2s ease;
      cursor: pointer;
    }
    .card:active {
      transform: scale(0.985);
    }
    .card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 9px;
    }
    .retailer-wrap {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      flex: 1;
    }
    .avatar {
      width: 36px;
      height: 36px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: -0.01em;
      flex-shrink: 0;
    }
    .retailer-stack {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .retailer {
      font-size: 15px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .acct-line {
      font-size: 12px;
      color: var(--label-2);
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .status-pill {
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .st-ordered { background: var(--orange-soft); color: var(--orange); }
    .st-shipped { background: var(--blue-soft); color: var(--blue); }
    .st-out_for_delivery { background: var(--purple-soft); color: var(--purple); }
    .st-delivered { background: var(--green-soft); color: var(--green); }
    .st-cancelled, .st-returned { background: var(--red-soft); color: var(--red); }
    .item-preview {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 10px;
    }
    .item-thumb-wrap {
      position: relative;
      width: 56px;
      height: 56px;
      border-radius: 13px;
      overflow: hidden;
      flex-shrink: 0;
      background: #ffffff;
      border: 0.5px solid var(--sep);
    }
    .item-thumb {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .item-count-badge {
      position: absolute;
      right: 3px;
      bottom: 3px;
      padding: 1px 5px;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.72);
      color: #ffffff;
      font-size: 10px;
      font-weight: 700;
      line-height: 1.25;
    }
    .item-copy {
      min-width: 0;
      flex: 1;
    }
    .item-title {
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
      margin: 0;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: break-word;
    }
    .item-sub {
      font-size: 13px;
      color: var(--label-2);
      margin-top: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .progress-track {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 5px;
      margin-bottom: 10px;
    }
    .progress-seg {
      height: 4px;
      border-radius: 999px;
      background: var(--fill);
    }
    .progress-seg.filled { background: var(--blue); }
    .progress-seg.out { background: var(--purple); }
    .meta-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 12px;
      font-size: 13px;
      color: var(--label-2);
      margin-bottom: 11px;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .btn {
      appearance: none;
      border: 0;
      background: var(--fill);
      color: var(--label);
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 8px 13px;
      min-height: 36px;
      border-radius: 999px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      transition: transform 0.1s ease, opacity 0.15s ease;
    }
    .btn:active { transform: scale(0.96); }
    .btn-primary {
      background: var(--blue);
      color: #ffffff;
    }
    .btn-good {
      background: var(--green-soft);
      color: var(--green);
    }
    .btn-danger {
      background: var(--red-soft);
      color: var(--red);
    }
    .btn-ghost {
      margin-left: auto;
      background: transparent;
      color: var(--label-2);
      padding-right: 4px;
    }
    .empty {
      text-align: center;
      padding: 46px 22px;
      color: var(--label-2);
      background: var(--surface);
      border: 0.5px solid var(--sep);
      border-radius: 20px;
      font-size: 15px;
    }
    /* Floating Liquid Glass Bottom Tab Bar */
    .tabbar-wrap {
      position: fixed;
      left: 0;
      right: 0;
      bottom: calc(12px + env(safe-area-inset-bottom));
      z-index: 40;
      padding: 0 20px;
      pointer-events: none;
      display: flex;
      justify-content: center;
    }
    .tabbar {
      pointer-events: auto;
      width: 100%;
      max-width: 380px;
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      padding: 5px;
      border-radius: 32px;
      background: var(--glass);
      backdrop-filter: saturate(190%) blur(28px);
      -webkit-backdrop-filter: saturate(190%) blur(28px);
      border: 0.5px solid var(--glass-border);
      box-shadow: var(--shadow-dock);
    }
    .tab-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--label-2);
      font: inherit;
      padding: 7px 6px;
      border-radius: 26px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 2px;
      position: relative;
      transition: background-color 0.16s ease, color 0.16s ease, transform 0.1s ease;
    }
    .tab-btn:active { transform: scale(0.95); }
    .tab-btn.active {
      background: var(--fill);
      color: var(--blue);
    }
    .tab-icon-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .tab-btn svg {
      width: 22px;
      height: 22px;
      stroke: currentColor;
      fill: none;
      stroke-width: 1.8;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    .tab-label {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.01em;
    }
    .tab-badge {
      position: absolute;
      top: -4px;
      right: -13px;
      min-width: 17px;
      height: 17px;
      padding: 0 5px;
      border-radius: 999px;
      background: var(--blue);
      color: #ffffff;
      font-size: 10px;
      font-weight: 700;
      display: none;
      align-items: center;
      justify-content: center;
    }
    .tab-badge.show { display: inline-flex; }
    /* Native iOS Bottom Sheet */
    .sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 60;
      background: rgba(0, 0, 0, 0.42);
      opacity: 0;
      pointer-events: none;
      touch-action: none;
      transition: opacity 0.22s ease;
    }
    .sheet-backdrop.open {
      opacity: 1;
      pointer-events: auto;
    }
    .sheet {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 70;
      max-width: 600px;
      margin: 0 auto;
      max-height: 82vh;
      max-height: min(82dvh, calc(100dvh - 56px - env(safe-area-inset-top)));
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--bg);
      border-radius: 28px 28px 0 0;
      border-top: 0.5px solid var(--glass-border);
      padding: 0;
      transform: translateY(104%);
      transition: transform 0.28s cubic-bezier(0.22, 1, 0.36, 1);
      box-shadow: 0 -10px 40px rgba(0, 0, 0, 0.28);
    }
    .sheet.open {
      transform: translateY(0);
    }
    .sheet-chrome {
      flex-shrink: 0;
      padding: 10px 18px 12px;
      background: var(--bg);
      border-bottom: 0.5px solid var(--sep);
      touch-action: none;
    }
    .sheet-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      overscroll-behavior: contain;
      padding: 14px 18px calc(24px + env(safe-area-inset-bottom));
    }
    .grabber {
      width: 38px;
      height: 5px;
      border-radius: 999px;
      background: var(--label-3);
      margin: 0 auto 10px;
    }
    .sheet-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 0;
    }
    .sheet-title {
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin: 0;
    }
    .close-pill {
      appearance: none;
      width: 36px;
      height: 36px;
      border-radius: 999px;
      border: 0;
      background: var(--fill);
      color: var(--label-2);
      font-size: 20px;
      line-height: 1;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .grouped-card {
      background: var(--surface);
      border-radius: 16px;
      border: 0.5px solid var(--sep);
      overflow: hidden;
      margin-bottom: 14px;
    }
    .section-label {
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--label-2);
      margin: 2px 0 6px 6px;
    }
    .detail-item-row {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 11px 14px;
      border-bottom: 0.5px solid var(--sep);
    }
    .detail-item-row:last-child { border-bottom: 0; }
    .detail-item-thumb {
      width: 48px;
      height: 48px;
      border-radius: 10px;
      object-fit: cover;
      flex-shrink: 0;
      background: #ffffff;
      border: 0.5px solid var(--sep);
      display: block;
    }
    .detail-item-info {
      min-width: 0;
      flex: 1;
    }
    .detail-item-name {
      font-size: 14px;
      font-weight: 600;
      line-height: 1.3;
      word-break: break-word;
    }
    .detail-item-sub {
      font-size: 12px;
      color: var(--label-2);
      margin-top: 2px;
    }
    .detail-item-price {
      font-size: 14px;
      font-weight: 600;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .kv-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 12px 14px;
      border-bottom: 0.5px solid var(--sep);
      font-size: 14px;
    }
    .kv-row:last-child { border-bottom: 0; }
    .kv-key {
      color: var(--label-2);
      flex-shrink: 0;
    }
    .kv-val {
      text-align: right;
      font-weight: 500;
      word-break: break-word;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .seg-control {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 3px;
      background: var(--fill);
      padding: 3px;
      border-radius: 12px;
      margin-bottom: 14px;
    }
    .seg-option {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--label-2);
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      padding: 8px 6px;
      border-radius: 9px;
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease;
    }
    .seg-option.active {
      background: var(--surface-elev);
      color: var(--label);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
    }
    .note-row {
      display: flex;
      gap: 8px;
      padding: 10px 12px;
    }
    .note-input {
      flex: 1;
      min-height: 38px;
      border-radius: 10px;
      border: 0;
      background: var(--fill);
      color: var(--label);
      font: inherit;
      font-size: 16px;
      padding: 6px 12px;
      outline: none;
    }
    .sheet-actions {
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .sheet-btn {
      width: 100%;
      min-height: 48px;
      border-radius: 14px;
      font-size: 16px;
    }
    /* Top Floating Toast */
    .toast {
      position: fixed;
      top: calc(10px + env(safe-area-inset-top));
      left: 50%;
      transform: translate(-50%, -18px);
      z-index: 90;
      padding: 9px 16px;
      border-radius: 999px;
      background: var(--glass);
      backdrop-filter: saturate(180%) blur(24px);
      -webkit-backdrop-filter: saturate(180%) blur(24px);
      border: 0.5px solid var(--glass-border);
      box-shadow: var(--shadow-dock);
      font-size: 13px;
      font-weight: 600;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.18s ease, transform 0.2s ease;
    }
    .toast.show {
      opacity: 1;
      transform: translate(-50%, 0);
    }
    @media (display-mode: standalone) {
      .navbar {
        padding-top: calc(env(safe-area-inset-top, 0px) + 20px);
        padding-bottom: 4px;
      }
      .toast {
        top: calc(env(safe-area-inset-top, 0px) + 22px);
      }
    }
    :root.pwa-standalone .navbar {
      padding-top: calc(env(safe-area-inset-top, 0px) + 20px);
      padding-bottom: 4px;
    }
    :root.pwa-standalone .toast {
      top: calc(env(safe-area-inset-top, 0px) + 22px);
    }
    .desktop-sidebar {
      display: none;
    }
    @media (hover: hover) {
      .card:hover {
        border-color: var(--glass-border);
      }
    }
    @media (min-width: 900px) {
      :root, :root[data-theme="light"] {
        --sidebar-bg: rgba(246, 246, 250, 0.84);
      }
      :root[data-theme="dark"] {
        --bg: #141414;
        --surface: #1c1c1e;
        --surface-elev: #2c2c2e;
        --sidebar-bg: rgba(28, 28, 30, 0.78);
        --shadow-card: 0 2px 12px rgba(0, 0, 0, 0.36);
      }
      @media (prefers-color-scheme: dark) {
        :root[data-theme="auto"] {
          --bg: #141414;
          --surface: #1c1c1e;
          --surface-elev: #2c2c2e;
          --sidebar-bg: rgba(28, 28, 30, 0.78);
          --shadow-card: 0 2px 12px rgba(0, 0, 0, 0.36);
        }
      }
      .navbar,
      .tabbar-wrap,
      .chips {
        display: none !important;
      }
      .app-shell {
        display: grid;
        grid-template-columns: 248px minmax(0, 1fr);
        min-height: 100vh;
      }
      .desktop-sidebar {
        display: flex;
        flex-direction: column;
        position: sticky;
        top: 0;
        height: 100vh;
        padding: 18px 12px 14px;
        background: var(--sidebar-bg);
        backdrop-filter: saturate(180%) blur(28px);
        -webkit-backdrop-filter: saturate(180%) blur(28px);
        border-right: 0.5px solid var(--sep);
        overflow-y: auto;
        z-index: 20;
      }
      .sidebar-brand {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 4px 8px 16px;
      }
      .sidebar-logo {
        width: 30px;
        height: 30px;
        border-radius: 8px;
        background: linear-gradient(135deg, var(--blue), #5856d6);
        color: #ffffff;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        box-shadow: 0 2px 8px rgba(0, 122, 255, 0.28);
      }
      .sidebar-logo svg {
        width: 17px;
        height: 17px;
        fill: none;
        stroke: currentColor;
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .sidebar-title {
        font-size: 15px;
        font-weight: 700;
        letter-spacing: -0.015em;
        line-height: 1.2;
      }
      .sidebar-sub {
        font-size: 11px;
        color: var(--label-2);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 174px;
      }
      .sidebar-section-label {
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--label-3);
        padding: 12px 10px 6px;
      }
      .sidebar-nav {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .side-nav-item {
        appearance: none;
        width: 100%;
        border: 0;
        background: transparent;
        color: var(--label);
        font: inherit;
        font-size: 13.5px;
        font-weight: 500;
        padding: 7px 10px;
        border-radius: 9px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        cursor: pointer;
        text-align: left;
        transition: background-color 0.14s ease, color 0.14s ease;
      }
      .side-nav-item:hover {
        background: var(--fill);
      }
      .side-nav-item.active {
        background: var(--blue-soft);
        color: var(--blue);
        font-weight: 600;
      }
      .side-nav-left {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        flex: 1;
      }
      .side-nav-left span:last-child {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .side-nav-left svg {
        width: 16px;
        height: 16px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.9;
        stroke-linecap: round;
        stroke-linejoin: round;
        flex-shrink: 0;
        opacity: 0.88;
      }
      .side-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
        margin: 0 4px;
      }
      .side-badge {
        min-width: 20px;
        height: 18px;
        padding: 0 6px;
        border-radius: 999px;
        background: var(--blue);
        color: #ffffff;
        font-size: 11px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .side-badge.muted {
        background: var(--fill);
        color: var(--label-2);
        font-weight: 600;
      }
      .sidebar-footer {
        margin-top: auto;
        padding-top: 14px;
        border-top: 0.5px solid var(--sep);
        display: flex;
        gap: 8px;
      }
      .sidebar-action-btn {
        flex: 1;
        min-height: 34px;
        padding: 0 10px;
        border-radius: 9px;
        background: var(--fill);
        color: var(--label);
        font-size: 12.5px;
        font-weight: 600;
        gap: 6px;
      }
      .sidebar-action-btn:hover {
        background: var(--fill-2);
      }
      .sidebar-action-btn svg {
        width: 14px;
        height: 14px;
        fill: none;
        stroke: currentColor;
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
        flex-shrink: 0;
      }
      .sidebar-action-btn.spinning svg {
        animation: spin 0.75s linear infinite;
      }
      main.shell {
        width: 100%;
        max-width: 1320px;
        margin: 0 auto;
        padding: 20px 28px 44px;
      }
      .main-header-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 20px;
        position: sticky;
        top: 0;
        z-index: 15;
        padding: 12px 0 16px;
        margin: -12px 0 18px;
        border-bottom: 0.5px solid var(--sep);
        background: var(--bg);
      }
      @supports (background: color-mix(in srgb, red 50%, transparent)) {
        .main-header-row {
          background: color-mix(in srgb, var(--bg) 84%, transparent);
          backdrop-filter: saturate(180%) blur(20px);
          -webkit-backdrop-filter: saturate(180%) blur(20px);
        }
      }
      .large-header {
        margin-bottom: 0;
      }
      .large-title {
        font-size: 28px;
      }
      .search-box {
        width: 340px;
        max-width: 100%;
        margin-bottom: 0;
        flex-shrink: 0;
      }
      .search-input {
        height: 34px;
        border-radius: 10px;
        font-size: 13.5px;
      }
      .cards {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
        gap: 14px;
        align-items: stretch;
      }
      .cards .empty {
        grid-column: 1 / -1;
      }
      .card {
        display: flex;
        flex-direction: column;
        border-radius: 16px;
        padding: 16px;
      }
      .card:active {
        transform: none;
      }
      .card .actions {
        margin-top: auto;
        padding-top: 6px;
      }
      .sheet {
        top: 50%;
        bottom: auto;
        left: 50%;
        right: auto;
        width: min(540px, calc(100vw - 48px));
        max-height: min(82vh, 720px);
        margin: 0;
        border-radius: 18px;
        border: 0.5px solid var(--glass-border);
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.36);
        transform: translate(-50%, -47%) scale(0.97);
        opacity: 0;
        pointer-events: none;
        transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.16s ease;
      }
      .sheet.open {
        transform: translate(-50%, -50%) scale(1);
        opacity: 1;
        pointer-events: auto;
      }
      .grabber {
        display: none;
      }
      .sheet-chrome {
        padding: 14px 20px;
      }
      .sheet-scroll {
        padding: 16px 20px 22px;
      }
      .toast {
        top: 18px;
      }
    }
  </style>
</head>
<body>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <header id="navbar" class="navbar">
    <div class="shell navbar-inner">
      <div id="navCompactTitle" class="nav-center">Orders</div>
      <div class="nav-actions">
        <button id="appearanceBtn" class="icon-btn" type="button" aria-label="Appearance and sync info">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"></circle><path d="M12 3a9 9 0 0 0 0 18V3z" fill="currentColor" stroke="none"></path></svg>
        </button>
        <button id="refreshBtn" class="icon-btn" type="button" aria-label="Refresh orders">
          <svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>
        </button>
      </div>
    </div>
  </header>

  <div class="app-shell">
    <aside id="desktopSidebar" class="desktop-sidebar" aria-label="Sidebar navigation">
      <div class="sidebar-brand">
        <span class="sidebar-logo" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"></path><path d="m3.3 7 8.7 5 8.7-5"></path><path d="M12 22V12"></path></svg>
        </span>
        <div>
          <div class="sidebar-title">Order Tracker</div>
          <div class="sidebar-sub" id="syncMetaSide">Cloudflare + IMAP</div>
        </div>
      </div>

      <div class="sidebar-section-label">Views</div>
      <div class="sidebar-nav" role="tablist" aria-label="Order views">
        <button class="side-nav-item active" data-view="open" type="button">
          <span class="side-nav-left">
            <svg viewBox="0 0 24 24"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"></path><path d="m3.3 7 8.7 5 8.7-5"></path><path d="M12 22V12"></path></svg>
            <span>Open</span>
          </span>
          <span id="cntOpenSide" class="side-badge">0</span>
        </button>
        <button class="side-nav-item" data-view="past" type="button">
          <span class="side-nav-left">
            <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"></circle><path d="m8.5 12.5 2.4 2.4 4.8-5.2"></path></svg>
            <span>Past</span>
          </span>
          <span id="cntPastSide" class="side-badge muted">0</span>
        </button>
        <button class="side-nav-item" data-view="archived" type="button">
          <span class="side-nav-left">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"></rect><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"></path><path d="M10 12h4"></path></svg>
            <span>Archived</span>
          </span>
          <span id="cntArchivedSide" class="side-badge muted">0</span>
        </button>
      </div>

      <div class="sidebar-section-label">Inboxes</div>
      <div id="sidebarAccounts" class="sidebar-nav" aria-label="Email inboxes"></div>

      <div class="sidebar-footer">
        <button id="refreshBtnSide" class="btn sidebar-action-btn" type="button" aria-label="Refresh orders">
          <svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>
          <span>Sync Mail</span>
        </button>
        <button id="appearanceBtnSide" class="btn sidebar-action-btn" type="button" aria-label="Appearance and sync info">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"></circle><path d="M12 3a9 9 0 0 0 0 18V3z" fill="currentColor" stroke="none"></path></svg>
          <span>Settings</span>
        </button>
      </div>
    </aside>

    <main class="shell">
      <div class="main-header-row">
        <div class="large-header">
          <h1 id="largeTitle" class="large-title">Orders</h1>
          <div id="syncMeta" class="subtitle">Loading...</div>
        </div>

        <div class="search-box">
          <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.2" y2="16.2"></line></svg>
          <input id="searchInput" class="search-input" type="search" placeholder="Search retailer, item, order #, tracking">
          <button id="clearSearchBtn" class="clear-btn" type="button" aria-label="Clear search">&times;</button>
        </div>
      </div>

      <div class="chips" id="accountChips">
        <button class="chip active" data-account="all" type="button">All</button>
      </div>

      <div id="offlineBanner" class="banner">Offline mode — showing cached orders from your last visit.</div>

      <div id="olderBar" class="inset-row">
        <div>
          <div id="olderLabel">Show 2-6 months ago</div>
          <div id="olderSub" class="inset-sub">Past tab defaults to the last 2 months</div>
        </div>
        <button id="olderToggle" class="ios-switch" type="button" role="switch" aria-checked="false" aria-label="Show 2 to 6 months ago"></button>
      </div>

      <div id="cards" class="cards"></div>
    </main>
  </div>

  <nav class="tabbar-wrap" aria-label="Primary tabs">
    <div id="tabbar" class="tabbar" role="tablist">
      <button class="tab-btn active" data-view="open" role="tab" type="button">
        <span class="tab-icon-wrap">
          <svg viewBox="0 0 24 24"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"></path><path d="m3.3 7 8.7 5 8.7-5"></path><path d="M12 22V12"></path></svg>
          <span id="cntOpen" class="tab-badge">0</span>
        </span>
        <span class="tab-label">Open</span>
      </button>
      <button class="tab-btn" data-view="past" role="tab" type="button">
        <span class="tab-icon-wrap">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"></circle><path d="m8.5 12.5 2.4 2.4 4.8-5.2"></path></svg>
        </span>
        <span class="tab-label">Past</span>
      </button>
      <button class="tab-btn" data-view="archived" role="tab" type="button">
        <span class="tab-icon-wrap">
          <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"></rect><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"></path><path d="M10 12h4"></path></svg>
        </span>
        <span class="tab-label">Archived</span>
      </button>
    </div>
  </nav>

  <div id="sheetBackdrop" class="sheet-backdrop"></div>

  <section id="detailSheet" class="sheet" aria-hidden="true">
    <div class="sheet-chrome">
      <div class="grabber"></div>
      <div class="sheet-head">
        <h2 id="detailTitle" class="sheet-title">Order Details</h2>
        <button id="detailClose" class="close-pill" type="button" aria-label="Close">&times;</button>
      </div>
    </div>
    <div id="detailScroll" class="sheet-scroll">
      <div id="detailBody"></div>
    </div>
  </section>

  <section id="appearanceSheet" class="sheet" aria-hidden="true">
    <div class="sheet-chrome">
      <div class="grabber"></div>
      <div class="sheet-head">
        <h2 class="sheet-title">Appearance</h2>
        <button id="appearanceClose" class="close-pill" type="button" aria-label="Close">&times;</button>
      </div>
    </div>
    <div id="appearanceScroll" class="sheet-scroll">
      <div class="seg-control" id="themeSegmented" role="radiogroup" aria-label="Appearance mode">
        <button class="seg-option" data-theme-choice="auto" type="button">Auto</button>
        <button class="seg-option" data-theme-choice="light" type="button">Light</button>
        <button class="seg-option" data-theme-choice="dark" type="button">Dark</button>
      </div>
      <div class="grouped-card" id="appearanceSummary"></div>
      <div class="grouped-card" id="quotaGuardCard" style="margin-top:12px;"></div>
    </div>
  </section>

  <script>
    (function () {
      var CACHE_KEY = "order_tracker_cache_v4";
      var THEME_KEY = "order_tracker_theme";
      var state = {
        view: "open",
        account: "all",
        q: "",
        includeOlder: false,
        data: null,
        offline: false,
        theme: "auto"
      };

      var VIEW_TITLES = {
        open: "Orders",
        past: "Past Orders",
        archived: "Archived"
      };

      var STATUS_LABELS = {
        ordered: "Ordered",
        shipped: "Shipped",
        out_for_delivery: "Out for delivery",
        delivered: "Delivered",
        cancelled: "Cancelled",
        returned: "Returned"
      };

      var CONFIGURED_ACCOUNTS = /*__ACCOUNTS_JSON__*/[];
      var FALLBACK_DOT_COLORS = ["#3b82f6", "#af52de", "#30d158", "#ff9500", "#ff2d55"];
      var MANUAL_REFRESH_COOLDOWN_MS = 5000;
      var lastManualRefreshAt = 0;

      var ACCOUNT_MAP = Object.create(null);
      function registerAccountEntry(email, label, color) {
        if (!email) return null;
        var key = String(email).toLowerCase();
        if (ACCOUNT_MAP[key]) return ACCOUNT_MAP[key];
        var idx = Object.keys(ACCOUNT_MAP).length;
        var resolvedColor = (typeof color === "string" && /^#[0-9a-fA-F]{6}$/.test(color))
          ? color
          : FALLBACK_DOT_COLORS[idx % FALLBACK_DOT_COLORS.length];
        var resolvedLabel = (typeof label === "string" && label.trim())
          ? label.trim()
          : email.split("@")[0];
        ACCOUNT_MAP[key] = { email: email, label: resolvedLabel, color: resolvedColor };
        return ACCOUNT_MAP[key];
      }

      if (Array.isArray(CONFIGURED_ACCOUNTS)) {
        CONFIGURED_ACCOUNTS.forEach(function (item) {
          if (item && item.email) registerAccountEntry(item.email, item.label, item.color);
        });
      }

      function getAccountInfo(email) {
        if (!email) return { email: "", label: "Inbox", color: FALLBACK_DOT_COLORS[0] };
        var key = String(email).toLowerCase();
        return ACCOUNT_MAP[key] || registerAccountEntry(email);
      }

      var accountChipsEl = document.getElementById("accountChips");
      var sidebarAccountsEl = document.getElementById("sidebarAccounts");
      function renderAccountChips(orders) {
        if (Array.isArray(orders)) {
          orders.forEach(function (o) {
            if (o && o.account) getAccountInfo(o.account);
          });
        }
        if (accountChipsEl) {
          while (accountChipsEl.firstChild) accountChipsEl.removeChild(accountChipsEl.firstChild);

          var allBtn = document.createElement("button");
          allBtn.className = "chip" + (state.account === "all" ? " active" : "");
          allBtn.setAttribute("data-account", "all");
          allBtn.type = "button";
          allBtn.textContent = "All";
          accountChipsEl.appendChild(allBtn);

          Object.keys(ACCOUNT_MAP).forEach(function (key) {
            var info = ACCOUNT_MAP[key];
            var btn = document.createElement("button");
            btn.className = "chip" + (state.account === info.email ? " active" : "");
            btn.setAttribute("data-account", info.email);
            btn.type = "button";
            var dot = document.createElement("span");
            dot.className = "dot";
            dot.style.background = info.color;
            btn.appendChild(dot);
            btn.appendChild(document.createTextNode(info.label));
            accountChipsEl.appendChild(btn);
          });
        }
        if (sidebarAccountsEl) {
          while (sidebarAccountsEl.firstChild) sidebarAccountsEl.removeChild(sidebarAccountsEl.firstChild);

          var allSide = document.createElement("button");
          allSide.className = "side-nav-item" + (state.account === "all" ? " active" : "");
          allSide.setAttribute("data-account", "all");
          allSide.type = "button";
          var allLeft = el("span", "side-nav-left");
          var allDot = el("span", "side-dot");
          allDot.style.background = "var(--blue)";
          allLeft.appendChild(allDot);
          allLeft.appendChild(el("span", null, "All Inboxes"));
          allSide.appendChild(allLeft);
          sidebarAccountsEl.appendChild(allSide);

          Object.keys(ACCOUNT_MAP).forEach(function (key) {
            var info = ACCOUNT_MAP[key];
            var sideBtn = document.createElement("button");
            sideBtn.className = "side-nav-item" + (state.account === info.email ? " active" : "");
            sideBtn.setAttribute("data-account", info.email);
            sideBtn.type = "button";
            var left = el("span", "side-nav-left");
            var dot = el("span", "side-dot");
            dot.style.background = info.color;
            left.appendChild(dot);
            left.appendChild(el("span", null, info.label));
            sideBtn.appendChild(left);
            sidebarAccountsEl.appendChild(sideBtn);
          });
        }
      }

      var AVATAR_PALETTES = [
        { bg: "rgba(0, 122, 255, 0.14)", fg: "#007aff" },
        { bg: "rgba(175, 82, 222, 0.15)", fg: "#af52de" },
        { bg: "rgba(52, 199, 89, 0.15)", fg: "#248a3d" },
        { bg: "rgba(255, 149, 0, 0.16)", fg: "#d97706" },
        { bg: "rgba(255, 45, 85, 0.14)", fg: "#e11d48" },
        { bg: "rgba(88, 86, 214, 0.15)", fg: "#5856d6" }
      ];

      var navbarEl = document.getElementById("navbar");
      var navCompactTitleEl = document.getElementById("navCompactTitle");
      var largeTitleEl = document.getElementById("largeTitle");
      var cardsEl = document.getElementById("cards");
      var syncMetaEl = document.getElementById("syncMeta");
      var offlineBannerEl = document.getElementById("offlineBanner");
      var olderBarEl = document.getElementById("olderBar");
      var olderLabelEl = document.getElementById("olderLabel");
      var olderSubEl = document.getElementById("olderSub");
      var olderToggleEl = document.getElementById("olderToggle");
      var searchInputEl = document.getElementById("searchInput");
      var clearSearchBtnEl = document.getElementById("clearSearchBtn");
      var refreshBtnEl = document.getElementById("refreshBtn");
      var refreshBtnSideEl = document.getElementById("refreshBtnSide");
      var syncMetaSideEl = document.getElementById("syncMetaSide");
      var sheetBackdropEl = document.getElementById("sheetBackdrop");
      var detailSheetEl = document.getElementById("detailSheet");
      var detailTitleEl = document.getElementById("detailTitle");
      var detailBodyEl = document.getElementById("detailBody");
      var appearanceSheetEl = document.getElementById("appearanceSheet");
      var appearanceSummaryEl = document.getElementById("appearanceSummary");
      var quotaGuardCardEl = document.getElementById("quotaGuardCard");
      var toastEl = document.getElementById("toast");
      var toastTimer = null;

      function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function showToast(msg) {
        toastEl.textContent = msg;
        toastEl.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
          toastEl.classList.remove("show");
        }, 1800);
      }

      function safeExternalUrl(raw) {
        if (!raw) return null;
        try {
          var u = new URL(raw);
          if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
        } catch (e) {}
        return null;
      }

      function resolveTrackingUrl(order) {
        if (!order) return null;
        var raw = safeExternalUrl(order.tracking_url);
        var carrier = String(order.carrier || "").trim();
        var trk = String(order.tracking_number || "").replace(/\s+/g, "").toUpperCase();
        var isEvriBizRef = /^\d{7,9}$/.test(trk);

        if (raw) {
          var low = raw.toLowerCase();
          if (low.indexOf("dpd.co.uk/d/") !== -1 || low.indexOf("ryml.me/?") !== -1 || low.indexOf("del.dhl.com/") !== -1) {
            return raw;
          }
          if (carrier === "Relay") return raw;
          if (trk) {
            if (low.indexOf("evri.com/track/parcel/") !== -1 && low.indexOf(trk.toLowerCase()) !== -1) return raw;
            if (low.indexOf("royalmail.com/track-your-item#/tracking-results/") !== -1 && low.indexOf(trk.toLowerCase()) !== -1) return raw;
            if (low.indexOf("track.amazon.") !== -1 && low.indexOf(trk.toLowerCase()) !== -1) return raw;
            if (low.indexOf("track.dhlecommerce.co.uk/") !== -1 && low.indexOf(trk.toLowerCase()) !== -1) return raw;
            if (low.indexOf("inpost.co.uk/tracking") !== -1 && low.indexOf(trk.toLowerCase()) !== -1) return raw;
            if ((low.indexOf("postnl.nl/tracktrace") !== -1 || low.indexOf("internationalparceltracking.com") !== -1) && low.indexOf(trk.toLowerCase()) !== -1) return raw;
          }
        }

        if (carrier && trk && !isEvriBizRef) {
          var enc = encodeURIComponent(trk);
          if (carrier === "Royal Mail") return "https://www.royalmail.com/track-your-item#/tracking-results/" + enc;
          if (carrier === "Evri") return "https://www.evri.com/track/parcel/" + enc + "/details";
          if (carrier === "Amazon Shipping") return "https://track.amazon.co.uk/tracking/" + enc;
          if (carrier === "DPD") return "https://track.dpd.co.uk/parcels/" + enc;
          if (carrier === "DHL") {
            if (/^\d{12,16}$/.test(trk)) return "https://track.dhlecommerce.co.uk/?con=" + enc;
            return "https://www.dhl.com/gb-en/home/tracking.html?tracking-id=" + enc;
          }
          if (carrier === "Yodel" || carrier === "InPost") return "https://inpost.co.uk/tracking?number=" + enc;
          if (carrier === "Parcelforce") return "https://www.parcelforce.com/track-trace?trackNumber=" + enc;
          if (carrier === "PostNL") return "https://www.internationalparceltracking.com/#/search?barcode=" + enc;
          if (carrier === "UPS") return "https://www.ups.com/track?tracknum=" + enc;
          if (carrier === "FedEx") return "https://www.fedex.com/fedextrack/?trknbr=" + enc;
          if (carrier === "USPS") return "https://tools.usps.com/go/TrackConfirmAction?tLabels=" + enc;
        }
        return raw;
      }

      function safeImageUrl(raw) {
        if (!raw || typeof raw !== "string") return null;
        try {
          var u = new URL(raw);
          if (u.protocol === "https:") return u.toString();
        } catch (e) {}
        return null;
      }

      function parseOrderItems(order) {
        if (!order || !order.items_json) return [];
        try {
          var parsed = typeof order.items_json === "string" ? JSON.parse(order.items_json) : order.items_json;
          return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
          return [];
        }
      }

      function getInitials(name) {
        var words = String(name || "OR").trim().split(/\s+/).filter(Boolean);
        if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
        return String(name || "OR").slice(0, 2).toUpperCase();
      }

      function getAvatarPalette(name) {
        var hash = 0;
        var s = String(name || "");
        for (var i = 0; i < s.length; i += 1) {
          hash = (hash * 31 + s.charCodeAt(i)) % 997;
        }
        return AVATAR_PALETTES[hash % AVATAR_PALETTES.length];
      }

      function formatShortDate(iso) {
        if (!iso) return "";
        var d = new Date(iso.length === 10 ? iso + "T12:00:00Z" : iso);
        if (isNaN(d.getTime())) return iso;
        return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      }

      function formatSyncTime(iso) {
        if (!iso) return "Not synced yet";
        var d = new Date(iso);
        if (isNaN(d.getTime())) return "Synced";
        return "Synced " + d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      }

      function applyTheme(mode, announce) {
        if (mode !== "auto" && mode !== "light" && mode !== "dark") mode = "auto";
        state.theme = mode;
        var ua = (navigator.userAgent || "").toLowerCase();
        var plat = ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "").toLowerCase();
        var isAppleMob = /iphone|ipad|ipod/.test(ua) || (plat.indexOf("mac") !== -1 && (navigator.maxTouchPoints || 0) > 1);
        document.documentElement.setAttribute("data-theme", mode);
        try {
          localStorage.setItem(THEME_KEY, mode);
        } catch (e) {}
        var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        var isDark = mode === "dark" || (mode === "auto" && prefersDark);
        document.documentElement.style.colorScheme = isDark ? "dark" : "light";
        var meta = document.getElementById("themeColorMeta");
        if (meta) meta.setAttribute("content", isDark ? (isAppleMob ? "#000000" : "#1c1c1e") : "#f2f2f7");
        document.querySelectorAll("[data-theme-choice]").forEach(function (btn) {
          btn.classList.toggle("active", btn.getAttribute("data-theme-choice") === mode);
        });
        if (announce) {
          var label = mode === "auto" ? "Auto (System)" : mode === "dark" ? "Dark" : "Light";
          showToast("Appearance: " + label);
        }
      }

      function initTheme() {
        var saved = "auto";
        try {
          var v = localStorage.getItem(THEME_KEY);
          if (v === "auto" || v === "light" || v === "dark") saved = v;
        } catch (e) {}
        applyTheme(saved, false);
        if (window.matchMedia) {
          var mq = window.matchMedia("(prefers-color-scheme: dark)");
          var onChange = function () {
            if (state.theme === "auto") applyTheme("auto", false);
          };
          if (mq.addEventListener) mq.addEventListener("change", onChange);
          else if (mq.addListener) mq.addListener(onChange);
        }
      }

      var lockedScrollY = null;

      function closeSheets() {
        sheetBackdropEl.classList.remove("open");
        detailSheetEl.classList.remove("open");
        appearanceSheetEl.classList.remove("open");
        detailSheetEl.setAttribute("aria-hidden", "true");
        appearanceSheetEl.setAttribute("aria-hidden", "true");
        if (lockedScrollY !== null) {
          var restoreY = lockedScrollY;
          lockedScrollY = null;
          document.body.classList.remove("sheet-open");
          document.body.style.top = "";
          window.scrollTo(0, restoreY);
        }
      }

      function openSheet(sheetEl) {
        sheetBackdropEl.classList.add("open");
        if (sheetEl !== detailSheetEl) {
          detailSheetEl.classList.remove("open");
          detailSheetEl.setAttribute("aria-hidden", "true");
        }
        if (sheetEl !== appearanceSheetEl) {
          appearanceSheetEl.classList.remove("open");
          appearanceSheetEl.setAttribute("aria-hidden", "true");
        }
        if (lockedScrollY === null) {
          lockedScrollY = window.scrollY || window.pageYOffset || 0;
          document.body.style.top = "-" + lockedScrollY + "px";
          document.body.classList.add("sheet-open");
        }
        var scrollArea = sheetEl.querySelector(".sheet-scroll");
        if (scrollArea) scrollArea.scrollTop = 0;
        sheetEl.classList.add("open");
        sheetEl.setAttribute("aria-hidden", "false");
      }

      function addKvRow(parent, key, value, extraNode) {
        var row = el("div", "kv-row");
        row.appendChild(el("span", "kv-key", key));
        var valWrap = el("span", "kv-val", value);
        if (extraNode) valWrap.appendChild(extraNode);
        row.appendChild(valWrap);
        parent.appendChild(row);
      }

      function openOrderDetail(order) {
        var eff = order.effective_status || order.status;
        var items = parseOrderItems(order);
        detailTitleEl.textContent = order.retailer || "Order Details";
        while (detailBodyEl.firstChild) detailBodyEl.removeChild(detailBodyEl.firstChild);

        if (items.length > 0) {
          detailBodyEl.appendChild(el("div", "section-label", items.length === 1 ? "Item" : "Items (" + items.length + ")"));
          var itemsCard = el("div", "grouped-card");
          items.forEach(function (it) {
            var row = el("div", "detail-item-row");
            var thumbUrl = safeImageUrl(it && it.image_url);
            if (thumbUrl) {
              var img = el("img", "detail-item-thumb");
              img.src = thumbUrl;
              img.alt = (it && it.name) || order.retailer || "Item";
              img.loading = "lazy";
              img.setAttribute("referrerpolicy", "no-referrer");
              img.addEventListener("error", function () {
                if (img.parentNode) img.parentNode.removeChild(img);
              });
              row.appendChild(img);
            }
            var info = el("div", "detail-item-info");
            info.appendChild(el("div", "detail-item-name", (it && it.name) || order.title));
            var subParts = [];
            if (it && it.qty && Number(it.qty) > 1) subParts.push("Qty " + it.qty);
            if (it && it.variant) subParts.push(it.variant);
            if (subParts.length > 0) info.appendChild(el("div", "detail-item-sub", subParts.join(" \u00b7 ")));
            row.appendChild(info);
            if (it && it.price) {
              row.appendChild(el("div", "detail-item-price", it.price));
            }
            itemsCard.appendChild(row);
          });
          detailBodyEl.appendChild(itemsCard);
        }

        var summaryCard = el("div", "grouped-card");
        addKvRow(summaryCard, "Item", order.title);
        addKvRow(summaryCard, "Status", STATUS_LABELS[eff] || eff);
        addKvRow(summaryCard, "Account", order.account);
        if (order.order_number) addKvRow(summaryCard, "Order #", order.order_number);
        if (order.carrier) addKvRow(summaryCard, "Carrier", order.carrier);
        if (order.tracking_number) {
          var copyBtn = el("button", "btn", "Copy");
          copyBtn.type = "button";
          copyBtn.style.minHeight = "28px";
          copyBtn.style.padding = "4px 10px";
          copyBtn.addEventListener("click", function () {
            if (navigator.clipboard) {
              navigator.clipboard.writeText(order.tracking_number).then(function () {
                showToast("Copied tracking #");
              });
            }
          });
          addKvRow(summaryCard, "Tracking #", order.tracking_number, copyBtn);
        }
        addKvRow(summaryCard, "Ordered", order.order_date);
        if (order.delivered_date) addKvRow(summaryCard, "Delivered", order.delivered_date);
        else if (order.estimated_delivery) addKvRow(summaryCard, "ETA", order.estimated_delivery);
        if (order.total_amount) addKvRow(summaryCard, "Total", order.total_amount);
        addKvRow(summaryCard, "Emails merged", String(order.email_count || 1));
        if (order.last_subject) addKvRow(summaryCard, "Latest email", order.last_subject);
        detailBodyEl.appendChild(summaryCard);

        var noteCard = el("div", "grouped-card");
        var noteRow = el("div", "note-row");
        var noteInput = el("input", "note-input");
        noteInput.type = "text";
        noteInput.maxLength = 200;
        noteInput.placeholder = "Add a note (e.g. left at porch)...";
        noteInput.value = order.note || "";
        var saveNoteBtn = el("button", "btn btn-primary", "Save");
        saveNoteBtn.type = "button";
        saveNoteBtn.addEventListener("click", function () {
          patchOrder(order.id, { note: noteInput.value }, "Note saved").then(closeSheets);
        });
        noteRow.appendChild(noteInput);
        noteRow.appendChild(saveNoteBtn);
        noteCard.appendChild(noteRow);
        detailBodyEl.appendChild(noteCard);

        var actions = el("div", "sheet-actions");
        var trackHref = resolveTrackingUrl(order);
        if (trackHref) {
          var trackLink = el("a", "btn btn-primary sheet-btn", "Track Package");
          trackLink.href = trackHref;
          trackLink.target = "_blank";
          trackLink.rel = "noopener noreferrer";
          actions.appendChild(trackLink);
        }
        if (eff !== "delivered") {
          var doneBtn = el("button", "btn btn-good sheet-btn", "Mark as Delivered");
          doneBtn.type = "button";
          doneBtn.addEventListener("click", function () {
            patchOrder(order.id, { manual_status: "delivered" }, "Marked delivered").then(closeSheets);
          });
          actions.appendChild(doneBtn);
        }
        if (order.manual_status) {
          var resetBtn = el("button", "btn sheet-btn", "Reset to Auto Status");
          resetBtn.type = "button";
          resetBtn.addEventListener("click", function () {
            patchOrder(order.id, { manual_status: null }, "Status reset").then(closeSheets);
          });
          actions.appendChild(resetBtn);
        }
        var archBtn = el("button", order.archived ? "btn sheet-btn" : "btn btn-danger sheet-btn", order.archived ? "Restore from Archive" : "Archive Order");
        archBtn.type = "button";
        archBtn.addEventListener("click", function () {
          patchOrder(order.id, { archived: order.archived ? 0 : 1 }, order.archived ? "Restored order" : "Order archived").then(closeSheets);
        });
        actions.appendChild(archBtn);
        detailBodyEl.appendChild(actions);

        openSheet(detailSheetEl);
      }

      function renderQuotaCard(qInfo, dbRows) {
        if (!quotaGuardCardEl) return;
        while (quotaGuardCardEl.firstChild) quotaGuardCardEl.removeChild(quotaGuardCardEl.firstChild);
        var qu = (qInfo && qInfo.usage) || {};
        var ql = (qInfo && qInfo.limits) || {};
        addKvRow(quotaGuardCardEl, "D1 Writes today", String(qu.rows_written || 0) + " / " + String(ql.max_daily_d1_writes || 25000));
        addKvRow(quotaGuardCardEl, "D1 Reads today", String(qu.rows_read || 0) + " / " + String(ql.max_daily_d1_reads || 1200000));
        addKvRow(quotaGuardCardEl, "API Calls today", String(qu.api_requests || 0) + " / " + String(ql.max_daily_api_requests || 2500));
        addKvRow(quotaGuardCardEl, "Sync Runs today", String(qu.sync_runs || 0) + " / " + String(ql.max_syncs_per_day || 24));
        if (dbRows && typeof dbRows.orders === "number") {
          addKvRow(quotaGuardCardEl, "Stored Orders", String(dbRows.orders) + " / " + String(ql.max_total_orders || 1500));
        }
        addKvRow(quotaGuardCardEl, "Free-Tier Guard", "Hard 429 cutoff well under 100K/d");
      }

      function openAppearanceSheet() {
        while (appearanceSummaryEl.firstChild) appearanceSummaryEl.removeChild(appearanceSummaryEl.firstChild);
        var counts = (state.data && state.data.counts) || { open: 0, past_2m: 0, past_6m: 0, archived: 0 };
        addKvRow(appearanceSummaryEl, "Open orders", String(counts.open || 0));
        addKvRow(appearanceSummaryEl, "Past (last 2 months)", String(counts.past_2m || 0));
        addKvRow(appearanceSummaryEl, "Captured (6 months)", String((counts.open || 0) + (counts.past_6m || 0)));
        addKvRow(appearanceSummaryEl, "Last sync", formatSyncTime(state.data && state.data.last_sync && state.data.last_sync.synced_at));
        renderQuotaCard(state.data && state.data.quota, null);
        openSheet(appearanceSheetEl);
        fetch("/api/usage", { headers: { Accept: "application/json" } })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (u) {
            if (u && u.ok) renderQuotaCard({ usage: u.usage, limits: u.limits }, u.db_rows);
          })
          .catch(function () {});
      }

      async function patchOrder(id, payload, toastMsg) {
        var res = await fetch("/api/orders/" + encodeURIComponent(id), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (res.status === 429) {
          showToast("Cooldown active \u2014 wait a moment");
          return;
        }
        if (!res.ok) {
          showToast("Update failed");
          throw new Error("Update failed");
        }
        if (toastMsg) showToast(toastMsg);
        await loadOrders();
      }

      function renderCard(order) {
        var eff = order.effective_status || order.status;
        var card = el("article", "card");
        card.addEventListener("click", function (evt) {
          if (evt.target && evt.target.closest("a, button")) return;
          openOrderDetail(order);
        });

        var top = el("div", "card-top");
        var wrap = el("div", "retailer-wrap");
        var pal = getAvatarPalette(order.retailer);
        var avatar = el("div", "avatar", getInitials(order.retailer));
        avatar.style.background = pal.bg;
        avatar.style.color = pal.fg;
        wrap.appendChild(avatar);

        var stack = el("div", "retailer-stack");
        stack.appendChild(el("div", "retailer", order.retailer));
        var acctInfo = getAccountInfo(order.account);
        var acctLine = el("div", "acct-line");
        var acctDot = el("span", "dot");
        acctDot.style.background = acctInfo.color;
        acctLine.appendChild(acctDot);
        acctLine.appendChild(document.createTextNode(acctInfo.label));
        stack.appendChild(acctLine);
        wrap.appendChild(stack);

        var pill = el("span", "status-pill st-" + eff, STATUS_LABELS[eff] || eff);
        top.appendChild(wrap);
        top.appendChild(pill);
        card.appendChild(top);

        var items = parseOrderItems(order);
        var thumbUrl = safeImageUrl(order.image_url) || (items.length > 0 ? safeImageUrl(items[0].image_url) : null);
        var preview = el("div", "item-preview");
        if (thumbUrl) {
          var thumbWrap = el("div", "item-thumb-wrap");
          var thumbImg = el("img", "item-thumb");
          thumbImg.src = thumbUrl;
          thumbImg.alt = order.retailer || "Item";
          thumbImg.loading = "lazy";
          thumbImg.setAttribute("referrerpolicy", "no-referrer");
          thumbImg.addEventListener("error", function () {
            if (thumbWrap.parentNode) thumbWrap.parentNode.removeChild(thumbWrap);
          });
          thumbWrap.appendChild(thumbImg);
          if (items.length > 1) {
            thumbWrap.appendChild(el("span", "item-count-badge", "+" + (items.length - 1)));
          }
          preview.appendChild(thumbWrap);
        }
        var itemCopy = el("div", "item-copy");
        itemCopy.appendChild(el("div", "item-title", order.title));
        if (items.length > 0) {
          var subBits = [];
          if (items[0].variant) subBits.push(items[0].variant);
          if (items[0].qty && Number(items[0].qty) > 1) subBits.push("Qty " + items[0].qty);
          if (items.length > 1) subBits.push(items.length + " items");
          if (subBits.length > 0) {
            itemCopy.appendChild(el("div", "item-sub", subBits.join(" \u00b7 ")));
          }
        }
        preview.appendChild(itemCopy);
        card.appendChild(preview);

        if (eff === "ordered" || eff === "shipped" || eff === "out_for_delivery") {
          var steps = eff === "ordered" ? 1 : eff === "shipped" ? 2 : 3;
          var bar = el("div", "progress-track");
          for (var i = 0; i < 4; i += 1) {
            var segClass = "progress-seg";
            if (i < steps) {
              segClass += eff === "out_for_delivery" ? " out" : " filled";
            }
            bar.appendChild(el("div", segClass));
          }
          card.appendChild(bar);
        }

        var meta = el("div", "meta-grid");
        if (order.order_number) meta.appendChild(el("span", null, "#" + order.order_number));
        if (order.carrier) meta.appendChild(el("span", null, order.carrier));
        if (eff === "delivered" && order.delivered_date) {
          meta.appendChild(el("span", null, "Delivered " + formatShortDate(order.delivered_date)));
        } else if (order.estimated_delivery) {
          meta.appendChild(el("span", null, "ETA " + order.estimated_delivery));
        } else {
          meta.appendChild(el("span", null, "Ordered " + formatShortDate(order.order_date)));
        }
        if (order.total_amount) meta.appendChild(el("span", null, order.total_amount));
        card.appendChild(meta);

        var actions = el("div", "actions");
        var trackHref = resolveTrackingUrl(order);
        if (trackHref) {
          var trackLink = el("a", "btn btn-primary", "Track");
          trackLink.href = trackHref;
          trackLink.target = "_blank";
          trackLink.rel = "noopener noreferrer";
          actions.appendChild(trackLink);
        }

        if (state.view === "open") {
          var doneBtn = el("button", "btn btn-good", "Mark delivered");
          doneBtn.type = "button";
          doneBtn.addEventListener("click", function () {
            patchOrder(order.id, { manual_status: "delivered" }, "Marked delivered");
          });
          actions.appendChild(doneBtn);
        } else if (order.manual_status) {
          var reopenBtn = el("button", "btn", "Reset status");
          reopenBtn.type = "button";
          reopenBtn.addEventListener("click", function () {
            patchOrder(order.id, { manual_status: null }, "Status reset");
          });
          actions.appendChild(reopenBtn);
        }

        var detailsBtn = el("button", "btn btn-ghost", "Details \u203A");
        detailsBtn.type = "button";
        detailsBtn.addEventListener("click", function () {
          openOrderDetail(order);
        });
        actions.appendChild(detailsBtn);
        card.appendChild(actions);

        return card;
      }

      function render() {
        var title = VIEW_TITLES[state.view] || "Orders";
        largeTitleEl.textContent = title;
        navCompactTitleEl.textContent = title;

        var data = state.data;
        if (!data) return;

        offlineBannerEl.classList.toggle("show", Boolean(state.offline || state.cooldownNotice));
        if (state.cooldownNotice) {
          offlineBannerEl.textContent = "Cooldown active \u2014 showing cached orders. Try again shortly.";
        } else {
          offlineBannerEl.textContent = "Offline mode \u2014 showing cached orders from your last visit.";
        }
        renderAccountChips(data.orders || []);
        var counts = data.counts || { open: 0, past_2m: 0, past_6m: 0, archived: 0 };
        var cntOpenEl = document.getElementById("cntOpen");
        cntOpenEl.textContent = String(counts.open || 0);
        cntOpenEl.classList.toggle("show", (counts.open || 0) > 0);
        var cntOpenSideEl = document.getElementById("cntOpenSide");
        if (cntOpenSideEl) cntOpenSideEl.textContent = String(counts.open || 0);
        var cntPastSideEl = document.getElementById("cntPastSide");
        if (cntPastSideEl) cntPastSideEl.textContent = String((state.includeOlder ? counts.past_6m : counts.past_2m) || 0);
        var cntArchivedSideEl = document.getElementById("cntArchivedSide");
        if (cntArchivedSideEl) cntArchivedSideEl.textContent = String(counts.archived || 0);
        var syncStr = formatSyncTime(data.last_sync && data.last_sync.synced_at);
        syncMetaEl.textContent = syncStr;
        if (syncMetaSideEl) syncMetaSideEl.textContent = syncStr;

        var olderExtra = Math.max(0, (counts.past_6m || 0) - (counts.past_2m || 0));
        olderBarEl.classList.toggle("show", state.view === "past");
        olderLabelEl.textContent = olderExtra > 0
          ? "Show 2-6 months ago (+" + olderExtra + ")"
          : "Show 2-6 months ago";
        olderSubEl.textContent = state.includeOlder
          ? "Showing all past orders from the last 6 months"
          : "Showing " + (counts.past_2m || 0) + " past orders from the last 2 months";
        olderToggleEl.classList.toggle("on", state.includeOlder);
        olderToggleEl.setAttribute("aria-checked", state.includeOlder ? "true" : "false");

        while (cardsEl.firstChild) cardsEl.removeChild(cardsEl.firstChild);

        var orders = data.orders || [];
        if (orders.length === 0) {
          var msg = state.view === "open"
            ? "No open orders waiting for delivery."
            : state.view === "past"
              ? "No past orders in this window."
              : "No archived orders.";
          cardsEl.appendChild(el("div", "empty", msg));
          return;
        }

        orders.forEach(function (order) {
          cardsEl.appendChild(renderCard(order));
        });
      }

      function setRefreshSpinning(active) {
        if (refreshBtnEl) refreshBtnEl.classList.toggle("spinning", Boolean(active));
        if (refreshBtnSideEl) refreshBtnSideEl.classList.toggle("spinning", Boolean(active));
      }

      async function loadOrders() {
        var canUseDefaultCache = state.account === "all" && !state.q && !state.includeOlder;
        if (canUseDefaultCache) {
          try {
            var preCached = localStorage.getItem(CACHE_KEY + ":" + state.view);
            if (preCached) {
              state.data = JSON.parse(preCached);
              state.offline = false;
              state.cooldownNotice = false;
              render();
            }
          } catch (e) {}
        }

        setRefreshSpinning(true);
        var qs = new URLSearchParams({
          view: state.view,
          account: state.account,
          q: state.q,
          include_older: state.includeOlder ? "1" : "0"
        });
        try {
          var res = await fetch("/api/orders?" + qs.toString(), { headers: { Accept: "application/json" } });
          if (res.status === 429) {
            state.cooldownNotice = true;
            state.offline = false;
            showToast("Cooldown active \u2014 try again shortly");
            try {
              var coolCached = localStorage.getItem(CACHE_KEY + ":" + state.view);
              if (coolCached) state.data = JSON.parse(coolCached);
            } catch (e) {}
            if (state.data) render();
            return;
          }
          if (!res.ok) throw new Error("HTTP " + res.status);
          var payload = await res.json();
          state.data = payload;
          state.offline = false;
          state.cooldownNotice = false;
          try {
            localStorage.setItem(CACHE_KEY + ":" + state.view, JSON.stringify(payload));
          } catch (e) {}
          render();
        } catch (err) {
          state.cooldownNotice = false;
          try {
            var cached = localStorage.getItem(CACHE_KEY + ":" + state.view);
            if (cached) {
              state.data = JSON.parse(cached);
              state.offline = true;
              render();
              return;
            }
          } catch (e) {}
          syncMetaEl.textContent = "Connection error";
        } finally {
          setRefreshSpinning(false);
        }
      }

      function switchView(nextView) {
        if (!nextView) return;
        state.view = nextView;
        document.querySelectorAll(".tab-btn").forEach(function (b) {
          b.classList.toggle("active", b.getAttribute("data-view") === nextView);
        });
        document.querySelectorAll(".side-nav-item[data-view]").forEach(function (b) {
          b.classList.toggle("active", b.getAttribute("data-view") === nextView);
        });
        window.scrollTo({ top: 0, behavior: "smooth" });
        loadOrders();
      }

      document.querySelectorAll(".tab-btn").forEach(function (btn) {
        btn.addEventListener("click", function () {
          switchView(btn.getAttribute("data-view"));
        });
      });

      document.querySelectorAll(".side-nav-item[data-view]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          switchView(btn.getAttribute("data-view"));
        });
      });

      function selectAccount(accountVal) {
        state.account = accountVal || "all";
        renderAccountChips(state.data && state.data.orders);
        loadOrders();
      }

      if (accountChipsEl) {
        accountChipsEl.addEventListener("click", function (e) {
          var chip = e.target && e.target.closest ? e.target.closest(".chip") : null;
          if (!chip) return;
          selectAccount(chip.getAttribute("data-account") || "all");
        });
      }

      if (sidebarAccountsEl) {
        sidebarAccountsEl.addEventListener("click", function (e) {
          var item = e.target && e.target.closest ? e.target.closest(".side-nav-item[data-account]") : null;
          if (!item) return;
          selectAccount(item.getAttribute("data-account") || "all");
        });
      }

      olderToggleEl.addEventListener("click", function () {
        state.includeOlder = !state.includeOlder;
        loadOrders();
      });

      function handleManualRefresh() {
        if (isSyncingInboxes) {
          showToast("Syncing inboxes\u2026");
          return;
        }
        var now = Date.now();
        if (now - lastManualRefreshAt < MANUAL_REFRESH_COOLDOWN_MS) {
          showToast("Up to date \u2014 wait a few seconds");
          return;
        }
        lastManualRefreshAt = now;
        syncInboxesAndReload();
      }

      refreshBtnEl.addEventListener("click", handleManualRefresh);
      if (refreshBtnSideEl) refreshBtnSideEl.addEventListener("click", handleManualRefresh);

      var isSyncingInboxes = false;
      async function syncInboxesAndReload() {
        if (isSyncingInboxes) return;
        var targets = Array.isArray(CONFIGURED_ACCOUNTS) && CONFIGURED_ACCOUNTS.length > 0
          ? CONFIGURED_ACCOUNTS
          : [{ email: "", label: "Inbox" }];
        isSyncingInboxes = true;
        setRefreshSpinning(true);
        showToast("Syncing " + targets.length + " inbox" + (targets.length === 1 ? "" : "es") + "\u2026");
        var totalUpdated = 0;
        var anyConfigured = false;
        var cooldownHit = false;
        var retryAfterSec = 0;
        var hadFailure = false;

        try {
          for (var idx = 0; idx < targets.length; idx += 1) {
            var acct = targets[idx];
            var label = acct.label || acct.email || "Inbox";
            var batchNum = 0;
            var keepGoing = true;
            while (keepGoing && batchNum < 3) {
              syncMetaEl.textContent = "Checking " + label + " (" + (idx + 1) + "/" + targets.length + ")...";
              var res = await fetch("/api/cloud-sync", {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({
                  account: acct.email || undefined,
                  index: idx,
                  continuation: batchNum > 0,
                  finalize: idx === targets.length - 1 && batchNum === 0
                })
              });
              if (res.status === 501) {
                keepGoing = false;
                idx = targets.length;
                break;
              }
              if (res.status === 429) {
                cooldownHit = true;
                try {
                  var coolBody = await res.json();
                  retryAfterSec = Math.max(retryAfterSec, Number(coolBody && coolBody.retry_after_seconds ? coolBody.retry_after_seconds : 0));
                } catch (e) {}
                keepGoing = false;
                break;
              }
              if (!res.ok) {
                hadFailure = true;
                keepGoing = false;
                break;
              }
              anyConfigured = true;
              var payload = await res.json();
              totalUpdated += Number(payload && payload.upserted ? payload.upserted : 0);
              if (payload && Number(payload.remaining || 0) > 0 && batchNum < 2) {
                batchNum += 1;
              } else {
                keepGoing = false;
              }
            }
            if (cooldownHit) break;
          }
        } catch (err) {
          hadFailure = true;
        } finally {
          isSyncingInboxes = false;
          lastManualRefreshAt = Date.now();
          setRefreshSpinning(false);
        }

        await loadOrders();
        if (cooldownHit) {
          showToast(retryAfterSec > 0 ? "Synced recently \u2014 try again in " + retryAfterSec + "s" : "Cooldown active \u2014 showing cached orders");
        } else if (anyConfigured && !hadFailure) {
          showToast(totalUpdated > 0 ? "Synced \u00b7 " + totalUpdated + " updated" : "All inboxes up to date");
        } else if (hadFailure) {
          showToast(anyConfigured ? "Partial sync \u2014 refreshed list" : "Refreshed from server");
        }
      }

      document.getElementById("appearanceBtn").addEventListener("click", openAppearanceSheet);
      var appearanceBtnSideEl = document.getElementById("appearanceBtnSide");
      if (appearanceBtnSideEl) appearanceBtnSideEl.addEventListener("click", openAppearanceSheet);
      document.getElementById("detailClose").addEventListener("click", closeSheets);
      document.getElementById("appearanceClose").addEventListener("click", closeSheets);
      sheetBackdropEl.addEventListener("click", closeSheets);

      document.querySelectorAll(".sheet-chrome").forEach(function (chromeEl) {
        var touchStartY = null;
        chromeEl.addEventListener("touchstart", function (e) {
          if (e.touches && e.touches.length === 1) touchStartY = e.touches[0].clientY;
        }, { passive: true });
        chromeEl.addEventListener("touchend", function (e) {
          if (touchStartY !== null && e.changedTouches && e.changedTouches.length === 1) {
            if (e.changedTouches[0].clientY - touchStartY > 55) closeSheets();
          }
          touchStartY = null;
        }, { passive: true });
      });

      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") {
          closeSheets();
          return;
        }
        if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
          var tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : "";
          var sheetOpen = detailSheetEl.classList.contains("open") || appearanceSheetEl.classList.contains("open");
          if (!sheetOpen && tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
            e.preventDefault();
            searchInputEl.focus();
            searchInputEl.select();
          }
        }
      });

      document.querySelectorAll("[data-theme-choice]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          applyTheme(btn.getAttribute("data-theme-choice"), true);
        });
      });

      var searchTimer = null;
      searchInputEl.addEventListener("input", function () {
        clearSearchBtnEl.classList.toggle("show", searchInputEl.value.length > 0);
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
          state.q = searchInputEl.value.trim();
          loadOrders();
        }, 180);
      });

      clearSearchBtnEl.addEventListener("click", function () {
        searchInputEl.value = "";
        clearSearchBtnEl.classList.remove("show");
        state.q = "";
        loadOrders();
      });

      window.addEventListener("scroll", function () {
        navbarEl.classList.toggle("scrolled", window.scrollY > 36);
      }, { passive: true });

      renderAccountChips([]);
      initTheme();
      loadOrders();
    })();
  </script>
</body>
</html>`;

export function renderAppHtml(accounts = []) {
  const safe = Array.isArray(accounts) ? accounts : [];
  const json = JSON.stringify(safe).replace(/</g, "\\u003c");
  return APP_HTML_TEMPLATE.replace("/*__ACCOUNTS_JSON__*/[]", json);
}

async function runCloudSyncRequest(request, env) {
  let body = {};
  const raw = await request.text();
  if (raw && raw.trim()) {
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonResponse({ error: "Invalid JSON" }, 400);
    }
  }
  return handleCloudSync(env, body, {
    extractD1Meta,
    checkDailyQuota,
    recordDailyQuota,
    getTodayQuota,
    getQuotaLimitsSnapshot,
    getCountsAndSync,
    sanitizeItemsJson,
    sanitizeImageUrl,
    sanitizeHttpUrl,
    cleanText,
    utcDayKey,
    secondsUntilUtcMidnight,
    jsonResponse,
    pastDefaultDays: PAST_DEFAULT_DAYS,
    maxSyncsPerDay: MAX_SYNCS_PER_DAY,
    maxSyncRunsHistory: MAX_SYNC_RUNS_HISTORY,
    maxQuotaHistoryDays: MAX_QUOTA_HISTORY_DAYS,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/health") {
        const blocked = await guardEndpoint(env, { bucket: "health", burstLimit: PAGE_BURST_LIMIT });
        if (blocked) return blocked;
        return jsonResponse({ ok: true });
      }

      const accessCheck = await requireUserAccess(request, env, ctx);
      if (!accessCheck.ok) {
        return jsonResponse({ error: accessCheck.error }, accessCheck.status);
      }

      if (path === "/api/cloud-sync" && request.method === "POST") {
        return await runCloudSyncRequest(request, env);
      }

      if (path === "/" || path === "/index.html") {
        const blocked = await guardEndpoint(env, { bucket: "page", burstLimit: PAGE_BURST_LIMIT });
        if (blocked) return blocked;
        return new Response(renderAppHtml(parseAccountsConfig(env)), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (path === "/manifest.webmanifest") {
        return new Response(MANIFEST_JSON, {
          headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" },
        });
      }

      if (path === "/icon-180.png") {
        return new Response(base64ToUint8Array(ICON_180_B64), {
          headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
        });
      }

      if (path === "/icon.svg") {
        return new Response(ICON_SVG, {
          headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=86400" },
        });
      }

      if (path === "/api/usage" && request.method === "GET") {
        const blocked = await guardEndpoint(env, { bucket: "read", burstLimit: READ_BURST_LIMIT });
        if (blocked) return blocked;
        return await handleGetUsage(env);
      }

      if (path === "/api/orders" && request.method === "GET") {
        const blocked = await guardEndpoint(env, {
          bucket: "read",
          burstLimit: READ_BURST_LIMIT,
          quotaKind: "read",
          estimatedWrites: 1,
          estimatedReads: 1200,
        });
        if (blocked) return blocked;
        const view = url.searchParams.get("view") || "open";
        const account = url.searchParams.get("account") || "all";
        const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
        const includeOlder = url.searchParams.get("include_older") === "1";

        const { sql, params, cutoff2m } = buildOrdersQuery({ view, account, q, includeOlder });
        const rowsRes = await env.DB.prepare(sql).bind(...params).all();
        const meta = await getCountsAndSync(env.DB, cutoff2m);
        const totalReads = extractD1Meta(rowsRes).rowsRead + meta.d1Meta.rowsRead;
        await recordDailyQuota(env.DB, { apiRequests: 1, rowsRead: totalReads, rowsWritten: 0 });
        return jsonResponse({
          view,
          cutoff_2m: cutoff2m,
          orders: rowsRes?.results ?? [],
          counts: meta.counts,
          last_sync: meta.last_sync,
          quota: meta.quota,
        });
      }

      if (path.startsWith("/api/orders/") && request.method === "PATCH") {
        const blocked = await guardEndpoint(env, {
          bucket: "patch",
          burstLimit: PATCH_BURST_LIMIT,
          quotaKind: "write",
          estimatedWrites: 10,
          estimatedReads: 600,
        });
        if (blocked) return blocked;
        const orderId = decodeURIComponent(path.slice("/api/orders/".length));
        if (!orderId || orderId.includes("/")) {
          return jsonResponse({ error: "Invalid order ID" }, 400);
        }
        return await handlePatchOrder(request, env, orderId);
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          path,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  },
};
