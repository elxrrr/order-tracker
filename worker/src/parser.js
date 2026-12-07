/* Zero-dependency JS port of Order Tracker's deterministic email parser & privacy sanitizer. */

export const CARRIER_DOMAINS = {
  "royalmail.com": "Royal Mail",
  "ryml.me": "Royal Mail",
  "parcelforce.com": "Parcelforce",
  "evri.com": "Evri",
  "myhermes.co.uk": "Evri",
  "dpd.co.uk": "DPD",
  "dpdgroup.co.uk": "DPD",
  "dpdlocal.co.uk": "DPD",
  "yodel.co.uk": "Yodel",
  "inpost.co.uk": "InPost",
  "shipping.amazon.co.uk": "Amazon Shipping",
  "shipping.amazon.com": "Amazon Shipping",
  "ups.com": "UPS",
  "fedex.com": "FedEx",
  "usps.com": "USPS",
  "dhl.com": "DHL",
  "dhl.co.uk": "DHL",
  "dhl.de": "DHL",
  "dhlecommerce.co.uk": "DHL",
  "relaytech.co": "Relay",
  "dxdelivery.com": "DX Express",
  "postnl.nl": "PostNL",
  "postnl.post": "PostNL",
  "internationalparceltracking.com": "PostNL",
};

const FOOD_DELIVERY_DOMAINS = new Set([
  "uber.com",
  "ubereats.com",
  "deliveroo.co.uk",
  "deliveroo.com",
  "just-eat.co.uk",
  "justeat.com",
  "doordash.com",
  "grubhub.com",
  "dominos.co.uk",
  "dominos.com",
  "papajohns.co.uk",
  "pizzahut.co.uk",
]);

const PAYMENT_WRAPPER_DOMAINS = new Set([
  "klarna.co.uk",
  "klarna.com",
  "paypal.com",
  "paypal.co.uk",
  "clearpay.co.uk",
  "afterpay.com",
]);

const KNOWN_RETAILER_DOMAINS = {
  "amazon.co.uk": "Amazon",
  "amazon.com": "Amazon",
  "boots.com": "Boots",
  "care.boots.com": "Boots",
  "boots.co.uk": "Boots",
  "nike.com": "Nike",
  "aabcollection.com": "Aab",
  "parfumdreams.com": "parfumdreams",
  "parcel.parfumdreams.com": "parfumdreams",
  "herahrt.com": "Hera HRT",
  "vescartes.com": "VESCARTES",
  "oxfordonlinepharmacy.co.uk": "Oxford Online Pharmacy",
  "bsimerch.com": "BSI Merch",
  "urbanoutfitters.com": "Urban Outfitters",
  "feelgoodcontacts.com": "Feel Good Contacts",
  "asos.com": "ASOS",
  "zara.com": "Zara",
  "etsy.com": "Etsy",
  "ebay.co.uk": "eBay",
  "ebay.com": "eBay",
  "vinted.co.uk": "Vinted",
  "vinted.com": "Vinted",
  "fortnumandmason.com": "Fortnum & Mason",
  "depop.com": "Depop",
  "apple.com": "Apple",
  "zalando.co.uk": "Zalando",
  "currys.co.uk": "Currys",
  "waterstones.com": "Waterstones",
  "hotelchocolat.com": "Hotel Chocolat",
  "gymshark.com": "Gymshark",
  "muji.eu": "MUJI",
  "emp.co.uk": "EMP",
  "otrium.com": "Otrium",
  "theperfumeshop.com": "The Perfume Shop",
  "thefragranceshop.co.uk": "The Fragrance Shop",
};

const RETAILER_ALIASES = {
  dancewearcentral: "Dancewear Central",
  "muji uk - ryohin keikaku europe ltd": "MUJI",
  "marks and spencer service": "Marks & Spencer",
  "urban outfitters europe": "Urban Outfitters",
  parfumdreams: "Parfumdreams",
  "arvato parfumdreams": "Parfumdreams",
  "get the label": "Get the Label",
  lookfantastic: "LOOKFANTASTIC",
  "fortnum & mason (do not reply)": "Fortnum & Mason",
  "fortnum's": "Fortnum & Mason",
  "fortnum’s": "Fortnum & Mason",
  "john lewis & partners": "John Lewis",
  theoutnet: "THE OUTNET",
  "stanley 1913 uk": "Stanley 1913",
  "pmi ww brands uk limited": "Stanley 1913",
  "pmi ww brands uk": "Stanley 1913",
  "cotton on uk (pty) limited": "Cotton On",
  "cotton on uk": "Cotton On",
};

const TRACKING_URL_HINTS = [
  "royalmail.com/track",
  "ryml.me/",
  "evri.com/track",
  "evri.com/track/parcel",
  "track.dpd",
  "dpd.co.uk/apps/tracking",
  "dpd.co.uk/service",
  "dpd.co.uk/d/",
  "track.amazon.",
  "ups.com/track",
  "fedex.com/fedextrack",
  "tools.usps.com",
  "dhl.com/",
  "dhl.co.uk/",
  "dhlecommerce.co.uk",
  "yodel.co.uk/tracking",
  "inpost.co.uk",
  "manage.inpost.co.uk",
  "parcelforce.com/track",
  "postnl.nl/tracktrace",
  "internationalparceltracking.com",
  "aftership.com",
  "parcelapp.net",
  "17track.net",
  "narvar.com",
  "parcellab.com",
  "metapack.com",
];

const BAD_URL_SUBSTRINGS = [
  "unsubscribe",
  "privacy",
  "help",
  "support",
  "contact",
  "facebook.com",
  "instagram.com",
  "twitter.com",
  "x.com/",
  "linkedin.com",
  "tiktok.com",
  "youtube.com",
  "pinterest.",
  "mailto:",
  "tel:",
  "logo",
  "pixel",
  "open?",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  "account-deletion",
  "terms",
  "policy",
];

const SURVEY_SUBJECT_RE =
  /\bhow did we do\b|\bhow was your order\b|\bhow was it\?\b|\bhow did it go\b|\breview your (?:order|purchase)\b|\brate your (?:order|delivery|experience)\b/i;

const NOISE_SUBJECT_PATTERNS = [
  /\bdelivery status notification\b/i,
  /\bmessage blocked\b|\bmail delivery\b|\bundeliverable\b/i,
  /\baccount (?:closure|deletion)\b|\bclosing my account\b|\bdelete my account\b/i,
  /\bdelivery test\b|\btest email\b/i,
  /\bblack friday\b|\bcyber monday\b|\bextra\s*\d+%\s*off\b|\bminimum order value\b/i,
  /\blast chance\b|\bplace your christmas order\b|\border now\b|\bshop now\b/i,
  /\bcoupon for your order\b|\bsecret you might['’]?ve missed\b|\bhere['’]?s how to assemble\b|\bwi-?fi onboard\b/i,
  /\byour (?:two-factor|2fa|verification|security) code\b/i,
  /\bpassword reset\b|\bsign in to your account\b/i,
  /\bsupport request\b|\bticket\b|\bquery from our doctors\b|\bchat response\b/i,
  /^re:\s/i,
  /^fwd:\s/i,
  /\buber eats\b|\bdeliveroo\b|\bjust eat\b|\bdoordash\b|\bdomino'?s\b/i,
  /\bnew message from\b|\bfavou?rited your\b|\bmade an offer\b|\boffer accepted\b|\byou sold\b|\bitem sold\b|\bsale completed\b|\bwithdrawal\b|\bpayout\b|\bnew follower\b|\bnew review\b|\bfeedback\b/i,
];

const NOISE_BODY_PATTERNS = [
  /received an order or booking email for/i,
  /delivered by zendesk/i,
  /delivered by www\.helpdesk\.com/i,
  /request the deletion of your account|account deletion request|right to erasure/i,
  /£\d+\s*off from a minimum order value/i,
];

const IMG_REJECT_TOKENS = [
  "pixel", "/open/", "open?", "beacon", "awstrack", "tracking-image", "parcellab", "versand-status",
  "zip=", "postcode", "email=", "trackingno=", "unsubscribe",
  "logo", "icon", "badge", "spacer", "banner", "header", "footer", "social",
  "facebook", "instagram", "twitter", "tiktok", "youtube", "pinterest", "linkedin", "spotify",
  "trustpilot", "paypal", "visa", "mastercard", "amex", "klarna", "cetelem", "payment-method",
  "shop_logo", "themes_support/notifications", "app-store", "google-play", "add-to-wallet", "btn-",
  "progress", "step_0", "new-arrivals", "tile-", "personalpicks", "crm/email/images/",
  "care-quality", "nhs-logo", "legit-script", "reg-pharmacy", "gmc.png", "1x1", ".gif",
];

