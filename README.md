<p align="center">
  <img src="docs/app-icon.svg" width="96" height="96" alt="Order Tracker App Icon" />
</p>

<h1 align="center">Order Tracker</h1>

<p align="center">
  Private, iOS-native parcel &amp; order tracker powered entirely by <strong>Cloudflare Workers + D1 + Zero Trust Access</strong>, syncing directly from Gmail and iCloud Mail over IMAPS using encrypted app passwords with <strong>zero ongoing cost</strong>.
</p>

---

## Screenshots

<table>
  <tr>
    <th align="center">Light Mode</th>
    <th align="center">Dark Mode</th>
    <th align="center">Order Details Sheet</th>
  </tr>
  <tr>
    <td align="center">
      <img src="docs/screenshot-light.png" width="250" alt="Order Tracker Light Mode on iPhone" />
    </td>
    <td align="center">
      <img src="docs/screenshot-dark.png" width="250" alt="Order Tracker Dark Mode on iPhone" />
    </td>
    <td align="center">
      <img src="docs/screenshot-detail.png" width="250" alt="Order Tracker Order Details Sheet on iPhone" />
    </td>
  </tr>
</table>

---

## How It Works

Order Tracker runs **100% on Cloudflare** (zero local computer, server, or Cron Triggers required):

1. **Cloudflare Workers IMAPS Sync (`cloudflare:sockets` on port `993`):** When you tap refresh in the app, the Worker connects directly to Gmail and iCloud Mail using your encrypted `IMAP_ACCOUNTS_JSON` Worker secret, parses purchase confirmations and carrier emails deterministically, and strips addresses, phone numbers, postcodes, and card digits before storing summaries.
2. **Cloudflare D1:** Stores sanitized order timelines (`orders`), sync checkpoints (`seen_emails`), run logs (`sync_runs`), and persisted daily quota counters (`daily_quota`).
3. **Cloudflare Access:** Locks every route at the edge so only your chosen email identity (via One-Time PIN) can open the app or API.

---

## Features

- **iOS-Native Liquid Glass UI** — Floating blurred bottom tab bar, large collapsing navigation header, bottom-sheet detail modals with swipe-to-dismiss, and automatic/manual **Auto · Light · Dark** theme switching.
- **PWA + Mobile Safari Ready** — Works seamlessly both installed via **Add to Home Screen** (`black-translucent` safe-area layout) and inside Safari tabs.
- **Smart Lifecycle Merging** — Combines retailer confirmations, 3PL warehouse notices, and carrier tracking updates (Royal Mail, Evri, DPD, DHL, Amazon Shipping, Yodel/InPost, Relay, UPS, FedEx, Parcelforce, USPS) into one clean timeline card.
- **Items & Product Thumbnails** — Extracts line items, quantities, variants, prices, and HTTPS product thumbnails while filtering tracking pixels, VAT/subtotal noise, and promo banners.
- **Direct Carrier Deep Links** — Passes tracking numbers directly to the carrier tracking portal wherever supported, while preserving authenticated tokenized links (e.g. `dpd.co.uk/d/...`, `ryml.me/?...`, Relay).
- **2-Month / 6-Month Rolling Window** — Shows all active **Open** deliveries (captured up to 6 months back) and defaults **Past** orders to the last **2 months** with a one-tap toggle for **2–6 months ago**.
- **Anti-Billing Cooldown Guardrails** — Built-in sync cooldowns, daily caps, burst rate limiting, and client debounce keep usage tiny inside Cloudflare's permanently free tier.

---

## Zero-Cost Cloudflare Free Tier & Cooldown Guardrails

This app is designed to run for **\$0/month** on Cloudflare's permanent Free plans:

