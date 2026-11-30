<p align="center">
  <img src="docs/app-icon.svg" width="96" height="96" alt="Order Tracker App Icon" />
</p>

<h1 align="center">Order Tracker</h1>

<p align="center">
  Private, iOS-native parcel &amp; order tracker powered by <strong>Cloudflare Workers + D1 + Zero Trust Access</strong>, synced locally from your Gmail and iCloud Mail inboxes with <strong>zero ongoing cost</strong>.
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

## Why This Exists

Most order-tracking apps ask for full OAuth read access to your inbox on a third-party server. **Order Tracker** flips that model:

1. Your **Mac** fetches and parses purchase confirmations and carrier emails locally, strips addresses, phone numbers, postcodes, and card digits, and pushes only sanitized order summaries.
2. **Cloudflare Workers + D1** hosts a fast, Liquid-Glass iOS interface accessible 24/7 from your iPhone.
3. **Cloudflare Access** locks every route at the edge so only your chosen email identity (via One-Time PIN) can open the app or API.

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
| **Workers Free** | 100,000 requests/day **hard cap** (no overage billing) | `READ_BURST_LIMIT = 60/min`, `PATCH_BURST_LIMIT = 30/min`, `5s` client refresh debounce |
| **D1 Free** | 5M rows read/day, 100k rows written/day, 5 GB storage (hard daily caps at `00:00 UTC`) | `SYNC_COOLDOWN_SECONDS = 60`, `MAX_SYNCS_PER_DAY = 48`, `MAX_ORDERS_PER_SYNC = 1000`, `MAX_SYNC_BYTES = 1 MB` |
| **Zero Trust Free** | Up to 50 users permanently free (extra seats blocked unless manually upgraded) | Locked to `1` single email (`ALLOWED_EMAIL`) |

If a rate limit or cooldown triggers, the Worker returns HTTP `429` (`Retry-After`) with zero D1 writes, and the UI gracefully falls back to your cached orders with a cooldown banner instead of retrying in a loop.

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

Create an Apple App-Specific Password at [account.apple.com](https://account.apple.com) (**Sign-In and Security -> App-Specific Passwords**) for iCloud Mail, and a **Google App Password** at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords) (requires 2-Step Verification) for each Gmail account, then store them securely in Keychain:

```bash
# iCloud IMAP App-Specific Password
security add-generic-password -U -s order-tracker-icloud -a you@icloud.com -w

# Gmail IMAP App Passwords (repeat for each Gmail address)
security add-generic-password -U -s order-tracker-gmail -a you@gmail.com -w

# Worker sync secret + Cloudflare Access Service Token
security add-generic-password -U -s order-tracker-sync-secret -a order-tracker -w
security add-generic-password -U -s order-tracker-cf-access-id -a order-tracker -w
security add-generic-password -U -s order-tracker-cf-access-secret -a order-tracker -w
```

### 5. Run Sync & Open on iPhone

```bash
# Sync new emails (incremental delta sync by default) and push changes to Cloudflare D1
python3 -m sync.sync_orders --accounts all --push --summary

# Force a full 6-month rescan and full D1 sync
python3 -m sync.sync_orders --accounts all --full --push

# Preview locally at http://127.0.0.1:8787
python3 -m sync.local_server

# Run the test suite
python3 -m unittest discover -s tests -v
```

Open your Worker URL in **Safari on iPhone**, sign in with your One-Time PIN, and optionally tap **Share -> Add to Home Screen** for standalone PWA mode.

### 6. Automatic Background Sync on macOS (Optional)

You can let your Mac run incremental delta syncs automatically in the background via `launchd` (every 60 minutes by default while your Mac is awake; idle checks with no order changes skip pushing to Cloudflare for 0 D1 writes) and view/toggle it in **System Settings -> General -> Login Items & Extensions -> Allow in the Background**:

```bash
# Install & start background sync every 60 minutes (customize with --interval SECONDS, min 300)
python3 -m sync.launchd_setup install

# Check LaunchAgent status and inspect recent data/sync.log output
python3 -m sync.launchd_setup status

# Run an immediate sync with summary & log output (or double-click scripts/sync-now.command)
python3 -m sync.launchd_setup run

# Stop & remove the background job
python3 -m sync.launchd_setup uninstall
```

All run output is saved locally to gitignored `data/sync.log` (automatically trimmed once it exceeds 512 KB).