const ALT_REJECT_TOKENS = [
  "logo", "icon", "badge", "banner", "header", "footer", "instagram", "facebook", "twitter",
  "tiktok", "youtube", "pinterest", "linkedin", "spotify", "trustpilot", "visa", "mastercard",
  "paypal", "cetelem", "creation", "processing", "delivered", "thank you", "add the pass",
  "personalized", "recommended", "new arrivals", "follow us",
  "refer a friend", "voucher", "offer", "shipping bag", "email header",
];

const ITEM_UPSELL_STOPS = [
  "personalized picks", "you may also like", "recommended for you",
  "customers also bought", "follow us", "no longer want to receive", "unsubscribe",
  "refer a friend", "share £", "get the offer", "privacy | terms",
];

const ITEM_SUMMARY_STOPS = [
  "subtotal", "payment method", "shipping address", "billing address",
  "order summary", "application details",
];

const SKIP_ITEM_LINE_PREFIXES = [
  "pickup contact", "to:", "from:", "message:", "delivery address", "my offers:",
  "save up to", "style no", "article number", "coupon applied", "estimated arrival",
  "pickup date", "check-in window", "monthly payments", "payment plan", "12 months",
  "prices do not", "your gift card details", "view order", "view your order",
  "track order", "visit our store", "shipping method", "order confirmation", "order number:",
  "give friends money off", "no image", "share £", "get the offer", "privacy |",
  "rapanui shipped via", "change address",
];

const PRICE_RE = /(?:([£$€])\s?(\d+(?:,\d{3})*(?:\.\d{2})?)|(\d+(?:,\d{3})*(?:\.\d{2}))\s?(£|\$|€|GBP|EUR|USD))/i;
const QTY_RE = /(?:[×x]\s*(\d+)\b|\bqty\s*[:#]?\s*(\d+)(?:\.\d+)?\b|\bquantity\s*[:#]?\s*(\d+)(?:\.\d+)?\b|\bamount\s*[:#]?\s*(\d+)\b|\bstück\s*[:#]?\s*(\d+)\b|\b(\d+)\s*stk\b)/i;

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  pound: "£",
  euro: "€",
  ndash: "–",
  mdash: "—",
  times: "×",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export function decodeHtmlEntities(str) {
  return String(str || "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, ent) => {
    if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const cp = parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : full;
    }
    if (ent.startsWith("#")) {
      const cp = parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : full;
    }
    return NAMED_ENTITIES[ent.toLowerCase()] ?? full;
  });
}

export function sanitizePrivacy(text) {
  if (!text) return "";
  let out = String(text);
  out = out.replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, "");
  out = out.replace(/(?:ending in|card\s*\*+)\s*\d{4}/gi, "");
  out = out.replace(/\+?\d[\d\s\-()]{9,}\d/g, "");
  return out.replace(/\s+/g, " ").trim();
}

export function htmlToTextAndLinks(rawHtml) {
  if (!rawHtml) return { text: "", links: [] };
  let cleaned = String(rawHtml)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|head|noscript|title)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .slice(0, 262144);

  const links = [];
  const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(cleaned)) !== null && links.length < 150) {
    const href = decodeHtmlEntities((m[1] ?? m[2] ?? m[3] ?? "").trim());
    const anchorText = decodeHtmlEntities(m[4].replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (href) links.push([anchorText, href]);
  }

  const withBreaks = cleaned.replace(
    /<\/?(?:p|div|br|tr|td|th|li|h[1-4]|section|article|header|footer|table)\b[^>]*>/gi,
    "\n",
  );
  const plain = decodeHtmlEntities(withBreaks.replace(/<[^>]+>/g, " "));
  const lines = plain
    .split(/\r?\n/)
    .map((ln) => ln.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return { text: lines.join("\n"), links };
}

export function extractPlainLinks(text) {
  const links = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const re = /https?:\/\/[^\s<>()\[\]"']+/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const url = m[0].replace(/[.,;:]+$/, "");
      const label = line.slice(0, m.index).replace(/^[\s\-:(<]+|[\s\-:(<]+$/g, "");
      links.push([label.slice(-60), url]);
    }
  }
  return links;
}

function unwrapRedirectUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.includes("awstrack.me") && parsed.pathname.includes("/L0/")) {
      const tail = parsed.pathname.split("/L0/")[1] || "";
      const cand = decodeURIComponent(tail.split("/1/")[0] || "");
      if (cand.startsWith("http://") || cand.startsWith("https://")) return cand;
    }
    for (const key of ["url", "u", "target", "redirect", "dest"]) {
      const v = parsed.searchParams.get(key);
      if (v && (v.startsWith("http://") || v.startsWith("https://"))) return v;
    }
  } catch {
    /* Return raw URL on parse failure */
  }
  return rawUrl;
}

