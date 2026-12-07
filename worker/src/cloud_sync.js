/* Cloudflare-native incremental IMAPS sync & D1 order merger (zero Crons, 10ms CPU safe). */

import { fetchNewEmailsForAccount } from "./imap.js";
import { CARRIER_DOMAINS, buildCanonicalTrackingUrl, parseOrderEmail } from "./parser.js";

const CLOUD_SYNC_COOLDOWN_SECONDS = 60;
const LOOKBACK_DAYS = 7;
const MAX_NEW_PER_CALL = 5;
const SEEN_RETENTION_DAYS = 90;
const _accountLastSyncMs = new Map();

const CARRIER_NAMES = new Set(Object.values(CARRIER_DOMAINS));
const SEPARATE_ITEM_MARKETPLACES = new Set(["vinted", "depop", "ebay", "etsy"]);
const GENERIC_3PL_NAMES = new Set([
  "frosts group",
  "green fulfilment",
  "advanced supply chain group",
  "advanced supply chain group ltd",
  "arvato",
  "arvato uk",
  "fulfiller",
]);
const GENERIC_TITLE_PHRASES = [
  "parcel has been delivered",
  "parcel is on its way",
  "due to be delivered",
  "we're expecting your",
  "we've got your",
  "your order has been received",
  "your order is confirmed",
  "order confirmation",
  "sending from:",
  "we've just received",
  "thanks for your",
  "we're processing your order",
  "your order is on the way",
];
const STATUS_RANK = {
  ordered: 1,
  shipped: 2,
  out_for_delivery: 3,
  delivered: 4,
  cancelled: 5,
  returned: 5,
};

function normRetailer(name) {
  let cleaned = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  for (const suffix of ["ltd", "limited", "uk", "inc", "llc", "co", "group"]) {
    if (cleaned.endsWith(suffix) && cleaned.length > suffix.length + 2) {
      cleaned = cleaned.slice(0, -suffix.length);
    }
  }
  return cleaned;
}

function normToken(val) {
  return val ? String(val).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}

function isZeroAmount(amt) {
  const m = String(amt || "").match(/(\d+(?:,\d{3})*(?:\.\d{2})?)/);
  if (!m) return true;
  const n = Number(m[1].replace(/,/g, ""));
  return !Number.isFinite(n) || n === 0;
}

function normMarketplaceItemTitle(title) {
  const cleaned = String(title || "")
    .replace(/^(?:order update for|your receipt for|receipt for|purchase confirmation for)\s+/i, "")
    .trim();
  return normToken(cleaned);
}

function isEvriBusinessRef(trk) {
  return /^\d{7,9}$/.test(normToken(trk));
}

function isCrossBorderTracking(trk) {
  const norm = String(trk || "").trim().toUpperCase();
  return /^(?:4PX[A-Z0-9]{10,}|WNB[A-Z0-9]{10,}|YT\d{14,20}|LP\d{12,18}|YW[A-Z0-9]{10,}|[A-Z0-9]{12,24}CN)$/.test(
    norm,
  );
}

function sameOrderSuffix(ordA, ordB) {
  const a = normToken(ordA);
  const b = normToken(ordB);
  if (!a || !b) return false;
  if (a === b) return true;
  const da = a.match(/(\d{5,})$/);
  const db = b.match(/(\d{5,})$/);
  if (!da || !db) return false;
  const sa = da[1];
  const sb = db[1];
  return Math.min(sa.length, sb.length) >= 5 && (sa.endsWith(sb) || sb.endsWith(sa));
}

function isGenericRetailer(name) {
  const s = String(name || "").trim();
  const low = s.toLowerCase();
  return CARRIER_NAMES.has(s) || s === "Store" || s === "Parcel" || GENERIC_3PL_NAMES.has(low);
}

function betterTitle(current, candidate) {
  if (!current) return candidate;
  if (!candidate) return current;
  const curGen = GENERIC_TITLE_PHRASES.some((w) => current.toLowerCase().includes(w));
  const candGen = GENERIC_TITLE_PHRASES.some((w) => candidate.toLowerCase().includes(w));
  if (curGen && !candGen) return candidate;
  if (!curGen && candGen) return current;
  return candidate.length > current.length && current.length < 25 ? candidate : current;
}