| Service | Free Tier Limit | Built-In App Protection |
| --- | --- | --- |
| **Workers Free** | 100,000 requests/day **hard cap** (shared across account) | `MAX_DAILY_API_REQUESTS = 2,500/day`, `READ_BURST_LIMIT = 45/min`, `PATCH_BURST_LIMIT = 20/min`, `PAGE_BURST_LIMIT = 30/min`, `5s` client refresh debounce |
| **D1 Free** | 5M rows read/day, 100k rows written/day, 5 GB storage (hard daily caps at `00:00 UTC`) | Persisted `daily_quota` hard cutoffs: `MAX_DAILY_D1_WRITES = 25,000`, `MAX_DAILY_D1_READS = 1,200,000`, `MAX_DAILY_WRITE_OPS = 300`, `MAX_SYNCS_PER_DAY = 24`, `MAX_TOTAL_ORDERS = 1,500` |
| **Zero Trust Free** | Up to 50 users permanently free (extra seats blocked unless manually upgraded) | Locked to `1` single email (`ALLOWED_EMAIL`) |

If any daily quota or burst rate limit triggers, the Worker returns HTTP `429` (`Retry-After`) before touching data, `/api/usage` reports live daily counters, and the UI gracefully falls back to your cached orders with a cooldown banner instead of retrying in a loop.

---

## Quick Start

### 1. Clone & Configure Worker

```bash
git clone <your-repo-url> order-tracker
cd order-tracker
cp worker/wrangler.example.jsonc worker/wrangler.jsonc
```

### 2. Create D1 Database & Deploy Worker

```bash
cd worker
npx wrangler d1 create order-tracker-db
# Copy the returned database_id into your gitignored worker/wrangler.jsonc (never commit it)
npx wrangler d1 execute order-tracker-db --remote --file=schema.sql
npx wrangler deploy
```

Set Worker variables in `worker/wrangler.jsonc` (or **Cloudflare Dashboard → Worker Settings → Variables and Secrets**):
- `ALLOWED_EMAIL`: your login email (e.g. `you@icloud.com`)
- `REQUIRE_ACCESS`: `"true"`
- `ACCOUNTS_JSON`: JSON array of `{ "email", "label", "color" }` objects for the UI inbox filter chips

### 3. Add IMAP App Passwords as a Worker Secret

Create an Apple App-Specific Password at [account.apple.com](https://account.apple.com) (**Sign-In and Security → App-Specific Passwords**) for iCloud Mail, and a **Google App Password** at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords) (requires 2-Step Verification) for each Gmail account, then store them as an encrypted Cloudflare Worker secret (`IMAP_ACCOUNTS_JSON`):

```bash
cd worker
npx wrangler secret put IMAP_ACCOUNTS_JSON
```

Example `IMAP_ACCOUNTS_JSON` payload:
```json
[
  {"email": "you@icloud.com", "host": "imap.mail.me.com", "port": 993, "mode": "icloud", "password": "xxxx-xxxx-xxxx-xxxx"},
  {"email": "you@gmail.com", "host": "imap.gmail.com", "port": 993, "mode": "gmail", "password": "xxxxxxxxxxxxxxxx"}
]
```

### 4. Lock Down with Cloudflare Access

1. In **Cloudflare Zero Trust → Access → Applications**, create a **Self-hosted** application covering your Worker domain (`*.workers.dev`).
2. Add an **Allow** policy with Email = `you@icloud.com` (One-Time PIN).
3. Open your Worker URL in **Safari on iPhone**, sign in with your One-Time PIN, and optionally tap **Share → Add to Home Screen** for standalone PWA mode.

---

## Project Layout

```text
order-tracker/
├── README.md                        # Setup, architecture, and Free Tier guardrails
├── docs/
│   ├── app-icon.svg                 # App icon used in README & PWA
│   ├── screenshot-light.png         # iPhone Light Mode screenshot
│   ├── screenshot-dark.png          # iPhone Dark Mode screenshot
│   └── screenshot-detail.png        # Order details sheet screenshot
└── worker/
    ├── schema.sql                   # D1 schema (orders, seen_emails, sync_runs, daily_quota)
    ├── wrangler.example.jsonc       # Example Wrangler configuration & bindings
    └── src/
        ├── index.js                 # Worker entrypoint, Access auth, quota guardrails, & UI
        ├── cloud_sync.js            # Incremental IMAPS sync & D1 order lifecycle merger
        ├── imap.js                  # Pure JS IMAPS client (cloudflare:sockets) & MIME decoder
        └── parser.js                # Deterministic order/carrier parser & privacy sanitizer
```