function domainFromEmail(fromHeader) {
  const s = String(fromHeader || "").trim();
  const angle = s.match(/^(.*?)<([^<>@\s]+@[^<>@\s]+)>/);
  let display = "";
  let addr = "";
  if (angle) {
    display = angle[1].trim().replace(/^["'\s]+|["'\s]+$/g, "");
    addr = angle[2].trim().toLowerCase();
  } else {
    const bare = s.match(/([A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})/);
    if (bare) addr = bare[1].toLowerCase();
  }
  const domain = addr.includes("@") ? addr.split("@")[1] : "";
  return { displayName: display, fromAddr: addr, fromDomain: domain };
}

function matchDomainMap(domain, mapping) {
  if (!domain) return null;
  const isSet = mapping instanceof Set;
  if (isSet ? mapping.has(domain) : Object.prototype.hasOwnProperty.call(mapping, domain)) {
    return isSet ? true : mapping[domain];
  }
  const parts = domain.split(".");
  for (let i = 1; i < parts.length - 1; i += 1) {
    const sub = parts.slice(i).join(".");
    if (isSet ? mapping.has(sub) : Object.prototype.hasOwnProperty.call(mapping, sub)) {
      return isSet ? true : mapping[sub];
    }
  }
  return null;
}

export function parseEmailDatetime(dateHeader, internalMs) {
  if (internalMs !== null && internalMs !== undefined && String(internalMs).trim() !== "") {
    const n = Number(internalMs);
    if (Number.isFinite(n) && n > 0) return new Date(n);
  }
  if (dateHeader) {
    const ms = Date.parse(String(dateHeader));
    if (Number.isFinite(ms)) return new Date(ms);
  }
  return new Date();
}

export function buildCanonicalTrackingUrl(carrier, trackingNumber, rawUrl) {
  const trk = trackingNumber ? String(trackingNumber).replace(/\s+/g, "").toUpperCase() : "";
  const raw = rawUrl && String(rawUrl).trim() ? String(rawUrl).trim() : null;

  if (raw) {
    const low = raw.toLowerCase();
    if (low.includes("dpd.co.uk/d/") || low.includes("ryml.me/?") || low.includes("del.dhl.com/")) {
      return raw;
    }
    if (carrier === "Relay") return raw;
    if (trk) {
      const trkLow = trk.toLowerCase();
      if (low.includes("evri.com/track/parcel/") && low.includes(trkLow)) return raw;
      if (low.includes("royalmail.com/track-your-item#/tracking-results/") && low.includes(trkLow)) return raw;
      if (low.includes("track.amazon.") && low.includes(trkLow)) return raw;
      if (low.includes("track.dhlecommerce.co.uk/") && low.includes(trkLow)) return raw;
      if (low.includes("inpost.co.uk/tracking") && low.includes(trkLow)) return raw;
      if ((low.includes("postnl.nl/tracktrace") || low.includes("internationalparceltracking.com")) && low.includes(trkLow)) {
        return raw;
      }
    }
  }

  if (carrier && trk && !/^\d{7,9}$/.test(trk)) {
    const enc = encodeURIComponent(trk);
    if (carrier === "Royal Mail") return `https://www.royalmail.com/track-your-item#/tracking-results/${enc}`;
    if (carrier === "Evri") return `https://www.evri.com/track/parcel/${enc}/details`;
    if (carrier === "Amazon Shipping") return `https://track.amazon.co.uk/tracking/${enc}`;
    if (carrier === "DPD") return `https://track.dpd.co.uk/parcels/${enc}`;
    if (carrier === "DHL") {
      if (/^\d{12,16}$/.test(trk)) return `https://track.dhlecommerce.co.uk/?con=${enc}`;
      return `https://www.dhl.com/gb-en/home/tracking.html?tracking-id=${enc}`;
    }
    if (carrier === "Yodel" || carrier === "InPost") return `https://inpost.co.uk/tracking?number=${enc}`;
    if (carrier === "Parcelforce") return `https://www.parcelforce.com/track-trace?trackNumber=${enc}`;
    if (carrier === "PostNL") return `https://www.internationalparceltracking.com/#/search?barcode=${enc}`;
    if (carrier === "UPS") return `https://www.ups.com/track?tracknum=${enc}`;
    if (carrier === "FedEx") return `https://www.fedex.com/fedextrack/?trknbr=${enc}`;
    if (carrier === "USPS") return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${enc}`;
  }
  return raw;
}

function detectStatus(subject, text, fromDomain = "") {
  const subj = String(subject || "").toLowerCase();
  const bodyHead = String(text || "").slice(0, 2500).toLowerCase();

  if (
    /\byour return\b|\breturn is on its way\b|\breturn\s+(?:received|processed|completed|approved|confirmed|label)\b|\brefund\s+(?:issued|processed|confirmed)\b/.test(
      subj,
    )
  ) {
    return { status: "returned", confidence: 5 };
  }
  if (/\b(?:order|item|shipment)\s+(?:has been\s+)?cancel+ed\b|\bcancel+ation confirmed\b/.test(subj)) {
    return { status: "cancelled", confidence: 5 };
  }
  if (
    /\b(?:out for delivery|due to be delivered today|will be delivered today|scheduled for delivery today|with your .*driver for delivery|ready to collect|ready for collection|ready for pickup|arriving today)\b/.test(
      subj,
    )
  ) {
    return { status: "out_for_delivery", confidence: 5 };
  }
  if (/\bkit\s+(?:has been\s+)?registered\b/.test(subj)) {
    return { status: "delivered", confidence: 5 };
  }
  if (
    /\bdelivered\b/.test(subj) &&
    !/\b(?:will|due|scheduled|to)\s+be\s+delivered\b|\bdelivered by relay\b|\bundelivered\b|\bnot delivered\b/.test(subj)
  ) {
    if (!/\bdelivered by\b/.test(subj) || /\b(?:has been|was|has)\s+delivered\b/.test(subj)) {
      return { status: "delivered", confidence: 5 };
    }
  }
  if (
    /\b(?:has shipped|is shipped|have shipped|has been shipped|dispatched|has been dispatched|on its way|on the way|we['’]?re expecting your .*parcel|we['’]?ve got your .*parcel|we have (?:received )?your parcel|shipment from order|shipping update|something new is on its way|is being sent to relay|will be delivered by relay)\b/.test(
      subj,
    )
  ) {
    return { status: "shipped", confidence: 5 };
  }
  if (
    /\b(?:order confirmed|order is confirmed|thanks for your .*order|thank you for your .*order|order confirmation|order has been received|we['’]?ve (?:just )?received your order|we['’]?re preparing your order|order .*is processing)\b/.test(
      subj,
    )
  ) {
    return { status: "ordered", confidence: 4 };
  }
  if (
    /\b(?:your receipt for|receipt for|payment confirmed|thank you for your purchase)\b/.test(
      subj,
    )
  ) {
    return { status: "ordered", confidence: 4 };
  }

  const head1500 = bodyHead.slice(0, 1500);
  if (/\b(?:order|item|shipment)\s+(?:has been\s+)?cancel+ed\b|\bcancel+ation confirmed\b/.test(bodyHead)) {
    return { status: "cancelled", confidence: 4 };
  }
  if (/\breturn\s+(?:received|processed|completed|approved|confirmed)\b|\brefund\s+(?:issued|processed|confirmed)\b/.test(bodyHead)) {
    return { status: "returned", confidence: 4 };
  }
  if (
    /\b(?:has been delivered|parcel was delivered|package was delivered|we delivered your parcel|was delivered today|left in your safe place|handed to resident|your .*order was delivered)\b/.test(
      head1500,
    )
  ) {
    return { status: "delivered", confidence: 5 };
  }
  if (
    /\b(?:is out for delivery|due to be delivered today|arriving today|ready for collection|ready to collect|ready for pickup)\b/.test(
      head1500,
    )
  ) {
    return { status: "out_for_delivery", confidence: 5 };
  }
  if (
    /\b(?:has shipped|have shipped|has been shipped|has been dispatched|is on its way|on the way to you|sent from our warehouse)\b/.test(
      head1500,
    )
  ) {
    return { status: "shipped", confidence: 4 };
  }
  if (
    /\b(?:thanks for your .*order|thank you for your .*order|order confirmed|order is confirmed|we['’]?ve got your order|order confirmation|currently being processed|thanks for ordering)\b/.test(
      head1500,
    )
  ) {
    return { status: "ordered", confidence: 4 };
  }
  if (
    /\b(?:your receipt for|receipt for|payment confirmed|thank you for your purchase)\b/.test(head1500) &&
    (Boolean(matchDomainMap(fromDomain, KNOWN_RETAILER_DOMAINS)) ||
      /\btransaction\s*(?:id|number|no\.?|#)|\border\s*(?:id|number|no\.?|#)\b/i.test(head1500))
  ) {
    return { status: "ordered", confidence: 4 };
  }
  if (/\border\s*(?:#|number|no\.?|ref|reference)?\s*[:#]?\s*[a-z0-9_-]{4,}\b/.test(subj)) {
    return { status: "ordered", confidence: 3 };
  }
  return { status: null, confidence: 0 };
}

function extractOrderNumber(subject, text) {
  const patterns = [
    /\b(?:order\s*,?\s*\(?reference\s+number|order\s+reference\s+number)\s*[:#]?\s*([A-Z0-9][A-Z0-9_-]{3,28})\b/gi,
    /\border\s*(?:number|no\.?|#|ref(?:erence)?)\s*[:#(]?\s*([A-Z0-9][A-Z0-9_-]{3,28})\b/gi,
    /\btransaction\s*(?:id|number|no\.?|#)\s*[:#]?\s*([A-Z0-9_-]{5,28})\b/gi,
    /\border\s+id\s*[:#]?\s*([A-Z0-9_-]{5,28})\b/gi,
    /\b(WEB\d{6,12})\b/g,
    /\border\s+(?:is\s+confirmed\s+)?([A-Z]{2,5}-\d{4}-\d{4,10}|\d{3}-\d{4}-\d{4})\b/gi,
    /\bthanks for your [a-z0-9 &'-]{2,25} order!\s*([A-Z0-9_-]{5,24})\b/gi,
    /\border[,:\s]+#?([A-Z0-9][A-Z0-9_-]{3,28})\b/gi,
    /\bshipment from order\s+#?([A-Z0-9][A-Z0-9_-]{3,28})\b/gi,
    /\(#(\d{4,12})\)/g,
    /\borderNo=([A-Z0-9_-]{4,28})\b/gi,
    /\bmerchant order reference\s+([A-Z0-9_-]{4,28})\b/gi,
  ];
  const badWords = new Set([
    "confirmed", "confirmation", "update", "processing", "shipped", "dispatched",
    "number", "details", "summary", "today", "your", "date", "status", "history",
    "total", "has", "been", "with", "from", "2025", "2026", "2027",
  ]);
  for (const scope of [subject, String(text || "").slice(0, 8000)]) {
    for (const pat of patterns) {
      pat.lastIndex = 0;
      let m;
      while ((m = pat.exec(scope)) !== null) {
        let cand = m[1].replace(/^[#:.,()]+|[#:.,()]+$/g, "");
        if (cand.length > 8 && cand.toLowerCase().endsWith("order")) {
          cand = cand.slice(0, -5);
        }
        if (badWords.has(cand.toLowerCase()) || cand.length < 4) continue;
        if (/\d/.test(cand)) return cand;
      }
    }
  }
  return null;
}

function extractTracking(subject, text, links, fromDomain) {
  let carrier = matchDomainMap(fromDomain, CARRIER_DOMAINS);
  let bestUrl = null;
  let bestScore = -1;

  for (const [anchorText, rawHref] of links) {
    const url = unwrapRedirectUrl(rawHref);
    const lowUrl = url.toLowerCase();
    const lowText = (anchorText || "").toLowerCase();
    if (!lowUrl.startsWith("https://") && !lowUrl.startsWith("http://")) continue;
    if (BAD_URL_SUBSTRINGS.some((bad) => lowUrl.includes(bad))) continue;
    let score = 0;
    if (TRACKING_URL_HINTS.some((hint) => lowUrl.includes(hint))) score += 6;
    if (/\btrack\b|\btracking\b|\bmanage (?:your )?(?:parcel|delivery|package)\b/.test(lowText)) score += 4;
    else if (/\bview (?:your )?order\b|\border status\b/.test(lowText)) score += 2;
    if (lowUrl.includes("track")) score += 2;
    if (score > bestScore && score >= 4) {
      bestScore = score;
      bestUrl = url;
    }
  }

  if (bestUrl && !carrier) {
    const lu = bestUrl.toLowerCase();
    for (const [dom, cname] of Object.entries(CARRIER_DOMAINS)) {
      if (lu.includes(dom)) {
        carrier = cname;
        break;
      }
    }
  }

  let trackingNumber = null;
  const urlCandidates = bestUrl ? [bestUrl] : [];
  for (const [, rawHref] of links) {
    const unwrapped = unwrapRedirectUrl(rawHref);
    const low = unwrapped.toLowerCase();
    if (["evri.com/track", "ryml.me/", "track.amazon.", "inpost", "parcellab.com"].some((h) => low.includes(h))) {
      urlCandidates.push(unwrapped);
    }
  }

  for (const candUrl of urlCandidates) {
    if (!candUrl) continue;
    for (const urlPat of [
      /\/tracking\/([A-Z0-9]{8,30})\b/i,
      /\/track\/parcel\/([A-Z0-9]{10,24})\b/i,
      /\/inpost-pm-web\/([A-Z0-9]{12,26})\b/i,
      /ryml\.me\/\?([A-Z]{2}\d{9}[A-Z]{2})\b/i,
    ]) {
      const mUrl = candUrl.match(urlPat);
      if (mUrl) {
        trackingNumber = mUrl[1].toUpperCase();
        break;
      }
    }
    if (trackingNumber) break;
    try {
      const parsed = new URL(candUrl);
      for (const k of [
        "trackNumbers", "trackingNumber", "tracking_number", "trackNumber",
        "trackingNo", "tracking-id", "parcelNumber", "barcode", "consignment", "id",
      ]) {
        const val = parsed.searchParams.get(k);
        if (val) {
          const cand = val.toUpperCase().replace(/[^A-Z0-9]/g, "");
          if (cand.length >= 8 && cand.length <= 32 && /\d/.test(cand)) {
            trackingNumber = cand;
            break;
          }
        }
      }
    } catch {
      /* Ignore invalid URL */
    }
    if (trackingNumber) break;
  }

  if (!trackingNumber) {
    const bodyHead = String(text || "").slice(0, 14000);
    const tnPatterns = [
      /\btracking\s*(?:id|number|no\.?|#|ref(?:erence)?)\s*(?:is)?\s*[:#]?\s*([A-Z0-9]{8,28})\b/i,
      /\byour parcel:\s*(\d{4}\s?\d{4}\s?\d{3}\s?\d{3})\b/i,
      /\bshipment number:\s*([A-Z0-9]{10,24})\b/i,
      /\bPARCEL NO\.?\s*([A-Z0-9]{12,26})\b/i,
      /\*?\btracking\s*no\.?:?\*?\s*[:#]?\s*([A-Z0-9]{8,24})\b/i,
      /\b(?:tracking|parcel|consignment)\s*(?:number|no\.?|id|code|reference)?\s*[:#]\s*([A-Z0-9]{8,28})\b/i,
      /\b(1Z[0-9A-Z]{16})\b/,
      /\b([A-Z]{2}\d{9}GB)\b/,
      /\b(T00[A-Z0-9]{12,18}|H0[A-Z0-9]{14,18}|HZ[A-Z0-9]{10,20})\b/,
      /\b(JJD\d{14,22})\b/,
      /\b(REL[A-Z0-9]{8,16})\b/,
      /\b(UK\d{10,14})\b/,
      /\b(TBA\d{12,15})\b/,
      /\b(3S[A-Z0-9]{11,15}|[A-Z]{2}\d{9}NL)\b/,
    ];
    for (const pat of tnPatterns) {
      const m = bodyHead.match(pat);
      if (m) {
        const cand = m[1].replace(/\s+/g, "").toUpperCase();
        if (/\d/.test(cand) && !["royalmail", "parcel", "tracking"].includes(cand.toLowerCase())) {
          trackingNumber = cand;
          break;
        }
      }
    }
  }

  if (!carrier && trackingNumber) {
    if (/^(?:T00|H0|HZ)[A-Z0-9]+$/.test(trackingNumber)) carrier = "Evri";
    else if (/^[A-Z]{2}\d{9}GB$/.test(trackingNumber)) carrier = "Royal Mail";
    else if (/^(?:3S[A-Z0-9]{11,15}|[A-Z]{2}\d{9}NL)$/.test(trackingNumber)) carrier = "PostNL";
    else if (trackingNumber.startsWith("JJD")) carrier = "InPost";
    else if (trackingNumber.startsWith("REL")) carrier = "Relay";
    else if (trackingNumber.startsWith("1Z")) carrier = "UPS";
    else if (trackingNumber.startsWith("UK") && trackingNumber.length >= 12) carrier = "Amazon Shipping";
  }

  if (!carrier) {
    const bodyLow = String(text || "").slice(0, 2000).toLowerCase();
    for (const [kw, cname] of [
      ["royal mail", "Royal Mail"],
      ["evri", "Evri"],
      ["dpd", "DPD"],
      ["amazon shipping", "Amazon Shipping"],
      ["yodel", "Yodel"],
      ["inpost", "InPost"],
      ["parcelforce", "Parcelforce"],
      ["postnl", "PostNL"],
      ["dhl", "DHL"],
      ["fedex", "FedEx"],
      ["ups", "UPS"],
    ]) {
      if (bodyLow.includes(kw)) {
        carrier = cname;
        break;
      }
    }
  }

  bestUrl = buildCanonicalTrackingUrl(carrier, trackingNumber, bestUrl);
  return { carrier, trackingNumber, trackingUrl: bestUrl };
}

function normalizeRetailerDisplay(name) {
  const low = String(name || "").replace(/\s+/g, " ").trim().toLowerCase();
  return RETAILER_ALIASES[low] || name;
}

function extractRetailer(displayName, fromDomain, subject, text, carrier) {
  if (matchDomainMap(fromDomain, CARRIER_DOMAINS)) {
    const patterns = [
      /\b(?:parcel|package)\s+from\s+([A-Za-z0-9 &.'()-]{2,45}?)(?:\s+(?:is on its way|is due to be delivered|has shipped|has been delivered|was delivered|will be|is with|is out for delivery|arriving))/,
      /\bwe\s+have\s+your\s+parcel\s+from\s+([A-Za-z0-9 &.'()-]{2,45}?)(?:\s+and\b|[.!,\n]|$)/i,
      /\bhas\s+delivered\s+your\s+([A-Za-z0-9 &.'()-]{2,45}?)\s+parcel\b/i,
      /\bwe['’]?ve\s+received\s+your\s+parcel\s+from\s+([A-Za-z0-9 &.'()-]{2,45}?)(?:\.|!|\n|Delivery|$)/i,
      /\bwe['’]?ve got your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+parcel\b/i,
      /\bwe['’]?ve delivered your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+parcel\b/i,
      /\bwe['’]?re expecting your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+parcel\b/i,
      /\byour\s+([A-Za-z0-9 &.'()-]{2,45}?)\s+(?:parcel|order)\s+(?:is with|is out for delivery|is due to be delivered|is scheduled for delivery|is scheduled to arrive|is being sent to|will be delivered by|will be out for delivery|has been delivered|was delivered|is on its way)\b/i,
      /\benjoy your\s+([A-Za-z0-9 &.'()-]{2,45}?)\s+(?:order|parcel)\b/i,
      /\bdeliver(?:ing)? your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+(?:parcel|order)\b/i,
    ];
    const genericWords = new Set([
      "royal mail", "evri", "dpd", "relay", "dhl", "ups", "fedex", "yodel", "inpost",
      "parcel", "delivery", "courier", "new", "upcoming", "recent", "next", "latest", "online",
    ]);
    for (const scope of [subject, String(text || "").slice(0, 900)]) {
      for (const pat of patterns) {
        const m = new RegExp(pat.source, pat.flags.includes("i") ? pat.flags : pat.flags + "i").exec(scope);
        if (m) {
          let name = m[1].replace(/^[ .:-]+|[ .:-]+$/g, "");
          name = name.replace(/^Arvato\s+/i, "");
          if (!genericWords.has(name.toLowerCase())) {
            return normalizeRetailerDisplay(name);
          }
        }
      }
    }
    return carrier || displayName || fromDomain;
  }

  const known = matchDomainMap(fromDomain, KNOWN_RETAILER_DOMAINS);
  if (known) return normalizeRetailerDisplay(String(known));

  if (displayName) {
    let cleaned = displayName.replace(
      /\(?\s*(?:do\s+not\s+reply|no-?reply)\s*\)?/gi,
      "",
    );
    cleaned = cleaned.replace(
      /\b(?:orders?|customer care|customer service|support|notifications?|no-?reply|team|updates?)\b/gi,
      "",
    );
    cleaned = cleaned
      .replace(/\(\s*\)/g, "")
      .replace(/\.co\.uk|\.com/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[ \-|:]+|[ \-|:]+$/g, "");
    if (cleaned.length >= 2) return normalizeRetailerDisplay(cleaned);
  }

  if (fromDomain) {
    const skipSubs = new Set(["mail", "email", "news", "parcel", "orders", "care", "shop", "info", "com", "co", "uk", "net", "org"]);
    const parts = fromDomain.split(".").filter((p) => !skipSubs.has(p));
    if (parts.length > 0) {
      return normalizeRetailerDisplay(parts[0].charAt(0).toUpperCase() + parts[0].slice(1));
    }
  }
  return "Store";
}

function parseAmountNumber(val) {
  const m = String(val || "").match(/(\d+(?:,\d{3})*(?:\.\d{2})?)/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function isZeroAmount(val) {
  const n = parseAmountNumber(val);
  return n === null || n === 0;
}

const PRICE_GLOBAL_RE = new RegExp(PRICE_RE.source, "gi");
const DISCOUNT_PRICE_RE = /(?:^|[\s(])[-−–]\s*[£$€]|\b(?:save|saved|saving|savings|you\s+save|discount|off|was|rrp|worth|points?|value|free\s+delivery|free\s+shipping)\b/i;

function extractAllPrices(rawLine) {
  const s = String(rawLine || "");
  const out = [];
  let m;
  PRICE_GLOBAL_RE.lastIndex = 0;
  while ((m = PRICE_GLOBAL_RE.exec(s)) !== null) {
    const before = s.slice(Math.max(0, m.index - 2), m.index);
    if (/[-−–]\s*$/.test(before)) continue;
    const norm = normalizePrice(m[0]);
    if (norm) out.push(norm);
  }
  return out;
}

const STANDALONE_DISCOUNT_LABEL_RE = /^(?:you(?:'|’)?re\s+saving|you\s+saved?|savings?|discount|was|rrp|original\s+price|worth|previously)\s*:?$/i;
const IGNORED_VARIANT_TOKEN_RE = /^(?:\d[\d,]*\s*(?:pts|points?)\b|\d{6,}$|\d+\s+items?$|product\s+code\s*:|sku\s*:|item\s+(?:code|no\.?|number)\s*:|shipping\s*:|delivery\s*:|refunded\b|cryptocurrency\b|contact\s+us\b|thank\s+you\b|©|(?:product|item|order|bundle|multibuy|member|offer|promo(?:tion)?)\s+savings?\b|(?:order\s+)?discount(?:\s*\([^)]*\))?(?:\s*[:\-].*)?$|advantage\s+card\b|special\s+offer\b|you(?:'|’)?re\s+saving\b|you\s+saved?\b|savings?\b)/i;

function isOrderSummaryBoundary(rawTok) {
  const trimmed = String(rawTok || "").trim();
  if (!trimmed || trimmed.length > 72) return false;
  return /^(?:original\s+sub-?total|order\s+sub-?total|sub-?total|order\s+total|grand\s+total|total\s+paid|amount\s+paid|total\s+saving|total\s+discount|payment\s+method|payment\s+details|shipping\s+address|billing\s+address|delivery\s+address|shipping\s+method|shipping\s*[:£$€]|shipping$|delivery\s*[:£$€]|delivery$|order\s+summary|application\s+details|contact\s+us\b|thank\s+you\s+for\s+shopping\b|terms\s+and\s+conditions\b|all\s+rights\s+reserved\b|refunded$|cryptocurrency$|©)/i.test(
    trimmed,
  );
}

function extractTotal(text) {
  let scan = String(text || "").slice(0, 24000);
  const footerMatch = scan.match(/\b(?:you may also like|recommended for you|no longer want to receive|unsubscribe)\b/i);
  if (footerMatch && footerMatch.index > 1200) {
    scan = scan.slice(0, footerMatch.index);
  }

  const pickLastNonZero = (matches) => {
    const vals = matches
      .map((m) => m[1].replace(/\s+/g, ""))
      .filter((v) => !isZeroAmount(v));
    return vals.length > 0 ? vals[vals.length - 1] : null;
  };

  const tier1 = Array.from(
    scan.matchAll(
      /\b(?:order\s+total|grand\s+total|total\s+paid|amount\s+paid|total\s+charged|total\s+to\s+pay|total\s+cost|you\s+paid|payment\s+total|total\s+amount)(?:\s*\([^)\n]{1,32}\))?[ \t]*[:\-]?(?:[ \t]*\r?\n[ \t]*){0,2}[ \t]*(?:GBP|EUR|USD)?[ \t]*([£$€]\s?\d+(?:,\d{3})*(?:\.\d{2})?)/gi,
    ),
  );
  const t1 = pickLastNonZero(tier1);
  if (t1) return t1;

  const tier2 = Array.from(
    scan.matchAll(
      /(?:^|[\n\r])[ \t]*total(?:\s*\((?!\s*(?:saving|discount|tax|vat|shipping|delivery|points?|items?))[^)\n]{1,28}\))?[ \t]*[:\-]?(?:[ \t]*\r?\n[ \t]*){0,2}[ \t]*(?:GBP|EUR|USD)?[ \t]*([£$€]\s?\d+(?:,\d{3})*(?:\.\d{2})?)/gi,
    ),
  );
  const t2 = pickLastNonZero(tier2);
  if (t2) return t2;

  return null;
}

function extractEta(subject, text, status) {
  if (status === "delivered") return null;
  const head = subject + "\n" + String(text || "").slice(0, 800);
  const mWin = head.match(/\bscheduled to arrive today between\s+(\d{1,2}:\d{2}\s*[AP]M)\s*(?:and|-|–)\s*(\d{1,2}:\d{2}\s*[AP]M)\b/i);
  if (mWin) return `Today, ${mWin[1]}–${mWin[2]}`;
  if (/\bdue to be delivered today\b|\barriving today\b|\bscheduled (?:for delivery|to arrive) today\b/i.test(head)) {
    return "Today";
  }
  if (/\bdelivery of your package tomorrow\b|\barriving tomorrow\b/i.test(String(text || "").slice(0, 800))) {
    return "Tomorrow";
  }
  const m = String(text || "")
    .slice(0, 2000)
    .match(/\b(?:expected|estimated)\s+delivery(?:\s+date)?\s*[:\-]?\s*([A-Za-z0-9 ,\/\-]{4,30})/i);
  if (m) {
    const val = m[1].split(".")[0].trim();
    if (!/can be found|end of this email|see below/i.test(val) && val.length >= 4) {
      return val.slice(0, 32);
    }
  }
  return null;
}

function isJunkTitle(cand) {
  const s = String(cand || "").trim();
  if (s.length < 4) return true;
  if (/^\d{5,}$/.test(s)) return true;
  if (/^[-_=*~•.\s]+$/.test(s)) return true;
  if (/^<?https?:\/\//i.test(s)) return true;
  if (/^[£$€]\s?\d+(?:,\d{3})*(?:[.,]\d+)?$/.test(s)) return true;
  if (s.endsWith(":")) return true;
  const low = s.toLowerCase();
  if (
    [
      "payment method", "in progress", "shipping information", "view order",
      "order details", "order summary", "order total", "order confirmation",
      "no image", "product image", "get the offer", "privacy | terms", "(bundle)",
    ].includes(low)
  ) {
    return true;
  }
  if (/^(?:contact\s+us|terms\s+and\s+conditions|privacy\s+policy|order\s+(?:confirmation|number|summary)|bundle\s+item\s+\d+|thank\s+you\s+for\s+shopping|refunded|original\s+subtotal|subtotal|shipping|delivery)\b/i.test(low)) {
    return true;
  }
  return false;
}

function normalizePrice(rawLine) {
  const m = String(rawLine || "").match(PRICE_RE);
  if (!m) return null;
  if (m[1] && m[2]) return `${m[1]}${m[2]}`.slice(0, 20);
  const sym = { GBP: "£", EUR: "€", USD: "$" }[(m[4] || "").toUpperCase()] || m[4];
  return `${sym}${m[3]}`.slice(0, 20);
}

function extractQty(rawLine) {
  const m = String(rawLine || "").match(QTY_RE);
  if (!m) return null;
  for (let i = 1; i < m.length; i += 1) {
    if (m[i]) {
      const val = parseInt(m[i], 10);
      if (val >= 1 && val <= 99) return val;
    }
  }
  return null;
}

function isIgnoredItemToken(tok) {
  const low = String(tok || "").toLowerCase().trim();
  if (!low || tok.includes("@")) return true;
  if (["item", "qty", "price", "product title", "order details", "shipped items"].includes(low)) return true;
  return SKIP_ITEM_LINE_PREFIXES.some((p) => low.startsWith(p));
}

function parseDim(val) {
  const low = String(val || "").trim().toLowerCase();
  if (low.includes("%")) return { px: null, isPct: true };
  const m = low.match(/^(\d+)(?:px)?$/);
  return m ? { px: parseInt(m[1], 10), isPct: false } : { px: null, isPct: false };
}

function sanitizeProductImageUrl(src, alt, w, h) {
  if (!src) return null;
  let url = String(src).trim();
  if (url.startsWith("http://images.allsaints.com/")) {
    url = "https://" + url.slice(7);
  }
  if (!url.startsWith("https://") || url.length > 500) return null;
  const low = url.toLowerCase();
  const altLow = String(alt || "").toLowerCase();
  if (IMG_REJECT_TOKENS.some((t) => low.includes(t))) return null;
  if (ALT_REJECT_TOKENS.some((t) => altLow.includes(t))) return null;
  const wDim = parseDim(w);
  const hDim = parseDim(h);
  const isKnownProductImg = /thcdn\.com|\/productimg\/|\/products\/|\/images\/(?:small|medium)\//i.test(low);
  if ((wDim.isPct && !isKnownProductImg) || hDim.isPct) return null;
  if ((wDim.px !== null && (wDim.px <= 28 || wDim.px >= 450)) || (hDim.px !== null && hDim.px <= 28)) {
    return null;
  }
  if (low.includes("boots.scene7.com/is/image/")) {
    url = url.replace(/wid=\d+/g, "wid=180").replace(/hei=\d+/g, "hei=180");
  }
  return url;
}

function tokenizeHtmlLight(rawHtml) {
  const cleaned = String(rawHtml || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|head|noscript|title)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .slice(0, 262144);
  const tokens = [];
  const tagRe = /<([^>]+)>|([^<]+)/g;
  let m;
  let buf = "";
  const flush = () => {
    const s = decodeHtmlEntities(buf).replace(/\s+/g, " ").trim();
    if (s) tokens.push(["text", s]);
    buf = "";
  };
  while ((m = tagRe.exec(cleaned)) !== null && tokens.length < 2500) {
    if (m[2] !== undefined) {
      buf += m[2];
      continue;
    }
    const rawTag = m[1];
    const nameM = rawTag.match(/^\/?\s*([a-zA-Z0-9]+)/);
    if (!nameM) continue;
    const tag = nameM[1].toLowerCase();
    if (/^(?:p|div|br|tr|td|th|li|h[1-4]|section|article|table)$/.test(tag)) {
      flush();
    }
    if (tag === "img" && !rawTag.startsWith("/")) {
      flush();
      const srcM = rawTag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const src = srcM ? decodeHtmlEntities(srcM[1] ?? srcM[2] ?? srcM[3] ?? "").trim() : "";
      if (src) {
        const altM = rawTag.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const wM = rawTag.match(/\bwidth\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const hM = rawTag.match(/\bheight\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        tokens.push([
          "img",
          src,
          altM ? decodeHtmlEntities(altM[1] ?? altM[2] ?? altM[3] ?? "").trim() : "",
          wM ? (wM[1] ?? wM[2] ?? wM[3] ?? "").trim() : "",
          hM ? (hM[1] ?? hM[2] ?? hM[3] ?? "").trim() : "",
        ]);
      }
    }
  }
  flush();
  return tokens;
}

function extractItemsFromTextLines(lines) {
  const items = [];
  let inSection = false;
  let inVatTable = false;
  let hasBundleParent = false;
  let i = 0;

  while (i < lines.length && items.length < 12) {
    const ln = lines[i].trim();
    const low = ln.toLowerCase();
    if (ITEM_UPSELL_STOPS.some((st) => low.includes(st))) break;
    if (/^(?:order\s+(?:details|summary)|items?\s+ordered|your\s+items?|shipped\s+items?)$/.test(low)) {
      inSection = true;
      i += 1;
      continue;
    }
    if (
      (inSection || inVatTable) &&
      ["subtotal", "discount", "shipping method", "shipping:", "payment method", "got a question"].some((s) =>
        low.startsWith(s),
      )
    ) {
      if (items.length > 0) break;
    }

    if (low === "item") {
      const hdrWindow = lines.slice(i + 1, i + 7).map((x) => x.trim().toLowerCase());
      if (hdrWindow.includes("price") && (hdrWindow.includes("quantity") || hdrWindow.includes("total"))) {
        inVatTable = true;
        while (
          i + 1 < lines.length &&
          ["price", "vat", "vat rate", "quantity", "total"].includes(lines[i + 1].trim().toLowerCase())
        ) {
          i += 1;
        }
        i += 1;
        continue;
      }
    }

    if (inVatTable) {
      if (low === "subtotal" || low.startsWith("subtotal") || low.startsWith("shipping") || low.startsWith("discount")) {
        break;
      }
      if (/^bundle item \d+\b/.test(low)) {
        i += 1;
        continue;
      }
      if (/^(?:size|colour|color)\s*:/.test(low) && hasBundleParent && items.length > 0) {
        if (!items[items.length - 1].variant) {
          items[items.length - 1].variant = sanitizePrivacy(ln).slice(0, 70);
        }
        i += 1;
        continue;
      }
      if (normalizePrice(ln) || /^\d+%$|^\d{1,2}$/.test(ln) || low === "(bundle)") {
        i += 1;
        continue;
      }
      const candName = sanitizePrivacy(ln);
      if (!isJunkTitle(candName) && !isIgnoredItemToken(candName)) {
        const isBundle = i + 1 < lines.length && lines[i + 1].trim().toLowerCase() === "(bundle)";
        if (
          hasBundleParent &&
          i + 2 < lines.length &&
          lines.slice(i + 1, i + 4).some((k) => k.trim().toLowerCase().startsWith("bundle item "))
        ) {
          if (!items[items.length - 1].variant && /^(?:size|colour|color)\s*:/i.test(lines[i + 1].trim())) {
            items[items.length - 1].variant = sanitizePrivacy(lines[i + 1].trim()).slice(0, 70);
          }
          i += 1;
          continue;
        }
        let j = i + 1;
        const rowPrices = [];
        let rowQty = 1;
        let rowVariant = null;
        while (j < lines.length && j < i + 9) {
          const nxt = lines[j].trim();
          const nlow = nxt.toLowerCase();
          if (nlow.startsWith("subtotal") || nlow.startsWith("discount") || nlow.startsWith("shipping") || nlow.startsWith("bundle item ")) {
            break;
          }
          if (nlow === "(bundle)") {
            j += 1;
            continue;
          }
          if (/^(?:size|colour|color)\s*:/.test(nlow)) {
            rowVariant = sanitizePrivacy(nxt).slice(0, 70);
            j += 1;
            continue;
          }
          const p = normalizePrice(nxt);
          if (p) {
            rowPrices.push(p);
            j += 1;
            continue;
          }
          if (/^\d+%$/.test(nxt)) {
            j += 1;
            continue;
          }
          if (/^\d{1,2}$/.test(nxt)) {
            rowQty = parseInt(nxt, 10);
            j += 1;
            continue;
          }
          break;
        }
        if (rowPrices.length > 0) {
          if (isBundle) hasBundleParent = true;
          items.push({
            name: candName.slice(0, 140),
            qty: rowQty,
            variant: rowVariant,
            price: rowPrices[rowPrices.length - 1],
            image_url: null,
          });
          i = j;
          continue;
        }
      }
    }

    const mMult = ln.match(/^(.{4,120}?)\s*[×x]\s*(\d{1,2})\b$/);
    if (mMult) {
      const name = sanitizePrivacy(mMult[1]);
      if (!isJunkTitle(name) && !isIgnoredItemToken(name)) {
        let price = null;
        const variants = [];
        for (let j = i + 1; j < Math.min(lines.length, i + 4); j += 1) {
          const nxt = lines[j].trim();
          const p = normalizePrice(nxt);
          if (p && !price) price = p;
          else if (/^(?:size|colour|color)\s*:/i.test(nxt)) variants.push(sanitizePrivacy(nxt));
        }
        items.push({
          name: name.slice(0, 140),
          qty: parseInt(mMult[2], 10),
          variant: variants.filter(Boolean).join(" · ").slice(0, 70) || null,
          price,
          image_url: null,
        });
        i += 1;
        continue;
      }
    }

    if (inSection && /^\d{1,2}$/.test(ln) && i + 1 < lines.length) {
      const qtyVal = parseInt(ln, 10);
      const candName = sanitizePrivacy(lines[i + 1].trim());
      const candPrice = i + 2 < lines.length ? normalizePrice(lines[i + 2].trim()) : null;
      if (qtyVal >= 1 && qtyVal <= 99 && !isJunkTitle(candName) && !isIgnoredItemToken(candName) && candPrice) {
        items.push({
          name: candName.slice(0, 140),
          qty: qtyVal,
          variant: null,
          price: candPrice,
          image_url: null,
        });
        i += 3;
        continue;
      }
    }

    i += 1;
  }
  return items;
}

export function extractItemsAndImages(htmlBody, text, fromDomain) {
  if (matchDomainMap(fromDomain, CARRIER_DOMAINS)) {
    return { items: [], imageUrl: null };
  }
  let items = [];
  if (htmlBody) {
    const tokens = tokenizeHtmlLight(htmlBody);
    let idx = 0;
    while (idx < tokens.length && items.length < 12) {
      const tok = tokens[idx];
      if (tok[0] === "text") {
        const tLow = tok[1].toLowerCase();
        if (ITEM_UPSELL_STOPS.some((st) => tLow.includes(st))) break;
        if (items.length > 0 && isOrderSummaryBoundary(tok[1])) break;
        idx += 1;
        continue;
      }
      const [, src, alt, w, h] = tok;
      const altLow = alt.toLowerCase();
      if (["personalized-picks", "recommended", "new arrivals", "follow us"].some((st) => altLow.includes(st))) {
        break;
      }
      const imgUrl = sanitizeProductImageUrl(src, alt, w, h);
      if (!imgUrl) {
        idx += 1;
        continue;
      }

      const windowTexts = [];
      let j = idx + 1;
      while (j < tokens.length && windowTexts.length < 12) {
        const nt = tokens[j];
        if (nt[0] === "img") break;
        const nLow = nt[1].toLowerCase();
        if (ITEM_UPSELL_STOPS.some((st) => nLow.includes(st))) break;
        if (windowTexts.length > 0 && isOrderSummaryBoundary(nt[1])) break;
        windowTexts.push(nt[1]);
        j += 1;
      }

      const combinedWin = windowTexts.join("\n");
      const hasPrice = PRICE_RE.test(combinedWin);
      const hasQty = QTY_RE.test(combinedWin);
      const hasVar = /\b(?:size|colour|color)\s*:/i.test(combinedWin);
      const altOk =
        altLow === "product" ||
        altLow === "product image" ||
        (alt.length >= 8 &&
          altLow
            .split(/\s+/)
            .slice(0, 2)
            .some((w0) => w0.length >= 3 && combinedWin.toLowerCase().includes(w0)));
      const isAppleItem = imgUrl.toLowerCase().includes("store.storeimages.cdn-apple.com");
      if (!(hasPrice || hasQty || hasVar || altOk || isAppleItem)) {
        idx += 1;
        continue;
      }

      const nameParts = [];
      const variants = [];
      const explicitPrices = [];
      const candidatePrices = [];
      let qtyVal = null;
      let skipNextPrice = false;
      for (const rawT of windowTexts) {
        if (isIgnoredItemToken(rawT)) {
          skipNextPrice = false;
          continue;
        }
        const cleaned = sanitizePrivacy(rawT);
        if (!cleaned || ["£", "$", "€", "/"].includes(cleaned)) continue;
        const cLow = cleaned.toLowerCase();
        if (STANDALONE_DISCOUNT_LABEL_RE.test(cleaned)) {
          skipNextPrice = true;
          continue;
        }
        if (/^(?:total|now|paid|sale|price|item\s+total|line\s+total|item\s+subtotal|subtotal)\s*:/.test(cLow)) {
          skipNextPrice = false;
          explicitPrices.push(...extractAllPrices(cleaned));
          continue;
        }
        const qFound = extractQty(cleaned);
        if (qFound !== null) {
          skipNextPrice = false;
          qtyVal = qtyVal || qFound;
          const strippedQ = cleaned.replace(/\s*[×x]\s*\d+\b.*$/, "").trim();
          if (strippedQ && !/^(?:qty|quantity|amount|stück)\b/i.test(cleaned) && nameParts.length === 0) {
            nameParts.push(strippedQ);
          }
          continue;
        }
        if (/^(?:size|colour|color)\s*:/i.test(cleaned)) {
          skipNextPrice = false;
          variants.push(cleaned);
          continue;
        }
        const linePrices = extractAllPrices(cleaned);
        if (linePrices.length > 0 || PRICE_RE.test(cleaned)) {
          if (skipNextPrice) {
            skipNextPrice = false;
            continue;
          }
          if (DISCOUNT_PRICE_RE.test(cleaned)) {
            if (
              (/\bnow\b/i.test(cleaned) || linePrices.length >= 2) &&
              !/\b(?:save|saving|savings|discount|off|points?)\b/i.test(cleaned) &&
              linePrices.length > 0
            ) {
              candidatePrices.push(linePrices[linePrices.length - 1]);
            }
            continue;
          }
          if (linePrices.length > 0 && cleaned.length <= 28) {
            candidatePrices.push(...linePrices);
            continue;
          }
        }
        skipNextPrice = false;
        if (nameParts.length === 0) {
          nameParts.push(cleaned);
        } else if (
          nameParts.length === 1 &&
          nameParts[0].length <= 28 &&
          variants.length === 0 &&
          explicitPrices.length === 0 &&
          candidatePrices.length === 0 &&
          cleaned.length > 6 &&
          !IGNORED_VARIANT_TOKEN_RE.test(cleaned)
        ) {
          nameParts.push(cleaned);
        } else if (
          variants.length < 2 &&
          cleaned.length <= 40 &&
          !isJunkTitle(cleaned) &&
          !IGNORED_VARIANT_TOKEN_RE.test(cleaned) &&
          !isOrderSummaryBoundary(cleaned)
        ) {
          variants.push(cleaned);
        }
      }

      const priceVal =
        [...explicitPrices].reverse().find((p) => !isZeroAmount(p)) ||
        [...candidatePrices].reverse().find((p) => !isZeroAmount(p)) ||
        explicitPrices[explicitPrices.length - 1] ||
        candidatePrices[candidatePrices.length - 1] ||
        null;

      let itemName =
        nameParts.length === 2 && nameParts[0] !== nameParts[1] ? `${nameParts[0]} — ${nameParts[1]}` : nameParts[0] || "";
      itemName = sanitizePrivacy(itemName.replace(/\s*[×x]\s*\d+$/, "").trim());
      if (itemName && !isJunkTitle(itemName)) {
        items.push({
          name: itemName.slice(0, 140),
          qty: qtyVal || 1,
          variant: variants.join(" · ").slice(0, 70) || null,
          price: priceVal,
          image_url: imgUrl,
        });
      }
      idx = j > idx ? j : idx + 1;
    }
  }

  if (items.length === 0 && text) {
    items = extractItemsFromTextLines(
      text
        .split(/\r?\n/)
        .map((ln) => ln.trim())
        .filter(Boolean),
    );
  }

  const deduped = [];
  const seenNames = new Set();
  for (const it of items) {
    const nameKey = String(it.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const varKey = String(it.variant || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const key = varKey ? `${nameKey}|${varKey}` : nameKey;
    if (!nameKey || seenNames.has(key)) continue;
    seenNames.add(key);
    deduped.push({
      name: String(it.name).slice(0, 140),
      qty: parseInt(it.qty || 1, 10) || 1,
      variant: it.variant ? String(it.variant).slice(0, 70) : null,
      price: it.price ? String(it.price).slice(0, 24) : null,
      image_url: it.image_url || null,
    });
    if (deduped.length >= 12) break;
  }

  const primaryImage = deduped.find((it) => it.image_url)?.image_url || null;
  return { items: deduped, imageUrl: primaryImage };
}

function extractTitle(retailer, subject, text, orderNumber, items) {
  if (items && items.length > 0) {
    const first = String(items[0].name || "").trim();
    if (first) {
      if (items.length === 1) return first.slice(0, 140);
      return `${first.slice(0, 120)} (+${items.length - 1} more)`;
    }
  }

  const skipPrefixes = [
    "order #", "order number", "thanks for", "thank you", "hi ", "hello ", "dear ",
    "we're", "we’ve", "your order", "delivery ", "tracking", "subtotal", "total", "shipping",
    "order date", "payment ",
  ];
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean);
  for (let idx = 0; idx < Math.min(lines.length, 60); idx += 1) {
    if (/^(?:items?\s+ordered|your\s+items?|order\s+summary|in\s+this\s+shipment)$/i.test(lines[idx])) {
      for (const nxt of lines.slice(idx + 1, idx + 6)) {
        const low = nxt.toLowerCase();
        const cleaned = sanitizePrivacy(nxt);
        if (!isJunkTitle(cleaned) && !skipPrefixes.some((p) => low.startsWith(p))) {
          return cleaned.slice(0, 140);
        }
      }
    }
  }

  for (const ln of lines.slice(0, 50)) {
    const m = ln.match(/^(?:\d+\s*[x×]\s*)([A-Za-z0-9].{5,90})$/);
    if (m) {
      const cand = sanitizePrivacy(m[1].trim());
      if (!isJunkTitle(cand) && !skipPrefixes.some((p) => cand.toLowerCase().startsWith(p))) {
        return cand.slice(0, 140);
      }
    }
  }

  const subjClean = sanitizePrivacy(subject)
    .replace(/^(?:re|fwd):\s*/i, "")
    .replace(/^(?:order update for|your receipt for|receipt for|purchase confirmation for)\s+/i, "")
    .trim();
  if (subjClean && !isJunkTitle(subjClean) && subjClean.length >= 6) return subjClean.slice(0, 140);
  if (orderNumber) return `${retailer} order #${orderNumber}`;
  return `${retailer} parcel`;
}

export function parseOrderEmail({
  account,
  messageId,
  threadId,
  fromHeader,
  subject,
  dateHeader,
  internalMs = null,
  plainBody = "",
  htmlBody = "",
  ownEmails = null,
}) {
  const { displayName, fromAddr, fromDomain } = domainFromEmail(fromHeader);
  const owned = new Set(ownEmails ? Array.from(ownEmails, (e) => String(e).toLowerCase()) : []);
  if (account) owned.add(String(account).toLowerCase());
  if (!fromAddr || owned.has(fromAddr)) return null;
  if (matchDomainMap(fromDomain, FOOD_DELIVERY_DOMAINS)) return null;
  if (matchDomainMap(fromDomain, PAYMENT_WRAPPER_DOMAINS)) return null;
  if (fromAddr.includes("mailer-daemon") || fromAddr.startsWith("postmaster@")) return null;

  const subjectClean = String(subject || "").replace(/\s+/g, " ").trim();
  if (!subjectClean) return null;
  if (NOISE_SUBJECT_PATTERNS.some((pat) => pat.test(subjectClean))) return null;
  const isDeliveredSubj = /\b(?:has been|was)\s+delivered\b/i.test(subjectClean);
  if (!isDeliveredSubj && SURVEY_SUBJECT_RE.test(subjectClean)) return null;

  let { text: htmlText, links: htmlLinks } = htmlBody ? htmlToTextAndLinks(htmlBody) : { text: "", links: [] };
  let plainText = String(plainBody || "").trim();
  let plainLinks = [];
  let effectiveHtml = htmlBody || "";

  if (plainText && (plainText.toLowerCase().includes("<!doctype") || plainText.toLowerCase().includes("<html"))) {
    const pParsed = htmlToTextAndLinks(plainText);
    htmlLinks = htmlLinks.concat(pParsed.links);
    if (pParsed.text && pParsed.text.length > htmlText.length) htmlText = pParsed.text;
    if (!effectiveHtml) effectiveHtml = plainText;
    plainText = pParsed.text;
  } else if (plainText) {
    plainLinks = extractPlainLinks(plainText);
  }

  let text;
  if (htmlText && (!plainText || htmlText.length > plainText.length * 1.15 || plainText.length < 200)) {
    text = htmlText;
  } else {
    text = plainText || htmlText;
  }

  const searchText =
    htmlText && plainText && htmlText !== plainText
      ? `${htmlText}\n${plainText}`
      : text || plainText || htmlText;

  const bodyHead3k = searchText.slice(0, 3000);
  if (NOISE_BODY_PATTERNS.some((pat) => pat.test(bodyHead3k))) return null;

  const { status, confidence } = detectStatus(subjectClean, text, fromDomain);
  if (!status || confidence < 3) return null;

  const allLinks = [...htmlLinks, ...plainLinks, ...extractPlainLinks(searchText)];
  const { carrier, trackingNumber, trackingUrl } = extractTracking(subjectClean, searchText, allLinks, fromDomain);
  const orderNumber = extractOrderNumber(subjectClean, searchText);

  if (confidence === 3 && !orderNumber && !trackingNumber && !trackingUrl) return null;

  const retailer = extractRetailer(displayName, fromDomain, subjectClean, searchText, carrier);
  const eventDt = parseEmailDatetime(dateHeader, internalMs);
  const estimatedDelivery = extractEta(subjectClean, searchText, status);
  const totalAmount = extractTotal(searchText);
  const { items, imageUrl } = extractItemsFromHtmlOrText(effectiveHtml, text, fromDomain);
  const title = extractTitle(retailer, subjectClean, text, orderNumber, items);

  return {
    message_id: messageId,
    thread_id: threadId || messageId,
    account,
    retailer: retailer.slice(0, 80),
    order_number: orderNumber ? orderNumber.slice(0, 64) : null,
    title: title.slice(0, 180),
    status,
    carrier,
    tracking_number: trackingNumber,
    tracking_url: trackingUrl,
    event_dt: eventDt,
    estimated_delivery: estimatedDelivery,
    total_amount: totalAmount,
    last_subject: sanitizePrivacy(subjectClean).slice(0, 180),
    image_url: imageUrl,
    items,
  };
}

function extractItemsFromHtmlOrText(effectiveHtml, text, fromDomain) {
  return extractItemsAndImages(effectiveHtml, text, fromDomain);
}
