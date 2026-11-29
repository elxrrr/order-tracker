# Order Tracker

> Private, iOS-native parcel & order tracker powered by **Cloudflare Workers + D1 + Zero Trust Access**, synced locally from your Gmail and iCloud Mail inboxes with **zero ongoing cost**.

![Platform](https://img.shields.io/badge/UI-iOS%20PWA%20%26%20Safari-007aff?style=flat-square)
![Edge](https://img.shields.io/badge/Edge-Cloudflare%20Workers%20%2B%20D1-f38020?style=flat-square)
![Auth](https://img.shields.io/badge/Auth-Cloudflare%20Access-2c6e91?style=flat-square)
![Sync](https://img.shields.io/badge/Sync-Python%203%20(Mac)-3776ab?style=flat-square)
![Billing](https://img.shields.io/badge/Cloudflare%20Cost-%240%20Free%20Tier-248a3d?style=flat-square)

---

## Why This Exists

Most order-tracking apps ask for full OAuth read access to your inbox on a third-party server. **Order Tracker** flips that model:

1. Your **Mac** fetches and parses purchase confirmations and carrier emails locally, strips addresses, phone numbers, postcodes, and card digits, and pushes only sanitized order summaries.
2. **Cloudflare Workers + D1** hosts a fast, Liquid-Glass iOS interface accessible 24/7 from your iPhone — even when your Mac is asleep or powered off.
3. **Cloudflare Access** locks every route at the edge so only your chosen email identity (via One-Time PIN) can open the app or API.

---

## Features

- **iOS-Native Liquid Glass UI** — Floating blurred bottom tab bar, large collapsing navigation header, bottom-sheet detail modals with swipe-to-dismiss, and automatic/manual **Auto · Light · Dark** theme switching.
- **PWA + Mobile Safari Ready** — Works seamlessly both installed via **Add to Home Screen** (`black-translucent` safe-area layout) and inside Safari tabs.
- **Smart Lifecycle Merging** — Combines retailer confirmations, 3PL warehouse notices, and carrier tracking updates (Royal Mail, Evri, DPD, DHL, Amazon Shipping, Yodel/InPost, Relay, UPS, FedEx, Parcelforce, USPS) into one clean timeline card.
- **Items & Product Thumbnails** — Extracts line items, quantities, variants, prices, and HTTPS product thumbnails while filtering tracking pixels, VAT/subtotal noise, and promo banners.
- **Direct Carrier Deep Links** — Passes tracking numbers directly to the carrier tracking portal wherever supported, while preserving authenticated tokenized links (e.g. `dpd.co.uk/d/...`, `ryml.me/?...`, Relay).
- **Privacy Scrubbing** — Automatically redacts postcodes, phone numbers, card last-4 digits, and street addresses before saving to SQLite or pushing to D1.
- **2-Month / 6-Month Rolling Window** — Shows all active **Open** deliveries (captured up to 6 months back) and defaults **Past** orders to the last **2 months** with a one-tap toggle for **2–6 months ago**.
- **Anti-Billing Cooldown Guardrails** — Built-in sync cooldowns, daily caps, burst rate limiting, and client debounce keep usage tiny inside Cloudflare's permanently free tier.

---

## Architecture

```mermaid
flowchart LR
    G["Gmail & iCloud Inboxes"] -->|"Local Sync (Mac CLI + Keychain)"| P["Email Parser & Privacy Scrubber"]
    P --> S["Local SQLite (data/orders.db)"]
    S -->|"POST /api/sync + Service Token + X-Sync-Secret"| W["Cloudflare Worker"]
    W --> D["Cloudflare D1 (order-tracker-db)"]
    U["iPhone PWA / Safari"] -->|"Cloudflare Access One-Time PIN"| W
```

---

## Zero-Cost Cloudflare Free Tier & Cooldown Guardrails

This app is designed to run for **\$0/month** on Cloudflare's permanent Free plans:

| Service | Free Tier Limit | Built-In App Protection |
| --- | --- | --- |
| **Workers Free** | 100,000 requests/day **hard cap** (no overage billing) | `READ_BURST_LIMIT = 60/min`, `PATCH_BURST_LIMIT = 30/min`, `5s` client refresh debounce |
| **D1 Free** | 5M rows read/day, 100k rows written/day, 5 GB storage (hard daily caps at `00:00 UTC`) | `SYNC_COOLDOWN_SECONDS = 60`, `MAX_SYNCS_PER_DAY = 48`, `MAX_ORDERS_PER_SYNC = 1000`, `MAX_SYNC_BYTES = 1 MB` |
| **Zero Trust Free** | Up to 50 users permanently free (extra seats blocked unless manually upgraded) | Locked to `1` single email (`ALLOWED_EMAIL`) |

If a rate limit or cooldown triggers, the Worker returns HTTP `429` (`Retry-After`) with zero D1 writes, and the UI gracefully falls back to your cached orders with a cooldown banner instead of retrying in a loop.

> **Tip:** To verify your account has no paid subscriptions, check `dash.cloudflare.com` -> **Manage Account** -> **Billing** -> **Subscriptions**. Pure Free plans without an active Workers Paid subscription never incur usage overages.

---

## Offline & Mac-Off Behavior

| Scenario | What Works |
| --- | --- |
| **Mac is off / asleep** | **Works normally.** All synced orders, carrier Track links, item lists/images, **Mark delivered**, **Reset status**, **Archive**, and **Notes** run directly on Cloudflare Workers + D1. New inbox emails simply sync next time your Mac pushes. |
| **iPhone goes offline (app already open)** | **Offline cache works.** Each tab (`open`, `past`, `archived`) caches its payload in `localStorage` and shows an **Offline mode** banner until connectivity returns. Updates (`PATCH`) require internet. |
| **iPhone cold-launch offline** | **Requires brief connection.** Because Cloudflare Access protects `/` and `/api/*` at the edge (`Cache-Control: no-store`), opening the app from a completely killed state without signal cannot validate your Access session until online. |

---

## Quick Start

### 1. Clone & Configure Locally

```bash
git clone <your-repo-url> order-tracker
cd order-tracker
cp config.example.json data/config.json
cp worker/wrangler.example.jsonc worker/wrangler.jsonc
```

Edit `data/config.json` (gitignored) with your own Worker URL, email addresses, chip labels, and hex dot colors.

### 2. Create D1 Database & Deploy Worker

```bash
cd worker
npx wrangler d1 create order-tracker-db
# Copy the returned database_id into your gitignored worker/wrangler.jsonc (never commit it)
npx wrangler d1 execute order-tracker-db --remote --file=schema.sql
npx wrangler secret put SYNC_SECRET
npx wrangler deploy
```

Set Worker variables in `worker/wrangler.jsonc` (or Cloudflare Dashboard -> Worker Settings -> Variables and Secrets):
- `ALLOWED_EMAIL`: your login email (e.g. `you@icloud.com`)
- `REQUIRE_ACCESS`: `"true"`
- `ACCOUNTS_JSON`: JSON array matching your `data/config.json` `accounts` list for UI inbox chips

### 3. Lock Down with Cloudflare Access

1. In **Cloudflare Zero Trust -> Access -> Applications**, create a **Self-hosted** application covering your Worker domain (`*.workers.dev`).
2. Add an **Allow** policy with Email = `you@icloud.com` (One-Time PIN).
3. Under **Service Auth -> Service Tokens**, create a token for Mac sync pushes and add a **Service Auth** policy for `/api/sync`.

### 4. Store Credentials in macOS Keychain

Create an Apple App-Specific Password at [account.apple.com](https://account.apple.com) (**Sign-In and Security -> App-Specific Passwords**), then store your secrets securely in Keychain (never in code):

```bash
# iCloud IMAP App-Specific Password
security add-generic-password -U -s order-tracker-icloud -a you@icloud.com -w

# Worker sync secret + Cloudflare Access Service Token
security add-generic-password -U -s order-tracker-sync-secret -a order-tracker -w
security add-generic-password -U -s order-tracker-cf-access-id -a order-tracker -w
security add-generic-password -U -s order-tracker-cf-access-secret -a order-tracker -w
```

### 5. Run Sync & Open on iPhone

```bash
# Sync all configured accounts and push sanitized orders to Cloudflare D1
python3 -m sync.sync_orders --accounts all --push --summary

# Preview locally at http://127.0.0.1:8787
python3 -m sync.local_server

# Run the test suite
python3 -m unittest discover -s tests -v
```

Open your Worker URL in **Safari on iPhone**, sign in with your One-Time PIN, and optionally tap **Share -> Add to Home Screen** for standalone PWA mode.

---

## Lost Mac or New Mac Recovery

Nothing critical is lost if your Mac dies or gets replaced:

- **Your data stays online:** All synced orders, notes, archived flags, and manual status overrides live safely in Cloudflare D1 (`order-tracker-db`).
- **Moving to a new Mac:** Clone the repo, recreate `data/config.json`, add your Keychain credentials (or export `ORDER_TRACKER_SYNC_SECRET`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `ICLOUD_APP_PASSWORD`), and run `python3 -m sync.sync_orders --accounts all --push`.
- **If a Mac is lost or stolen:**
  1. Revoke its **Apple App-Specific Password** at [account.apple.com](https://account.apple.com).
  2. Rotate `SYNC_SECRET` (`wrangler secret put SYNC_SECRET`) and revoke the old **Service Token** in Cloudflare Zero Trust.
  3. Revoke Gmail app access in your Google Account Security settings if needed.

---

## Privacy & GitHub Safety

- `.gitignore` excludes `data/` (`orders.db`, `email_cache.sqlite`, `config.json`), `worker/wrangler.jsonc`, `.env`, and `.dev.vars`.
- Zero personal email addresses, D1 database UUIDs, Worker subdomains, or Cloudflare account IDs are committed in source.
- Run `python3 -m unittest discover -s tests -v` before pushing — an automated leak check verifies that no personal identifiers appear in tracked files.