const JUNK_VARIANT_PART_RE = /^(?:(?:product|item|order|bundle|multibuy|member|offer|promo(?:tion)?)\s+savings?\b|(?:order\s+)?discount(?:\s*\([^)]*\))?(?:\s*[:\-].*)?$|sub-?total$|advantage\s+card\b|special\s+offer\b|you(?:'|’)?re\s+saving\b|you\s+saved?\b|savings?\b)/i;

function cleanVariant(variant) {
  if (!variant) return null;
  const parts = String(variant)
    .split(/\s*·\s*/)
    .map((p) => p.trim())
    .filter((p) => p && !JUNK_VARIANT_PART_RE.test(p));
  return parts.length > 0 ? parts.join(" · ") : null;
}

function mergeItems(existing, incoming, preferIncomingPrices = false) {
  const byKey = new Map();
  const orderedKeys = [];
  const addItem = (src) => {
    const name = String(src.name || "").trim();
    const nameKey = normToken(name);
    const cleanedVariant = cleanVariant(src.variant);
    const varKey = normToken(cleanedVariant);
    if (!name || !nameKey) return;
    const key = varKey ? `${nameKey}|${varKey}` : nameKey;

    let targetKey = byKey.has(key) ? key : null;
    if (!targetKey) {
      const sameNameKeys = orderedKeys.filter((k) => normToken(byKey.get(k).name) === nameKey);
      if (!varKey && sameNameKeys.length === 1) {
        targetKey = sameNameKeys[0];
      } else if (varKey) {
        const unvariantedSame = sameNameKeys.filter((k) => !normToken(byKey.get(k).variant));
        if (unvariantedSame.length === 1) targetKey = unvariantedSame[0];
      }
    }

    if (!targetKey) {
      byKey.set(key, {
        name: name.slice(0, 140),
        qty: parseInt(src.qty || 1, 10) || 1,
        variant: cleanedVariant,
        price: src.price || null,
        image_url: src.image_url || null,
      });
      orderedKeys.push(key);
    } else {
      const cur = byKey.get(targetKey);
      if (!cur.image_url && src.image_url) cur.image_url = src.image_url;
      if (!cur.variant && cleanedVariant) cur.variant = cleanedVariant;
      if (src.price && !isZeroAmount(src.price) && (!cur.price || isZeroAmount(cur.price))) cur.price = src.price;
      if ((parseInt(src.qty || 1, 10) || 1) > cur.qty) cur.qty = parseInt(src.qty || 1, 10) || 1;
    }
  };

  for (const src of existing || []) {
    if (!src || typeof src !== "object") continue;
    if (orderedKeys.length >= 12) break;
    addItem(src);
  }

  const existingHasPriced = orderedKeys.some((k) => {
    const p = byKey.get(k).price;
    return p && !isZeroAmount(p);
  });
  const incomingHasPriced = (incoming || []).some((it) => it && it.price && !isZeroAmount(it.price));

  for (const src of incoming || []) {
    if (!src || typeof src !== "object") continue;
    const name = String(src.name || "").trim();
    const nameKey = normToken(name);
    const cleanedVariant = cleanVariant(src.variant);
    const varKey = normToken(cleanedVariant);
    if (!name || !nameKey) continue;

    const sepIdx = name.indexOf(" — ");
    const baseNameKey = sepIdx !== -1 ? normToken(name.slice(0, sepIdx)) : nameKey;
    const key = varKey ? `${nameKey}|${varKey}` : nameKey;

    let targetKey = byKey.has(key) ? key : null;
    let skipAppend = false;

    if (!targetKey) {
      const sameNameKeys = orderedKeys.filter((k) => normToken(byKey.get(k).name) === nameKey);
      if (!varKey) {
        if (sameNameKeys.length === 1) {
          targetKey = sameNameKeys[0];
        } else if (sameNameKeys.length > 1) {
          skipAppend = true;
        }
      } else {
        const unvariantedSame = sameNameKeys.filter((k) => !normToken(byKey.get(k).variant));
        if (unvariantedSame.length === 1) targetKey = unvariantedSame[0];
      }
    }

    if (!targetKey && !skipAppend && !varKey) {
      const baseMatches = orderedKeys.filter((k) => {
        const item = byKey.get(k);
        if (normToken(item.variant)) return false;
        const itemSep = item.name.indexOf(" — ");
        const itemBaseKey = itemSep !== -1 ? normToken(item.name.slice(0, itemSep)) : normToken(item.name);
        return itemBaseKey === baseNameKey && (sepIdx !== -1) !== (itemSep !== -1);
      });
      if (baseMatches.length === 1) targetKey = baseMatches[0];
    }

    if (skipAppend) continue;

    if (!targetKey) {
      if (!preferIncomingPrices && existingHasPriced && !incomingHasPriced) continue;
      if (orderedKeys.length >= 12) break;
      byKey.set(key, {
        name: name.slice(0, 140),
        qty: parseInt(src.qty || 1, 10) || 1,
        variant: cleanedVariant,
        price: src.price || null,
        image_url: src.image_url || null,
      });
      orderedKeys.push(key);
    } else {
      const cur = byKey.get(targetKey);
      if (!cur.image_url && src.image_url) cur.image_url = src.image_url;
      if (!cur.variant && cleanedVariant) cur.variant = cleanedVariant;
      if (!cur.variant && name.includes(" — ") && !cur.name.includes(" — ")) cur.name = name.slice(0, 140);
      if (src.price && !isZeroAmount(src.price) && (!cur.price || isZeroAmount(cur.price) || preferIncomingPrices)) {
        cur.price = src.price;
      }
      if ((parseInt(src.qty || 1, 10) || 1) > cur.qty) cur.qty = parseInt(src.qty || 1, 10) || 1;
    }
  }
  return orderedKeys.map((k) => byKey.get(k));
}

function titleFromItems(items) {
  if (!items || items.length === 0) return null;
  const first = String(items[0].name || "").trim();
  if (!first) return null;
  return items.length === 1 ? first.slice(0, 140) : `${first.slice(0, 120)} (+${items.length - 1} more)`;
}

function preferTrackingUrl(currentUrl, candidateUrl, currentTrk) {
  if (!candidateUrl) return currentUrl;
  if (!currentUrl) return candidateUrl;
  const deepTokens = [
    "dpd.co.uk/d/",
    "ryml.me/?",
    "del.dhl.com/",
    "evri.com/track/parcel/",
    "royalmail.com/track-your-item#/tracking-results/",
    "track.dhlecommerce.co.uk/?con=",
    "track.amazon.",
  ];
  const curLow = currentUrl.toLowerCase();
  const candLow = candidateUrl.toLowerCase();
  const curDeep = deepTokens.some((t) => curLow.includes(t));
  const candDeep = deepTokens.some((t) => candLow.includes(t));
  if (isEvriBusinessRef(currentTrk) || curLow.includes("business.evri.com")) return candidateUrl;
  if (candDeep && !curDeep) return candidateUrl;
  if (candLow.includes("track") && !curLow.includes("track") && !curDeep) return candidateUrl;
  return currentUrl;
}

async function sha256Hex24(input) {
  const bytes = new TextEncoder().encode(input);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (let i = 0; i < 12; i += 1) {
    hex += hash[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function parseImapAccountsSecret(env) {
  const raw = env && typeof env.IMAP_ACCOUNTS_JSON === "string" ? env.IMAP_ACCOUNTS_JSON.trim() : "";
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const email = String(item.email || "").trim();
      const host = String(item.host || "").trim();
      const password = String(item.password || "").replace(/\s+/g, "");
      if (!email || !host || !password) continue;
      out.push({
        email,
        host,
        port: Number(item.port || 993),
        mode: String(item.mode || (host.includes("icloud") || host.includes("mail.me.com") ? "icloud" : "gmail")).toLowerCase(),
        password,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function hydrateRowGroup(row) {
  let parsedItems = [];
  if (row.items_json) {
    try {
      const cand = JSON.parse(row.items_json);
      if (Array.isArray(cand)) parsedItems = cand;
    } catch {
      parsedItems = [];
    }
  }
  const lastMs = Date.parse(row.last_update_date || row.order_date || "");
  return {
    id: row.id,
    account: row.account,
    retailer: row.retailer,
    order_number: row.order_number || null,
    title: row.title,
    status: row.status,
    manual_status: row.manual_status || null,
    archived: Number(row.archived || 0),
    note: row.note || null,
    carrier: row.carrier || null,
    tracking_number: row.tracking_number || null,
    tracking_url: row.tracking_url || null,
    order_date: row.order_date,
    last_update_date: row.last_update_date,
    estimated_delivery: row.estimated_delivery || null,
    delivered_date: row.delivered_date || null,
    total_amount: row.total_amount || null,
    image_url: row.image_url || null,
    _items: parsedItems,
    email_count: Number(row.email_count || 1),
    last_subject: row.last_subject || "",
    _lastDt: Number.isFinite(lastMs) ? new Date(lastMs) : new Date(),
    _dirty: false,
  };
}

function absorbGroup(primary, secondary) {
  if (primary === secondary) return;
  primary.email_count = Number(primary.email_count || 1) + Number(secondary.email_count || 1);
  if (isGenericRetailer(primary.retailer) && !isGenericRetailer(secondary.retailer)) {
    primary.retailer = secondary.retailer;
  }
  if (!primary.order_number && secondary.order_number) primary.order_number = secondary.order_number;
  if (!primary.manual_status && secondary.manual_status) primary.manual_status = secondary.manual_status;
  if (!primary.note && secondary.note) primary.note = secondary.note;
  if (secondary.archived) primary.archived = 1;

  primary._items = mergeItems(primary._items, secondary._items);
  if (!primary.image_url && secondary.image_url) primary.image_url = secondary.image_url;
  if (primary._items.length > 0) primary.title = titleFromItems(primary._items) || primary.title;
  else primary.title = betterTitle(primary.title, secondary.title);

  if ((STATUS_RANK[secondary.status] || 0) > (STATUS_RANK[primary.status] || 0)) {
    primary.status = secondary.status;
  }
  if (primary.status === "delivered") {
    if (secondary.delivered_date && (!primary.delivered_date || secondary.delivered_date > primary.delivered_date)) {
      primary.delivered_date = secondary.delivered_date;
    }
    primary.estimated_delivery = null;
  } else if (!primary.estimated_delivery && secondary.estimated_delivery) {
    primary.estimated_delivery = secondary.estimated_delivery;
  }

  const secTrk = secondary.tracking_number;
  const upgradeRelay =
    !primary.carrier &&
    secondary.carrier === "Relay" &&
    Boolean(secTrk) &&
    isCrossBorderTracking(primary.tracking_number);
  if ((!primary.carrier && secondary.carrier) || upgradeRelay) primary.carrier = secondary.carrier;
  if (
    secTrk &&
    (!primary.tracking_number ||
      (isEvriBusinessRef(primary.tracking_number) && !isEvriBusinessRef(secTrk)) ||
      upgradeRelay)
  ) {
    primary.tracking_number = secTrk;
  }
  if (secondary.tracking_url) {
    primary.tracking_url = upgradeRelay
      ? secondary.tracking_url
      : preferTrackingUrl(primary.tracking_url, secondary.tracking_url, primary.tracking_number);
  }
  if ((!primary.total_amount || isZeroAmount(primary.total_amount)) && secondary.total_amount && !isZeroAmount(secondary.total_amount)) {
    primary.total_amount = secondary.total_amount;
  }
  if (secondary.order_date < primary.order_date) primary.order_date = secondary.order_date;
  if (secondary._lastDt >= primary._lastDt) {
    primary._lastDt = secondary._lastDt;
    primary.last_update_date = secondary.last_update_date;
    primary.last_subject = secondary.last_subject;
  }
  primary._dirty = true;
}

async function mergeEventsIntoGroups(existingRows, events) {
  const groups = existingRows.map(hydrateRowGroup);
  const deletedIds = [];

  const sortedEvents = [...events].sort((a, b) => a.event_dt.getTime() - b.event_dt.getTime());
  for (const ev of sortedEvents) {
    const normRet = normRetailer(ev.retailer);
    const normOrd = normToken(ev.order_number);
    const normTrk = normToken(ev.tracking_number);
    const matches = [];
    const addMatch = (g) => {
      if (g && !matches.includes(g)) matches.push(g);
    };

    if (normTrk.length >= 8) {
      for (const g of groups) {
        if (normToken(g.tracking_number) === normTrk) addMatch(g);
      }
    }
    if (normOrd) {
      for (const g of groups) {
        if (normToken(g.order_number) === normOrd) addMatch(g);
      }
    }
    if (matches.length === 0 && normRet && !isGenericRetailer(ev.retailer)) {
      const isMarketplace = SEPARATE_ITEM_MARKETPLACES.has(normRet);
      const evMarketTitle = isMarketplace ? normMarketplaceItemTitle(ev.title) : "";
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        const g = groups[i];
        if (normRetailer(g.retailer) !== normRet) continue;
        if (Math.abs(ev.event_dt.getTime() - g._lastDt.getTime()) > 10 * 86400000) continue;
        const gTrk = normToken(g.tracking_number);
        if (normTrk && gTrk && normTrk !== gTrk) continue;
        const gOrd = normToken(g.order_number);
        if (isMarketplace && (!normOrd || !gOrd)) {
          const gMarketTitle = normMarketplaceItemTitle(g.title);
          if (!evMarketTitle || !gMarketTitle || evMarketTitle !== gMarketTitle) continue;
        }
        if (!normOrd || !gOrd || sameOrderSuffix(normOrd, gOrd)) {
          addMatch(g);
          break;
        }
      }
    }
    if (matches.length === 0 && ev.carrier === "Evri") {
      const evBiz = isEvriBusinessRef(ev.tracking_number);
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        const g = groups[i];
        if (g.carrier !== "Evri") continue;
        if (Math.abs(ev.event_dt.getTime() - g._lastDt.getTime()) > 1800000) continue;
        const gBiz = isEvriBusinessRef(g.tracking_number);
        if ((evBiz && !isGenericRetailer(g.retailer)) || (!evBiz && !isGenericRetailer(ev.retailer) && g.retailer === "Evri" && gBiz)) {
          addMatch(g);
          break;
        }
      }
    }
    if (matches.length === 0 && String(ev.retailer || "").trim().toLowerCase() === "fulfiller" && ev.status === "shipped") {
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        const g = groups[i];
        if (isGenericRetailer(g.retailer) || g.status !== "shipped" || g.tracking_number) continue;
        if (Math.abs(ev.event_dt.getTime() - g._lastDt.getTime()) <= 1200000) {
          addMatch(g);
          break;
        }
      }
    }
    if (matches.length === 0 && !isGenericRetailer(ev.retailer) && ev.status === "shipped" && !ev.tracking_number) {
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        const g = groups[i];
        if (String(g.retailer || "").trim().toLowerCase() !== "fulfiller") continue;
        if (Math.abs(ev.event_dt.getTime() - g._lastDt.getTime()) <= 1200000) {
          addMatch(g);
          break;
        }
      }
    }
    if (matches.length === 0 && ev.carrier === "Relay" && !normTrk) {
      const evDate = ev.event_dt.toISOString().slice(0, 10);
      const cands = groups.filter(
        (g) =>
          g.carrier === "Relay" &&
          Math.abs(ev.event_dt.getTime() - g._lastDt.getTime()) <= 36 * 3600000 &&
          (g.status !== "delivered" || g.delivered_date === evDate),
      );
      if (cands.length === 1) addMatch(cands[0]);
    }

    let target = null;
    if (matches.length > 0) {
      matches.sort((a, b) => {
        const gA = isGenericRetailer(a.retailer) ? 1 : 0;
        const gB = isGenericRetailer(b.retailer) ? 1 : 0;
        if (gA !== gB) return gA - gB;
        const oA = a.order_number ? 0 : 1;
        const oB = b.order_number ? 0 : 1;
        if (oA !== oB) return oA - oB;
        return a.order_date < b.order_date ? -1 : a.order_date > b.order_date ? 1 : 0;
      });
      target = matches[0];
      for (let m = 1; m < matches.length; m += 1) {
        const sec = matches[m];
        absorbGroup(target, sec);
        const idx = groups.indexOf(sec);
        if (idx !== -1) groups.splice(idx, 1);
        deletedIds.push(sec.id);
      }
    }

    const evDate = ev.event_dt.toISOString().slice(0, 10);
    const evIso = ev.event_dt.toISOString().replace(/\.\d{3}Z$/, "Z");
    if (!target) {
      let canonical;
      if (normOrd) {
        canonical = `ord:${normRet}:${normOrd}`;
      } else if (normTrk.length >= 8) {
        canonical = `trk:${normTrk}`;
      } else if (SEPARATE_ITEM_MARKETPLACES.has(normRet)) {
        const itemKey = normMarketplaceItemTitle(ev.title);
        canonical = itemKey.length >= 4 ? `item:${normRet}:${itemKey}` : `msg:${ev.message_id}`;
      } else {
        canonical = `msg:${ev.thread_id || ev.message_id}`;
      }
      const orderId = await sha256Hex24(`${ev.account}|${canonical}`);
      const existingSameId = groups.find((g) => g.id === orderId);
      if (existingSameId) {
        target = existingSameId;
      } else {
        const mergedItems = mergeItems([], ev.items);
        const primaryImg = ev.image_url || mergedItems.find((it) => it.image_url)?.image_url || null;
        target = {
          id: orderId,
          account: ev.account,
          retailer: ev.retailer,
          order_number: ev.order_number,
          title: titleFromItems(mergedItems) || ev.title,
          status: ev.status,
          manual_status: null,
          archived: 0,
          note: null,
          carrier: ev.carrier,
          tracking_number: ev.tracking_number,
          tracking_url: ev.tracking_url,
          order_date: evDate,
          last_update_date: evIso,
          estimated_delivery: ev.estimated_delivery,
          delivered_date: ev.status === "delivered" ? evDate : null,
          total_amount: ev.total_amount,
          image_url: primaryImg,
          _items: mergedItems,
          email_count: 1,
          last_subject: ev.last_subject,
          _lastDt: ev.event_dt,
          _dirty: true,
        };
        groups.push(target);
        continue;
      }
    }

    target.email_count += 1;
    if (isGenericRetailer(target.retailer) && !isGenericRetailer(ev.retailer)) {
      target.retailer = ev.retailer;
    }
    if (!target.order_number && ev.order_number) target.order_number = ev.order_number;
    target._items = mergeItems(target._items, ev.items, ev.status === "ordered");
    if (!target.image_url) {
      target.image_url = ev.image_url || target._items.find((it) => it.image_url)?.image_url || null;
    }
    target.title = target._items.length > 0 ? titleFromItems(target._items) || target.title : betterTitle(target.title, ev.title);

    if ((STATUS_RANK[ev.status] || 0) >= (STATUS_RANK[target.status] || 0)) {
      target.status = ev.status;
    }
    if (ev.status === "delivered") {
      target.delivered_date = evDate;
      target.estimated_delivery = null;
    }
    if (ev.carrier && !target.carrier) target.carrier = ev.carrier;
    if (ev.tracking_number && (!target.tracking_number || (isEvriBusinessRef(target.tracking_number) && !isEvriBusinessRef(ev.tracking_number)))) {
      target.tracking_number = ev.tracking_number;
    }
    if (ev.tracking_url) {
      target.tracking_url = preferTrackingUrl(target.tracking_url, ev.tracking_url, target.tracking_number);
    }
    if (ev.estimated_delivery && target.status !== "delivered") {
      target.estimated_delivery = ev.estimated_delivery;
    }
    if (
      ev.total_amount &&
      !isZeroAmount(ev.total_amount) &&
      (!target.total_amount || isZeroAmount(target.total_amount) || ev.status === "ordered")
    ) {
      target.total_amount = ev.total_amount;
    }
    if (evDate < target.order_date) target.order_date = evDate;
    if (ev.event_dt >= target._lastDt) {
      target._lastDt = ev.event_dt;
      target.last_update_date = evIso;
      target.last_subject = ev.last_subject;
    }
    target._dirty = true;
  }

  for (const rg of [...groups]) {
    if (!groups.includes(rg) || !rg._dirty) continue;
    if (rg.retailer !== "Relay" || rg.carrier !== "Relay" || rg.order_number || rg._items.length > 0) continue;
    const rgStartMs = Date.parse(rg.order_date);
    const cands = groups.filter((cg) => {
      if (cg === rg || isGenericRetailer(cg.retailer) || cg.carrier) return false;
      if (!isCrossBorderTracking(cg.tracking_number)) return false;
      if (rg.status === "delivered" && cg.status === "delivered" && rg.delivered_date && cg.delivered_date) {
        return Math.abs(Date.parse(rg.delivered_date) - Date.parse(cg.delivered_date)) <= 2 * 86400000;
      }
      const cgStartMs = Date.parse(cg.order_date);
      const cgLastMs = cg._lastDt.getTime();
      return rgStartMs >= cgStartMs - 86400000 && rgStartMs <= cgLastMs + 12 * 86400000;
    });
    if (cands.length === 1) {
      absorbGroup(cands[0], rg);
      groups.splice(groups.indexOf(rg), 1);
      deletedIds.push(rg.id);
    }
  }

  const dirtyGroups = groups.filter((g) => g._dirty).map((g) => {
    const itemsJson = g._items && g._items.length > 0 ? JSON.stringify(g._items) : null;
    const imageUrl = g.image_url || g._items?.find((it) => it.image_url)?.image_url || null;
    const trackingUrl = buildCanonicalTrackingUrl(g.carrier, g.tracking_number, g.tracking_url);
    return {
      ...g,
      items_json: itemsJson,
      image_url: imageUrl,
      tracking_url: trackingUrl,
    };
  });

  return { dirtyGroups, deletedIds };
}

export async function handleCloudSync(env, body, helpers) {
  const {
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
    pastDefaultDays,
    maxSyncsPerDay,
    maxSyncRunsHistory,
    maxQuotaHistoryDays,
  } = helpers;

  const imapAccounts = parseImapAccountsSecret(env);
  if (imapAccounts.length === 0) {
    return jsonResponse(
      { ok: false, configured: false, error: "Cloud IMAP sync is not configured yet" },
      501,
    );
  }

  let acctCfg = null;
  if (typeof body?.account === "string" && body.account.trim()) {
    const targetEmail = body.account.trim().toLowerCase();
    acctCfg = imapAccounts.find((a) => a.email.toLowerCase() === targetEmail) || null;
  } else if (Number.isInteger(body?.index) && body.index >= 0 && body.index < imapAccounts.length) {
    acctCfg = imapAccounts[body.index];
  } else {
    acctCfg = imapAccounts[0];
  }
  if (!acctCfg) {
    return jsonResponse({ ok: false, error: "Requested inbox is not configured for cloud sync" }, 404);
  }

  const nowMs = Date.now();
  const isContinuation = body?.continuation === true;
  const finalize = body?.finalize === true;

  if (env.DISABLE_QUOTA !== "true") {
    const quotaGate = await checkDailyQuota(env.DB, {
      kind: isContinuation ? "read" : "sync",
      estimatedWrites: 60,
      estimatedReads: 600,
    });
    if (!quotaGate.ok) {
      return jsonResponse(
        {
          error: quotaGate.error,
          retry_after_seconds: quotaGate.retryAfter,
          quota: quotaGate.quota,
          limits: getQuotaLimitsSnapshot(),
        },
        429,
        { "Retry-After": String(quotaGate.retryAfter) },
      );
    }
  }

  if (env.DISABLE_COOLDOWN !== "true" && !isContinuation) {
    const acctKey = acctCfg.email.toLowerCase();
    const lastHit = _accountLastSyncMs.get(acctKey) || 0;
    const elapsedSec = (nowMs - lastHit) / 1000;
    if (lastHit > 0 && elapsedSec >= 0 && elapsedSec < CLOUD_SYNC_COOLDOWN_SECONDS) {
      const retryAfter = Math.max(1, Math.ceil(CLOUD_SYNC_COOLDOWN_SECONDS - elapsedSec));
      return jsonResponse(
        { error: "Cooldown active — try again shortly", retry_after_seconds: retryAfter },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }

    const utcDayStart = new Date(nowMs).toISOString().slice(0, 10) + "T00:00:00";
    const cntRes = await env.DB.prepare(
      "SELECT COUNT(*) AS today_count FROM sync_runs WHERE synced_at >= ?",
    )
      .bind(utcDayStart)
      .first();
    if (Number(cntRes?.today_count ?? 0) >= maxSyncsPerDay) {
      const retryAfter = secondsUntilUtcMidnight(nowMs);
      return jsonResponse(
        { error: "Daily free-tier safety sync limit reached", retry_after_seconds: retryAfter },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }
    _accountLastSyncMs.set(acctKey, nowMs);
  }

  let rowsRead = 0;
  let rowsWritten = 0;

  const seenRes = await env.DB.prepare("SELECT message_id FROM seen_emails WHERE account = ?")
    .bind(acctCfg.email)
    .all();
  rowsRead += extractD1Meta(seenRes).rowsRead;
  const seenIdsSet = new Set((seenRes?.results || []).map((r) => r.message_id));

  const imapResult = await fetchNewEmailsForAccount({
    email: acctCfg.email,
    host: acctCfg.host,
    port: acctCfg.port,
    mode: acctCfg.mode,
    password: acctCfg.password,
    lookbackDays: LOOKBACK_DAYS,
    seenIdsSet,
    maxNew: MAX_NEW_PER_CALL,
  });

  const ownEmails = new Set(imapAccounts.map((a) => a.email.toLowerCase()));
  const parsedEvents = [];
  const newlySeenIds = [...(imapResult.skippedIds || [])];
  for (const msg of imapResult.messages) {
    const seenKey = msg.cacheKey || msg.messageId;
    if (seenKey) newlySeenIds.push(seenKey);
    const ev = parseOrderEmail({
      account: acctCfg.email,
      messageId: msg.messageId,
      threadId: msg.threadId,
      fromHeader: msg.from,
      subject: msg.subject,
      dateHeader: msg.date,
      internalMs: msg.internalMs,
      plainBody: msg.plainBody,
      htmlBody: msg.htmlBody,
      ownEmails,
    });
    if (ev) parsedEvents.push(ev);
  }

  const nowIso = new Date(nowMs).toISOString();
  const seenStmts = [];
  const dedupSeen = Array.from(new Set(newlySeenIds)).filter(Boolean);
  for (const mid of dedupSeen) {
    seenStmts.push(
      env.DB.prepare("INSERT OR IGNORE INTO seen_emails (account, message_id, seen_at) VALUES (?, ?, ?)").bind(
        acctCfg.email,
        String(mid).slice(0, 128),
        nowIso,
      ),
    );
  }
  for (let i = 0; i < seenStmts.length; i += 50) {
    const bRes = await env.DB.batch(seenStmts.slice(i, i + 50));
    const m = extractD1Meta(bRes);
    rowsRead += m.rowsRead;
    rowsWritten += m.rowsWritten;
  }

  let upsertedCount = 0;
  if (parsedEvents.length > 0) {
    const recentCutoff = new Date(nowMs - 120 * 86400000).toISOString().slice(0, 10);
    const ordRes = await env.DB.prepare(
      "SELECT * FROM orders WHERE account = ? AND order_date >= ? ORDER BY last_update_date DESC",
    )
      .bind(acctCfg.email, recentCutoff)
      .all();
    rowsRead += extractD1Meta(ordRes).rowsRead;

    const { dirtyGroups, deletedIds } = await mergeEventsIntoGroups(ordRes?.results || [], parsedEvents);
    const upsertSql = `
      INSERT INTO orders (
        id, account, retailer, order_number, title, status,
        manual_status, archived, note,
        carrier, tracking_number, tracking_url,
        order_date, last_update_date, estimated_delivery, delivered_date,
        total_amount, image_url, items_json, email_count, last_subject, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    `;

    const orderStmts = [];
    for (const item of dirtyGroups) {
      orderStmts.push(
        env.DB.prepare(upsertSql).bind(
          cleanText(item.id, 80),
          cleanText(item.account, 120),
          cleanText(item.retailer, 80),
          cleanText(item.order_number, 64),
          cleanText(item.title, 180),
          cleanText(item.status, 32),
          item.manual_status ? cleanText(item.manual_status, 32) : null,
          Number(item.archived || 0),
          item.note ? cleanText(item.note, 200) : null,
          cleanText(item.carrier, 48),
          cleanText(item.tracking_number, 64),
          sanitizeHttpUrl(item.tracking_url),
          cleanText(item.order_date, 20),
          cleanText(item.last_update_date, 40),
          item.status === "delivered" ? null : cleanText(item.estimated_delivery, 40),
          cleanText(item.delivered_date, 20),
          cleanText(item.total_amount, 24),
          sanitizeImageUrl(item.image_url),
          sanitizeItemsJson(item.items_json),
          Math.max(1, Number(item.email_count || 1)),
          cleanText(item.last_subject, 180),
          nowIso,
        ),
      );
    }
    for (const delId of deletedIds) {
      orderStmts.push(env.DB.prepare("DELETE FROM orders WHERE id = ?").bind(delId));
    }
    for (let i = 0; i < orderStmts.length; i += 50) {
      const bRes = await env.DB.batch(orderStmts.slice(i, i + 50));
      const m = extractD1Meta(bRes);
      rowsRead += m.rowsRead;
      rowsWritten += m.rowsWritten;
    }
    upsertedCount = dirtyGroups.length;
  }

  const cutoff2m = new Date(nowMs - pastDefaultDays * 86400000).toISOString().slice(0, 10);
  const meta = await getCountsAndSync(env.DB, cutoff2m);
  rowsRead += meta.d1Meta.rowsRead;

  if (finalize) {
    const pruneSeenBefore = new Date(nowMs - SEEN_RETENTION_DAYS * 86400000).toISOString();
    const pruneQuotaBefore = utcDayKey(nowMs - maxQuotaHistoryDays * 86400000);
    const tailBatch = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO sync_runs (synced_at, accounts_json, upserted_count, open_count, past_2m_count) VALUES (?, ?, ?, ?, ?)",
      ).bind(
        nowIso,
        JSON.stringify(imapAccounts.map((a) => a.email)),
        upsertedCount,
        meta.counts.open,
        meta.counts.past_2m,
      ),
      env.DB.prepare("DELETE FROM sync_runs WHERE id NOT IN (SELECT id FROM sync_runs ORDER BY id DESC LIMIT ?)").bind(
        maxSyncRunsHistory,
      ),
      env.DB.prepare("DELETE FROM daily_quota WHERE utc_day < ?").bind(pruneQuotaBefore),
      env.DB.prepare("DELETE FROM seen_emails WHERE seen_at < ?").bind(pruneSeenBefore),
    ]);
    const tailMeta = extractD1Meta(tailBatch);
    rowsRead += tailMeta.rowsRead;
    rowsWritten += tailMeta.rowsWritten;
  }

  await recordDailyQuota(env.DB, {
    apiRequests: 1,
    syncRuns: finalize ? 1 : 0,
    rowsRead,
    rowsWritten,
  });
  const updatedQuota = await getTodayQuota(env.DB, utcDayKey(nowMs));

  return jsonResponse({
    ok: true,
    account: acctCfg.email,
    mode: acctCfg.mode,
    fetched: imapResult.messages.length,
    skipped: (imapResult.skippedIds || []).length,
    parsed: parsedEvents.length,
    upserted: upsertedCount,
    remaining: imapResult.remaining,
    scanned: imapResult.scannedCount,
    counts: meta.counts,
    quota: { usage: updatedQuota, limits: getQuotaLimitsSnapshot() },
    wallMs: Date.now() - nowMs,
  });
}
