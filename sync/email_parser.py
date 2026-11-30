"""Email parsing, noise filtering, and privacy sanitization for order/delivery emails."""

from __future__ import annotations

import html
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import parseaddr, parsedate_to_datetime
from html.parser import HTMLParser
from typing import Iterable
from urllib.parse import parse_qs, unquote, urlparse

from .config import get_all_user_emails

USER_EMAILS: set[str] = set()

CARRIER_DOMAINS = {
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
}

FOOD_DELIVERY_DOMAINS = {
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
}

PAYMENT_WRAPPER_DOMAINS = {
    "klarna.co.uk",
    "klarna.com",
    "paypal.com",
    "paypal.co.uk",
    "clearpay.co.uk",
    "afterpay.com",
}

KNOWN_RETAILER_DOMAINS = {
    "amazon.co.uk": "Amazon",
    "amazon.com": "Amazon",
    "boots.com": "Boots",
    "care.boots.com": "Boots",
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
    "depop.com": "Depop",
    "apple.com": "Apple",
    "boots.co.uk": "Boots",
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
}

TRACKING_URL_HINTS = (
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
)

BAD_URL_SUBSTRINGS = (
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
)

SURVEY_SUBJECT_PATTERN = re.compile(
    r"\bhow did we do\b|\bhow was your order\b|\bhow was it\?\b|\bhow did it go\b|\breview your (order|purchase)\b|\brate your (order|delivery|experience)\b",
    re.I,
)

NOISE_SUBJECT_PATTERNS = [
    re.compile(r"\bdelivery status notification\b", re.I),
    re.compile(r"\bmessage blocked\b|\bmail delivery\b|\bundeliverable\b", re.I),
    re.compile(r"\baccount (closure|deletion)\b|\bclosing my account\b|\bdelete my account\b", re.I),
    re.compile(r"\bdelivery test\b|\btest email\b", re.I),
    re.compile(r"\bblack friday\b|\bcyber monday\b|\bextra\s*\d+%\s*off\b|\bminimum order value\b", re.I),
    re.compile(r"\blast chance\b|\bplace your christmas order\b|\border now\b|\bshop now\b", re.I),
    re.compile(
        r"\bcoupon for your order\b|\bsecret you might['’]?ve missed\b|\bhere['’]?s how to assemble\b|\bwi-?fi onboard\b",
        re.I,
    ),
    re.compile(r"\byour (two-factor|2fa|verification|security) code\b", re.I),
    re.compile(r"\bpassword reset\b|\bsign in to your account\b", re.I),
    re.compile(r"\bsupport request\b|\bticket\b|\bquery from our doctors\b|\bchat response\b", re.I),
    re.compile(r"^re:\s", re.I),
    re.compile(r"^fwd:\s", re.I),
    re.compile(r"\buber eats\b|\bdeliveroo\b|\bjust eat\b|\bdoordash\b|\bdomino'?s\b", re.I),
]

NOISE_BODY_PATTERNS = [
    re.compile(r"received an order or booking email for", re.I),
    re.compile(r"delivered by zendesk", re.I),
    re.compile(r"delivered by www\.helpdesk\.com", re.I),
    re.compile(r"request the deletion of your account|account deletion request|right to erasure", re.I),
    re.compile(r"£\d+\s*off from a minimum order value", re.I),
]


class _HTMLTextExtractor(HTMLParser):
    """Extract clean readable text and anchor links while skipping CSS/scripts."""

    BLOCK_TAGS = {
        "p", "div", "br", "tr", "td", "th", "li", "h1", "h2", "h3", "h4", "section", "article", "header", "footer"
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._parts: list[str] = []
        self.links: list[tuple[str, str]] = []
        self._current_href: str | None = None
        self._current_link_text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t in ("style", "script", "head", "noscript", "title"):
            self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return
        if t in self.BLOCK_TAGS:
            self._parts.append("\n")
        if t == "a":
            attr_map = dict(attrs)
            href = (attr_map.get("href") or "").strip()
            if href:
                self._current_href = href
                self._current_link_text = []

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("style", "script", "head", "noscript", "title"):
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return
        if self._skip_depth > 0:
            return
        if t == "a" and self._current_href is not None:
            text = " ".join("".join(self._current_link_text).split())
            self.links.append((text, self._current_href))
            self._current_href = None
            self._current_link_text = []
        if t in self.BLOCK_TAGS:
            self._parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_depth > 0:
            return
        self._parts.append(data)
        if self._current_href is not None:
            self._current_link_text.append(data)

    def get_text(self) -> str:
        raw = "".join(self._parts)
        lines = [" ".join(line.split()) for line in raw.splitlines()]
        return "\n".join(line for line in lines if line)


def html_to_text_and_links(raw_html: str) -> tuple[str, list[tuple[str, str]]]:
    """Convert HTML body into normalized text lines and (anchor_text, href) tuples."""
    if not raw_html:
        return "", []
    cleaned = re.sub(r"<!--.*?-->", " ", raw_html, flags=re.S)
    parser = _HTMLTextExtractor()
    try:
        parser.feed(cleaned)
        parser.close()
    except Exception:
        text = re.sub(r"<[^>]+>", " ", cleaned)
        return " ".join(html.unescape(text).split()), []
    return parser.get_text(), parser.links


def extract_plain_links(text: str) -> list[tuple[str, str]]:
    """Extract URLs from plain-text bodies alongside surrounding label text."""
    links: list[tuple[str, str]] = []
    for line in text.splitlines():
        for match in re.finditer(r"https?://[^\s<>()\[\]\"']+", line):
            url = match.group(0).rstrip(".,;:")
            label = line[: match.start()].strip(" -:(<")
            links.append((label[-60:], url))
    return links


def sanitize_privacy(text: str) -> str:
    """Strip postcodes, phone numbers, card tails, and delivery address lines."""
    if not text:
        return ""
    # UK postcodes (e.g., SW1A 1AA)
    out = re.sub(r"\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b", "", text, flags=re.I)
    # Card digits / phone-like long digit runs with spaces/dashes
    out = re.sub(r"(?:ending in|card\s*\*+)\s*\d{4}", "", out, flags=re.I)
    out = re.sub(r"\+?\d[\d\s\-()]{9,}\d", "", out)
    # Collapse whitespace
    return " ".join(out.split()).strip()


def _unwrap_redirect_url(raw_url: str) -> str:
    """Unwrap common email click-tracking redirects when possible, keeping valid https URLs."""
    try:
        parsed = urlparse(raw_url)
    except Exception:
        return raw_url
    if "awstrack.me" in parsed.netloc and "/L0/" in parsed.path:
        tail = parsed.path.split("/L0/", 1)[1]
        candidate = unquote(tail.split("/1/", 1)[0])
        if candidate.startswith(("http://", "https://")):
            return candidate
    qs = parse_qs(parsed.query)
    for key in ("url", "u", "target", "redirect", "dest"):
        if key in qs and qs[key] and qs[key][0].startswith(("http://", "https://")):
            return qs[key][0]
    return raw_url


def _domain_from_email(from_header: str) -> tuple[str, str, str]:
    display_name, addr = parseaddr(from_header or "")
    addr = addr.strip().lower()
    domain = addr.split("@", 1)[1] if "@" in addr else ""
    return display_name.strip(' "\''), addr, domain


def _match_domain_map(domain: str, mapping: dict[str, str] | set[str]) -> str | bool | None:
    if not domain:
        return None
    if domain in mapping:
        return mapping[domain] if isinstance(mapping, dict) else True
    parts = domain.split(".")
    for i in range(1, len(parts) - 1):
        sub = ".".join(parts[i:])
        if sub in mapping:
            return mapping[sub] if isinstance(mapping, dict) else True
    return None


def parse_email_datetime(date_header: str | None, internal_ms: str | int | None = None) -> datetime:
    if internal_ms is not None:
        try:
            ts = int(internal_ms) / 1000.0
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except Exception:
            pass
    if date_header:
        try:
            dt = parsedate_to_datetime(date_header)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except Exception:
            pass
    return datetime.now(timezone.utc)


def _detect_status(subject: str, text: str) -> tuple[str | None, int]:
    """Return (status, confidence_score). Prioritizes subject over body boilerplate."""
    subj = subject.lower()
    body_head = text[:2500].lower()

    # 1. Subject-first terminal / negative states
    if re.search(
        r"\byour return\b|\breturn is on its way\b|\breturn\s+(received|processed|completed|approved|confirmed|label)\b|\brefund\s+(issued|processed|confirmed)\b",
        subj,
    ):
        return "returned", 5
    if re.search(r"\b(order|item|shipment)\s+(has been\s+)?cancel+ed\b|\bcancel+ation confirmed\b", subj):
        return "cancelled", 5

    # 2. Subject-first Out for delivery / Ready to collect
    if re.search(
        r"\b(out for delivery|due to be delivered today|will be delivered today|scheduled for delivery today|with your .*driver for delivery|ready to collect|ready for collection|ready for pickup|arriving today)\b",
        subj,
    ):
        return "out_for_delivery", 5

    # 3. Subject-first Delivered (ignore future/generic "will be delivered" / "delivered by relay")
    if re.search(r"\bkit\s+(?:has been\s+)?registered\b", subj):
        return "delivered", 5
    if re.search(r"\bdelivered\b", subj) and not re.search(
        r"\b(will|due|scheduled|to)\s+be\s+delivered\b|\bdelivered by relay\b|\bundelivered\b|\bnot delivered\b",
        subj,
    ):
        if not re.search(r"\bdelivered by\b", subj) or re.search(r"\b(has been|was|has)\s+delivered\b", subj):
            return "delivered", 5

    # 4. Subject-first Shipped / Dispatched / Carrier received
    if re.search(
        r"\b(has shipped|is shipped|have shipped|has been shipped|dispatched|has been dispatched|on its way|on the way|we['’]?re expecting your .*parcel|we['’]?ve got your .*parcel|we have (?:received )?your parcel|shipment from order|shipping update|something new is on its way|is being sent to relay|will be delivered by relay)\b",
        subj,
    ):
        return "shipped", 5

    # 5. Subject-first Ordered / Confirmed / Processing
    if re.search(
        r"\b(order confirmed|order is confirmed|thanks for your .*order|thank you for your .*order|order confirmation|order has been received|we['’]?ve (?:just )?received your order|we['’]?re preparing your order|order .*is processing)\b",
        subj,
    ):
        return "ordered", 4

    # 6. Fallback to body head when subject is generic (e.g. "Your Order Update")
    if re.search(r"\b(order|item|shipment)\s+(has been\s+)?cancel+ed\b|\bcancel+ation confirmed\b", body_head):
        return "cancelled", 4
    if re.search(r"\breturn\s+(received|processed|completed|approved|confirmed)\b|\brefund\s+(issued|processed|confirmed)\b", body_head):
        return "returned", 4
    if re.search(
        r"\b(has been delivered|parcel was delivered|package was delivered|we delivered your parcel|was delivered today|left in your safe place|handed to resident|your .*order was delivered)\b",
        body_head[:1500],
    ):
        return "delivered", 5
    if re.search(
        r"\b(is out for delivery|due to be delivered today|arriving today|ready for collection|ready to collect|ready for pickup)\b",
        body_head[:1500],
    ):
        return "out_for_delivery", 5
    if re.search(
        r"\b(has shipped|have shipped|has been shipped|has been dispatched|is on its way|on the way to you|sent from our warehouse)\b",
        body_head[:1500],
    ):
        return "shipped", 4
    if re.search(
        r"\b(thanks for your .*order|thank you for your .*order|order confirmed|order is confirmed|we['’]?ve got your order|order confirmation|currently being processed|thanks for ordering)\b",
        body_head[:1500],
    ):
        return "ordered", 4

    if re.search(r"\border\s*(?:#|number|no\.?|ref|reference)?\s*[:#]?\s*[a-z0-9_-]{4,}\b", subj):
        return "ordered", 3

    return None, 0


def _extract_order_number(subject: str, text: str) -> str | None:
    patterns = [
        re.compile(r"\b(?:order\s*,?\s*\(?reference\s+number|order\s+reference\s+number)\s*[:#]?\s*([A-Z0-9][A-Z0-9_-]{3,28})\b", re.I),
        re.compile(r"\border\s*(?:number|no\.?|#|ref(?:erence)?)\s*[:#(]?\s*([A-Z0-9][A-Z0-9_-]{3,28})\b", re.I),
        re.compile(r"\border\s+(?:is\s+confirmed\s+)?([A-Z]{2,5}-\d{4}-\d{4,10}|\d{3}-\d{4}-\d{4})\b", re.I),
        re.compile(r"\bthanks for your [a-z0-9 &'-]{2,25} order!\s*([A-Z0-9_-]{5,24})\b", re.I),
        re.compile(r"\border[,:\s]+#?([A-Z0-9][A-Z0-9_-]{3,28})\b", re.I),
        re.compile(r"\bshipment from order\s+#?([A-Z0-9][A-Z0-9_-]{3,28})\b", re.I),
        re.compile(r"\(#(\d{4,12})\)"),
        re.compile(r"\borderNo=([A-Z0-9_-]{4,28})\b", re.I),
        re.compile(r"\bmerchant order reference\s+([A-Z0-9_-]{4,28})\b", re.I),
    ]
    bad_words = {
        "confirmed", "confirmation", "update", "processing", "shipped", "dispatched",
        "number", "details", "summary", "today", "your", "date", "status", "history",
        "total", "has", "been", "with", "from", "2025", "2026", "2027",
    }
    for scope in (subject, text[:8000]):
        for pat in patterns:
            for m in pat.finditer(scope):
                cand = m.group(1).strip("#:.,()")
                if len(cand) > 8 and cand.lower().endswith("order"):
                    cand = cand[:-5]
                if cand.lower() in bad_words or len(cand) < 4:
                    continue
                if any(ch.isdigit() for ch in cand):
                    return cand
    return None


def build_canonical_tracking_url(
    carrier: str | None,
    tracking_number: str | None,
    raw_url: str | None,
) -> str | None:
    """Return a direct pre-filled carrier tracking URL while preserving tokenized carrier deep links."""
    trk = re.sub(r"\s+", "", tracking_number).upper() if tracking_number else ""
    raw = (raw_url or "").strip() or None

    if raw:
        low = raw.lower()
        if any(tok in low for tok in ("dpd.co.uk/d/", "ryml.me/?", "del.dhl.com/")):
            return raw
        if carrier == "Relay":
            return raw
        if trk:
            if "evri.com/track/parcel/" in low and trk.lower() in low:
                return raw
            if "royalmail.com/track-your-item#/tracking-results/" in low and trk.lower() in low:
                return raw
            if "track.amazon." in low and trk.lower() in low:
                return raw
            if "track.dhlecommerce.co.uk/" in low and trk.lower() in low:
                return raw
            if "inpost.co.uk/tracking" in low and trk.lower() in low:
                return raw
            if ("postnl.nl/tracktrace" in low or "internationalparceltracking.com" in low) and trk.lower() in low:
                return raw

    if carrier and trk and not re.fullmatch(r"\d{7,9}", trk):
        if carrier == "Royal Mail":
            return f"https://www.royalmail.com/track-your-item#/tracking-results/{trk}"
        if carrier == "Evri":
            return f"https://www.evri.com/track/parcel/{trk}/details"
        if carrier == "Amazon Shipping":
            return f"https://track.amazon.co.uk/tracking/{trk}"
        if carrier == "DPD":
            return f"https://track.dpd.co.uk/parcels/{trk}"
        if carrier == "DHL":
            if re.fullmatch(r"\d{12,16}", trk):
                return f"https://track.dhlecommerce.co.uk/?con={trk}"
            return f"https://www.dhl.com/gb-en/home/tracking.html?tracking-id={trk}"
        if carrier in ("Yodel", "InPost"):
            return f"https://inpost.co.uk/tracking?number={trk}"
        if carrier == "Parcelforce":
            return f"https://www.parcelforce.com/track-trace?trackNumber={trk}"
        if carrier == "PostNL":
            return f"https://www.internationalparceltracking.com/#/search?barcode={trk}"
        if carrier == "UPS":
            return f"https://www.ups.com/track?tracknum={trk}"
        if carrier == "FedEx":
            return f"https://www.fedex.com/fedextrack/?trknbr={trk}"
        if carrier == "USPS":
            return f"https://tools.usps.com/go/TrackConfirmAction?tLabels={trk}"

    return raw


def _extract_tracking_url_priority(url: str | None) -> int:
    if not url:
        return 0
    low = url.lower()
    if any(tok in low for tok in ("dpd.co.uk/d/", "ryml.me/?", "del.dhl.com/", "evri.com/track/parcel/", "royalmail.com/track-your-item#/tracking-results/", "track.dhlecommerce.co.uk/?con=", "track.amazon.")):
        return 3
    if "track" in low:
        return 2
    return 1


def _extract_tracking(
    subject: str,
    text: str,
    links: Iterable[tuple[str, str]],
    from_domain: str,
) -> tuple[str | None, str | None, str | None]:
    carrier = _match_domain_map(from_domain, CARRIER_DOMAINS)
    best_url: str | None = None
    best_score = -1

    for anchor_text, raw_href in links:
        url = _unwrap_redirect_url(raw_href)
        lower_url = url.lower()
        lower_text = (anchor_text or "").lower()
        if not lower_url.startswith(("https://", "http://")):
            continue
        if any(bad in lower_url for bad in BAD_URL_SUBSTRINGS):
            continue
        score = 0
        if any(hint in lower_url for hint in TRACKING_URL_HINTS):
            score += 6
        if re.search(r"\btrack\b|\btracking\b|\bmanage (your )?(parcel|delivery|package)\b", lower_text):
            score += 4
        elif re.search(r"\bview (your )?order\b|\border status\b", lower_text):
            score += 2
        if "track" in lower_url:
            score += 2
        if score > best_score and score >= 4:
            best_score = score
            best_url = url

    # Infer carrier from tracking URL if not from sender domain
    if best_url and not carrier:
        lu = best_url.lower()
        for dom, cname in CARRIER_DOMAINS.items():
            if dom in lu:
                carrier = cname
                break

    # Extract tracking number
    tracking_number: str | None = None
    url_candidates = [best_url] if best_url else []
    for _, raw_href in links:
        unwrapped = _unwrap_redirect_url(raw_href)
        if any(h in unwrapped.lower() for h in ("evri.com/track", "ryml.me/", "track.amazon.", "inpost", "parcellab.com")):
            url_candidates.append(unwrapped)

    for candidate_url in url_candidates:
        if not candidate_url:
            continue
        for url_pat in (
            r"/tracking/([A-Z0-9]{8,30})\b",
            r"/track/parcel/([A-Z0-9]{10,24})\b",
            r"/inpost-pm-web/([A-Z0-9]{12,26})\b",
            r"ryml\.me/\?([A-Z]{2}\d{9}[A-Z]{2})\b",
        ):
            m_url = re.search(url_pat, candidate_url, re.I)
            if m_url:
                tracking_number = m_url.group(1).upper()
                break
        if tracking_number:
            break
        parsed = urlparse(candidate_url)
        qs = parse_qs(parsed.query)
        for k in (
            "trackNumbers", "trackingNumber", "tracking_number", "trackNumber",
            "trackingNo", "tracking-id", "parcelNumber", "barcode", "consignment", "id",
        ):
            if k in qs and qs[k]:
                cand = re.sub(r"[^A-Z0-9]", "", qs[k][0].upper())
                if 8 <= len(cand) <= 32 and any(c.isdigit() for c in cand):
                    tracking_number = cand
                    break
        if tracking_number:
            break

    if not tracking_number:
        body_head = text[:14000]
        tn_patterns = [
            re.compile(r"\btracking\s*(?:id|number|no\.?|#|ref(?:erence)?)\s*(?:is)?\s*[:#]?\s*([A-Z0-9]{8,28})\b", re.I),
            re.compile(r"\byour parcel:\s*(\d{4}\s?\d{4}\s?\d{3}\s?\d{3})\b", re.I),
            re.compile(r"\bshipment number:\s*([A-Z0-9]{10,24})\b", re.I),
            re.compile(r"\bPARCEL NO\.?\s*([A-Z0-9]{12,26})\b", re.I),
            re.compile(r"\*?\btracking\s*no\.?:?\*?\s*[:#]?\s*([A-Z0-9]{8,24})\b", re.I),
            re.compile(r"\b(?:tracking|parcel|consignment)\s*(?:number|no\.?|id|code|reference)?\s*[:#]\s*([A-Z0-9]{8,28})\b", re.I),
            re.compile(r"\b(1Z[0-9A-Z]{16})\b"),
            re.compile(r"\b([A-Z]{2}\d{9}GB)\b"),
            re.compile(r"\b(T00[A-Z0-9]{12,18}|H0[A-Z0-9]{14,18}|HZ[A-Z0-9]{10,20})\b"),
            re.compile(r"\b(JJD\d{14,22})\b"),
            re.compile(r"\b(REL[A-Z0-9]{8,16})\b"),
            re.compile(r"\b(UK\d{10,14})\b"),
            re.compile(r"\b(TBA\d{12,15})\b"),
            re.compile(r"\b(3S[A-Z0-9]{11,15}|[A-Z]{2}\d{9}NL)\b"),
        ]
        for pat in tn_patterns:
            m = pat.search(body_head)
            if m:
                cand = re.sub(r"\s+", "", m.group(1)).upper()
                if any(c.isdigit() for c in cand) and cand.lower() not in ("royalmail", "parcel", "tracking"):
                    tracking_number = cand
                    break

    # Infer carrier from tracking barcode format if still missing
    if not carrier and tracking_number:
        if re.match(r"^(T00|H0|HZ)[A-Z0-9]+$", tracking_number):
            carrier = "Evri"
        elif re.match(r"^[A-Z]{2}\d{9}GB$", tracking_number):
            carrier = "Royal Mail"
        elif re.match(r"^(?:3S[A-Z0-9]{11,15}|[A-Z]{2}\d{9}NL)$", tracking_number):
            carrier = "PostNL"
        elif tracking_number.startswith("JJD"):
            carrier = "InPost"
        elif tracking_number.startswith("REL"):
            carrier = "Relay"
        elif tracking_number.startswith("1Z"):
            carrier = "UPS"
        elif tracking_number.startswith("UK") and len(tracking_number) >= 12:
            carrier = "Amazon Shipping"

    # Carrier inference from body if still missing
    if not carrier:
        body_low = text[:2000].lower()
        for kw, cname in [
            ("royal mail", "Royal Mail"),
            ("evri", "Evri"),
            ("dpd", "DPD"),
            ("amazon shipping", "Amazon Shipping"),
            ("yodel", "Yodel"),
            ("inpost", "InPost"),
            ("parcelforce", "Parcelforce"),
            ("postnl", "PostNL"),
            ("dhl", "DHL"),
            ("fedex", "FedEx"),
            ("ups", "UPS"),
        ]:
            if kw in body_low:
                carrier = cname
                break

    best_url = build_canonical_tracking_url(carrier, tracking_number, best_url)
    return carrier, tracking_number, best_url


RETAILER_ALIASES = {
    "dancewearcentral": "Dancewear Central",
    "muji uk - ryohin keikaku europe ltd": "MUJI",
    "marks and spencer service": "Marks & Spencer",
    "urban outfitters europe": "Urban Outfitters",
    "parfumdreams": "Parfumdreams",
    "arvato parfumdreams": "Parfumdreams",
    "get the label": "Get the Label",
    "lookfantastic": "LOOKFANTASTIC",
    "john lewis & partners": "John Lewis",
    "theoutnet": "THE OUTNET",
    "stanley 1913 uk": "Stanley 1913",
    "pmi ww brands uk limited": "Stanley 1913",
    "pmi ww brands uk": "Stanley 1913",
    "cotton on uk (pty) limited": "Cotton On",
    "cotton on uk": "Cotton On",
}


def _normalize_retailer_display(name: str) -> str:
    low = " ".join(name.split()).lower()
    return RETAILER_ALIASES.get(low, name)


def _extract_retailer(display_name: str, from_domain: str, subject: str, text: str, carrier: str | None) -> str:
    # If email is from a carrier, try extracting the merchant name from subject/body ("parcel from X", "your Arvato X parcel")
    if _match_domain_map(from_domain, CARRIER_DOMAINS):
        patterns = [
            re.compile(r"\b(?:parcel|package)\s+from\s+([A-Za-z0-9 &.'()-]{2,45}?)(?:\s+(?:is on its way|is due to be delivered|has shipped|has been delivered|was delivered|will be|is with|is out for delivery|arriving))", re.I),
            re.compile(r"\bwe\s+have\s+your\s+parcel\s+from\s+([A-Za-z0-9 &.'()-]{2,45}?)(?:\s+and\b|[.!,\n]|$)", re.I),
            re.compile(r"\bhas\s+delivered\s+your\s+([A-Za-z0-9 &.'()-]{2,45}?)\s+parcel\b", re.I),
            re.compile(r"\bwe['’]?ve\s+received\s+your\s+parcel\s+from\s+([A-Za-z0-9 &.'()-]{2,45}?)(?:\.|!|\n|Delivery|$)", re.I),
            re.compile(r"\bwe['’]?ve got your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+parcel\b", re.I),
            re.compile(r"\bwe['’]?ve delivered your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+parcel\b", re.I),
            re.compile(r"\bwe['’]?re expecting your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+parcel\b", re.I),
            re.compile(r"\byour\s+([A-Za-z0-9 &.'()-]{2,45}?)\s+(?:parcel|order)\s+(?:is with|is out for delivery|is due to be delivered|is scheduled for delivery|is scheduled to arrive|is being sent to|will be delivered by|will be out for delivery|has been delivered|was delivered|is on its way)\b", re.I),
            re.compile(r"\benjoy your\s+([A-Za-z0-9 &.'()-]{2,45}?)\s+(?:order|parcel)\b", re.I),
            re.compile(r"\bdeliver(?:ing)? your\s+([A-Za-z0-9 &.'()-]{2,40}?)\s+(?:parcel|order)\b", re.I),
        ]
        generic_carrier_words = {
            "royal mail", "evri", "dpd", "relay", "dhl", "ups", "fedex", "yodel", "inpost",
            "parcel", "delivery", "courier", "new", "upcoming", "recent", "next", "latest", "online",
        }
        for scope in (subject, text[:900]):
            for pat in patterns:
                m = pat.search(scope)
                if m:
                    name = m.group(1).strip(" .:-")
                    name = re.sub(r"^Arvato\s+", "", name, flags=re.I)
                    if name.lower() not in generic_carrier_words:
                        return _normalize_retailer_display(name)
        return carrier or display_name or from_domain

    known = _match_domain_map(from_domain, KNOWN_RETAILER_DOMAINS)
    if known:
        return _normalize_retailer_display(str(known))

    if display_name:
        cleaned = re.sub(r"\b(orders?|customer care|customer service|support|notifications?|no-?reply|team|updates?)\b", "", display_name, flags=re.I)
        cleaned = " ".join(cleaned.replace(".co.uk", "").replace(".com", "").split()).strip(" -|:")
        if len(cleaned) >= 2:
            return _normalize_retailer_display(cleaned)

    if from_domain:
        parts = [p for p in from_domain.split(".") if p not in ("mail", "email", "news", "parcel", "orders", "care", "shop", "info", "com", "co", "uk", "net", "org")]
        if parts:
            return _normalize_retailer_display(parts[0].capitalize())

    return "Store"


def _extract_total(text: str) -> str | None:
    patterns = [
        re.compile(r"\b(?:order\s+total|total\s+paid|total)\s*[:\-]?\s*([£$€]\s?\d+(?:,\d{3})*(?:\.\d{2})?)", re.I),
        re.compile(r"\b([£$€]\d+(?:,\d{3})*\.\d{2})\b"),
    ]
    for pat in patterns:
        m = pat.search(text[:2500])
        if m:
            return m.group(1).replace(" ", "")
    return None


def _extract_eta(subject: str, text: str, status: str) -> str | None:
    if status == "delivered":
        return None
    head = subject + "\n" + text[:800]
    m_win = re.search(
        r"\bscheduled to arrive today between\s+(\d{1,2}:\d{2}\s*[AP]M)\s*(?:and|-|–)\s*(\d{1,2}:\d{2}\s*[AP]M)\b",
        head,
        re.I,
    )
    if m_win:
        return f"Today, {m_win.group(1)}–{m_win.group(2)}"
    if re.search(r"\bdue to be delivered today\b|\barriving today\b|\bscheduled (?:for delivery|to arrive) today\b", head, re.I):
        return "Today"
    if re.search(r"\bdelivery of your package tomorrow\b|\barriving tomorrow\b", text[:800], re.I):
        return "Tomorrow"
    m = re.search(
        r"\b(?:expected|estimated)\s+delivery(?:\s+date)?\s*[:\-]?\s*([A-Za-z0-9 ,/-]{4,30})",
        text[:2000],
        re.I,
    )
    if m:
        val = m.group(1).split(".")[0].strip()
        if not re.search(r"can be found|end of this email|see below", val, re.I) and len(val) >= 4:
            return val[:32]
    return None


def _is_junk_title(cand: str) -> bool:
    s = cand.strip()
    if len(s) < 4:
        return True
    if re.match(r"^[-_=*~•.\s]+$", s):
        return True
    if re.match(r"^<?https?://", s, re.I):
        return True
    if re.match(r"^[£$€]\s?\d+(?:,\d{3})*(?:[.,]\d+)?$", s):
        return True
    if s.endswith(":"):
        return True
    low = s.lower()
    if low in (
        "payment method", "in progress", "shipping information", "view order",
        "order details", "order summary", "order total", "order confirmation",
        "no image", "product image", "get the offer", "privacy | terms", "(bundle)",
    ):
        return True
    if re.match(r"^(?:order\s+(?:confirmation|number)|bundle item \d+)\b", low):
        return True
    return False


class _HTMLTokenStream(HTMLParser):
    """Emit sequential ('img', src, alt, width, height) and ('text', line) tokens."""

    BLOCK_TAGS = {"p", "div", "br", "tr", "td", "th", "li", "h1", "h2", "h3", "h4", "section", "article", "table"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self.tokens: list[tuple] = []
        self._buf: list[str] = []

    def _flush(self) -> None:
        s = " ".join("".join(self._buf).split()).strip()
        if s:
            self.tokens.append(("text", s))
        self._buf = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t in ("style", "script", "head", "noscript", "title"):
            self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return
        if t in self.BLOCK_TAGS:
            self._flush()
        if t == "img":
            self._flush()
            d = dict(attrs)
            src = (d.get("src") or "").strip()
            if src:
                self.tokens.append(
                    ("img", src, (d.get("alt") or "").strip(), (d.get("width") or "").strip(), (d.get("height") or "").strip())
                )

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("style", "script", "head", "noscript", "title"):
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return
        if self._skip_depth > 0:
            return
        if t in self.BLOCK_TAGS:
            self._flush()

    def handle_data(self, data: str) -> None:
        if self._skip_depth > 0:
            return
        self._buf.append(data)


_IMG_REJECT_TOKENS = (
    "pixel", "/open/", "open?", "beacon", "awstrack", "tracking-image", "parcellab", "versand-status",
    "zip=", "postcode", "email=", "trackingno=", "unsubscribe",
    "logo", "icon", "badge", "spacer", "banner", "header", "footer", "social",
    "facebook", "instagram", "twitter", "tiktok", "youtube", "pinterest", "linkedin", "spotify",
    "trustpilot", "paypal", "visa", "mastercard", "amex", "klarna", "cetelem", "payment-method",
    "shop_logo", "themes_support/notifications", "app-store", "google-play", "add-to-wallet", "btn-",
    "progress", "step_0", "new-arrivals", "tile-", "personalpicks", "crm/email/images/",
    "care-quality", "nhs-logo", "legit-script", "reg-pharmacy", "gmc.png", "1x1", ".gif",
)

_ALT_REJECT_TOKENS = (
    "logo", "icon", "badge", "banner", "header", "footer", "instagram", "facebook", "twitter",
    "tiktok", "youtube", "pinterest", "linkedin", "spotify", "trustpilot", "visa", "mastercard",
    "paypal", "cetelem", "creation", "processing", "delivered", "thank you", "add the pass",
    "personalized", "recommended", "new arrivals", "follow us",
    "refer a friend", "voucher", "offer", "shipping bag", "email header",
)

_ITEM_UPSELL_STOPS = (
    "personalized picks", "you may also like", "recommended for you",
    "customers also bought", "follow us", "no longer want to receive", "unsubscribe",
    "refer a friend", "share £", "get the offer", "privacy | terms",
)

_ITEM_SUMMARY_STOPS = (
    "subtotal", "payment method", "shipping address", "billing address",
    "order summary", "application details",
)

_SKIP_ITEM_LINE_PREFIXES = (
    "pickup contact", "to:", "from:", "message:", "delivery address", "my offers:",
    "save up to", "style no", "article number", "coupon applied", "estimated arrival",
    "pickup date", "check-in window", "monthly payments", "payment plan", "12 months",
    "prices do not", "your gift card details", "view order", "view your order",
    "track order", "visit our store", "shipping method", "order confirmation", "order number:",
    "give friends money off", "no image", "share £", "get the offer", "privacy |",
    "rapanui shipped via", "change address",
)

_PRICE_RE = re.compile(
    r"(?:([£$€])\s?(\d+(?:,\d{3})*(?:\.\d{2})?)|(\d+(?:,\d{3})*(?:\.\d{2}))\s?(£|\$|€|GBP|EUR|USD))",
    re.I,
)
_QTY_RE = re.compile(
    r"(?:[×x]\s*(\d+)\b|\bqty\s*[:#]?\s*(\d+)(?:\.\d+)?\b|\bquantity\s*[:#]?\s*(\d+)(?:\.\d+)?\b|"
    r"\bamount\s*[:#]?\s*(\d+)\b|\bstück\s*[:#]?\s*(\d+)\b|\b(\d+)\s*stk\b)",
    re.I,
)


def _parse_dim(val: str) -> tuple[int | None, bool]:
    low = (val or "").strip().lower()
    if "%" in low:
        return None, True
    m = re.match(r"^(\d+)(?:px)?$", low)
    return (int(m.group(1)), False) if m else (None, False)


def _sanitize_product_image_url(src: str, alt: str, w: str, h: str) -> str | None:
    if not src:
        return None
    url = src.strip()
    if url.startswith("http://images.allsaints.com/"):
        url = "https://" + url[len("http://") :]
    if not url.startswith("https://") or len(url) > 500:
        return None
    low = url.lower()
    alt_low = (alt or "").lower()
    if any(tok in low for tok in _IMG_REJECT_TOKENS):
        return None
    if any(tok in alt_low for tok in _ALT_REJECT_TOKENS):
        return None
    w_px, w_pct = _parse_dim(w)
    h_px, h_pct = _parse_dim(h)
    if w_pct or h_pct:
        return None
    if (w_px is not None and (w_px <= 28 or w_px >= 450)) or (h_px is not None and h_px <= 28):
        return None
    if "boots.scene7.com/is/image/" in low:
        url = re.sub(r"wid=\d+", "wid=180", url)
        url = re.sub(r"hei=\d+", "hei=180", url)
    return url


def _normalize_price(raw_line: str) -> str | None:
    m = _PRICE_RE.search(raw_line or "")
    if not m:
        return None
    if m.group(1) and m.group(2):
        return f"{m.group(1)}{m.group(2)}"[:20]
    sym = {"GBP": "£", "EUR": "€", "USD": "$"}.get((m.group(4) or "").upper(), m.group(4))
    return f"{sym}{m.group(3)}"[:20]


def _extract_qty(raw_line: str) -> int | None:
    m = _QTY_RE.search(raw_line or "")
    if not m:
        return None
    for grp in m.groups():
        if grp:
            val = int(grp)
            if 1 <= val <= 99:
                return val
    return None


def _is_ignored_item_token(tok: str) -> bool:
    low = tok.lower().strip()
    if not low or "@" in tok:
        return True
    if low in ("item", "qty", "price", "product title", "order details", "shipped items"):
        return True
    return any(low.startswith(p) for p in _SKIP_ITEM_LINE_PREFIXES)


def _extract_items_from_text_lines(lines: list[str]) -> list[dict]:
    items: list[dict] = []
    in_section = False
    in_vat_table = False
    has_bundle_parent = False
    i = 0
    while i < len(lines) and len(items) < 12:
        ln = lines[i].strip()
        low = ln.lower()
        if any(st in low for st in _ITEM_UPSELL_STOPS):
            break
        if re.match(r"^(order\s+(?:details|summary)|items?\s+ordered|your\s+items?|shipped\s+items?)$", low):
            in_section = True
            i += 1
            continue
        if (in_section or in_vat_table) and any(
            low.startswith(s) for s in ("subtotal", "discount", "shipping method", "shipping:", "payment method", "got a question")
        ):
            if items:
                break

        # Detect Rapanui / Teemill style VAT table headers: Item / Price / VAT / ... / Quantity / Total
        if low == "item":
            hdr_window = [lines[j].strip().lower() for j in range(i + 1, min(len(lines), i + 7))]
            if "price" in hdr_window and ("quantity" in hdr_window or "total" in hdr_window):
                in_vat_table = True
                while i + 1 < len(lines) and lines[i + 1].strip().lower() in ("price", "vat", "vat rate", "quantity", "total"):
                    i += 1
                i += 1
                continue

        if in_vat_table:
            if low == "subtotal" or low.startswith(("subtotal", "shipping", "discount")):
                break
            if re.match(r"^bundle item \d+\b", low):
                i += 1
                continue
            if re.match(r"^(?:size|colour|color)\s*:", low) and has_bundle_parent and items:
                if not items[-1].get("variant"):
                    items[-1]["variant"] = sanitize_privacy(ln)[:70]
                i += 1
                continue
            if _normalize_price(ln) or re.fullmatch(r"\d+%|\d{1,2}", ln) or low == "(bundle)":
                i += 1
                continue
            # Candidate product row inside VAT table
            cand_name = sanitize_privacy(ln)
            if not _is_junk_title(cand_name) and not _is_ignored_item_token(cand_name):
                is_bundle = i + 1 < len(lines) and lines[i + 1].strip().lower() == "(bundle)"
                if has_bundle_parent and i + 2 < len(lines) and any(
                    lines[k].strip().lower().startswith("bundle item ") for k in range(i + 1, min(len(lines), i + 4))
                ):
                    # Skip sub-item name inside bundle; capture variant if missing on parent
                    if not items[-1].get("variant") and re.match(r"^(?:size|colour|color)\s*:", lines[i + 1].strip(), re.I):
                        items[-1]["variant"] = sanitize_privacy(lines[i + 1].strip())[:70]
                    i += 1
                    continue
                j = i + 1
                row_prices: list[str] = []
                row_qty = 1
                row_variant: str | None = None
                while j < len(lines) and j < i + 9:
                    nxt = lines[j].strip()
                    nlow = nxt.lower()
                    if nlow.startswith(("subtotal", "discount", "shipping", "bundle item ")):
                        break
                    if nlow == "(bundle)":
                        j += 1
                        continue
                    if re.match(r"^(?:size|colour|color)\s*:", nlow):
                        row_variant = sanitize_privacy(nxt)[:70]
                        j += 1
                        continue
                    p = _normalize_price(nxt)
                    if p:
                        row_prices.append(p)
                        j += 1
                        continue
                    if re.fullmatch(r"\d+%", nxt):
                        j += 1
                        continue
                    if re.fullmatch(r"\d{1,2}", nxt):
                        row_qty = int(nxt)
                        j += 1
                        continue
                    break
                if row_prices:
                    if is_bundle:
                        has_bundle_parent = True
                    items.append({
                        "name": cand_name[:140],
                        "qty": row_qty,
                        "variant": row_variant,
                        "price": row_prices[-1],
                        "image_url": None,
                    })
                    i = j
                    continue

        m_mult = re.match(r"^(.{4,120}?)\s*[×x]\s*(\d{1,2})\b$", ln)
        if m_mult:
            name = sanitize_privacy(m_mult.group(1))
            if not _is_junk_title(name) and not _is_ignored_item_token(name):
                price = None
                variants: list[str] = []
                for j in range(i + 1, min(len(lines), i + 4)):
                    nxt = lines[j].strip()
                    p = _normalize_price(nxt)
                    if p and not price:
                        price = p
                    elif re.match(r"^(?:size|colour|color)\s*:", nxt, re.I):
                        variants.append(sanitize_privacy(nxt))
                items.append({
                    "name": name[:140],
                    "qty": int(m_mult.group(2)),
                    "variant": " · ".join(v for v in variants if v)[:70] or None,
                    "price": price,
                    "image_url": None,
                })
                i += 1
                continue

        if in_section and re.fullmatch(r"\d{1,2}", ln) and i + 1 < len(lines):
            qty_val = int(ln)
            cand_name = sanitize_privacy(lines[i + 1].strip())
            cand_price = _normalize_price(lines[i + 2].strip()) if i + 2 < len(lines) else None
            if 1 <= qty_val <= 99 and not _is_junk_title(cand_name) and not _is_ignored_item_token(cand_name) and cand_price:
                items.append({
                    "name": cand_name[:140],
                    "qty": qty_val,
                    "variant": None,
                    "price": cand_price,
                    "image_url": None,
                })
                i += 3
                continue
        i += 1
    return items


def extract_items_and_images(html_body: str, text: str, from_domain: str) -> tuple[list[dict], str | None]:
    """Extract ordered item details and safe HTTPS product thumbnails from retailer confirmations."""
    if _match_domain_map(from_domain, CARRIER_DOMAINS):
        return [], None

    items: list[dict] = []
    if html_body:
        ts = _HTMLTokenStream()
        try:
            ts.feed(re.sub(r"<!--.*?-->", " ", html_body, flags=re.S))
            ts._flush()
        except Exception:
            ts.tokens = []

        tokens = ts.tokens
        idx = 0
        while idx < len(tokens) and len(items) < 12:
            tok = tokens[idx]
            if tok[0] == "text":
                t_low = tok[1].lower()
                if any(st in t_low for st in _ITEM_UPSELL_STOPS):
                    break
                if items and any(st in t_low for st in _ITEM_SUMMARY_STOPS):
                    break
                idx += 1
                continue

            _, src, alt, w, h = tok
            alt_low = alt.lower()
            if any(st in alt_low for st in ("personalized-picks", "recommended", "new arrivals", "follow us")):
                break

            img_url = _sanitize_product_image_url(src, alt, w, h)
            if not img_url:
                idx += 1
                continue

            window_texts: list[str] = []
            j = idx + 1
            while j < len(tokens) and len(window_texts) < 7:
                nt = tokens[j]
                if nt[0] == "img":
                    break
                n_low = nt[1].lower()
                if any(st in n_low for st in _ITEM_UPSELL_STOPS):
                    break
                if items and any(st in n_low for st in _ITEM_SUMMARY_STOPS):
                    break
                window_texts.append(nt[1])
                j += 1

            combined_win = "\n".join(window_texts)
            has_price = _PRICE_RE.search(combined_win) is not None
            has_qty = _QTY_RE.search(combined_win) is not None
            has_var = re.search(r"\b(?:size|colour|color)\s*:", combined_win, re.I) is not None
            alt_ok = alt_low in ("product", "product image") or (
                len(alt) >= 8 and any(w0 in combined_win.lower() for w0 in alt_low.split()[:2] if len(w0) >= 3)
            )
            is_apple_item = "store.storeimages.cdn-apple.com" in img_url.lower()
            if not (has_price or has_qty or has_var or alt_ok or is_apple_item):
                idx += 1
                continue

            name_parts: list[str] = []
            variants: list[str] = []
            price_val: str | None = None
            qty_val: int | None = None

            for raw_t in window_texts:
                if _is_ignored_item_token(raw_t):
                    continue
                cleaned = sanitize_privacy(raw_t)
                if not cleaned or cleaned in ("£", "$", "€", "/"):
                    continue
                if cleaned.lower().startswith("total:"):
                    price_val = price_val or _normalize_price(cleaned)
                    continue
                if cleaned.lower().startswith("price:"):
                    price_val = price_val or _normalize_price(cleaned)
                    continue
                q_found = _extract_qty(cleaned)
                if q_found is not None:
                    qty_val = qty_val or q_found
                    # Strip qty suffix if part of product line (e.g. "Coffee Kaftan × 1")
                    stripped_q = re.sub(r"\s*[×x]\s*\d+\b.*$", "", cleaned).strip()
                    if stripped_q and not re.match(r"^(?:qty|quantity|amount|stück)\b", cleaned, re.I):
                        if not name_parts:
                            name_parts.append(stripped_q)
                    continue
                if re.match(r"^(?:size|colour|color)\s*:", cleaned, re.I):
                    variants.append(cleaned)
                    continue
                p_found = _normalize_price(cleaned)
                if p_found and len(cleaned) <= 22:
                    price_val = price_val or p_found
                    continue
                if not name_parts:
                    name_parts.append(cleaned)
                elif len(name_parts) == 1 and len(name_parts[0]) <= 28 and not variants and not price_val and len(cleaned) > 6:
                    # Combine brand/line header with item title (e.g. "Nike Pre-Game Fleece" + "Women's ... Shorts")
                    name_parts.append(cleaned)
                elif len(variants) < 2 and len(cleaned) <= 40 and not _is_junk_title(cleaned):
                    variants.append(cleaned)

            item_name = " — ".join(name_parts) if len(name_parts) == 2 and name_parts[0] != name_parts[1] else (name_parts[0] if name_parts else "")
            item_name = sanitize_privacy(re.sub(r"\s*[×x]\s*\d+$", "", item_name).strip())
            if item_name and not _is_junk_title(item_name):
                items.append({
                    "name": item_name[:140],
                    "qty": qty_val or 1,
                    "variant": " · ".join(variants)[:70] or None,
                    "price": price_val,
                    "image_url": img_url,
                })
            idx = j if j > idx else idx + 1

    if not items and text:
        items = _extract_items_from_text_lines([ln.strip() for ln in text.splitlines() if ln.strip()])

    deduped: list[dict] = []
    seen_names: set[str] = set()
    for it in items:
        key = re.sub(r"[^a-z0-9]", "", it["name"].lower())
        if not key or key in seen_names:
            continue
        seen_names.add(key)
        deduped.append({
            "name": it["name"][:140],
            "qty": int(it.get("qty") or 1),
            "variant": it["variant"][:70] if it.get("variant") else None,
            "price": it["price"][:24] if it.get("price") else None,
            "image_url": it.get("image_url"),
        })
        if len(deduped) >= 12:
            break

    primary_image = next((it["image_url"] for it in deduped if it.get("image_url")), None)
    return deduped, primary_image


def _extract_title(retailer: str, subject: str, text: str, order_number: str | None, items: list[dict] | None = None) -> str:
    if items:
        if len(items) == 1:
            return items[0]["name"][:140]
        return f"{items[0]['name'][:120]} (+{len(items) - 1} more)"

    # Look for explicit item lines in text
    skip_phrases = (
        "product", "item", "qty", "quantity", "price", "saving", "subtotal", "shipping",
        "delivery", "total", "order number", "view in browser", "thank you", "thanks for",
        "privacy", "help", "unsubscribe", "estimated", "tracking", "status", "hi ", "hello ",
        "order date", "payment ",
    )
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    for idx, ln in enumerate(lines[:60]):
        if re.match(r"^(items?\s+ordered|your\s+items?|order\s+summary|in\s+this\s+shipment)$", ln, re.I):
            for nxt in lines[idx + 1 : idx + 6]:
                low = nxt.lower()
                cleaned = sanitize_privacy(nxt)
                if not _is_junk_title(cleaned) and not any(low.startswith(p) for p in skip_phrases):
                    return cleaned[:140]

    # Look for "ProductName x 1" or "1 x ProductName"
    for ln in lines[:50]:
        m = re.match(r"^(?:\d+\s*[x×]\s*)([A-Za-z0-9].{5,90})$", ln)
        if m:
            cand = sanitize_privacy(m.group(1).strip())
            if not _is_junk_title(cand) and not any(cand.lower().startswith(p) for p in skip_phrases):
                return cand[:140]

    # Clean fallback from subject
    subj_clean = sanitize_privacy(subject)
    subj_clean = re.sub(r"^(re|fwd):\s*", "", subj_clean, flags=re.I).strip()
    if subj_clean and not _is_junk_title(subj_clean) and len(subj_clean) >= 6:
        return subj_clean[:140]
    if order_number:
        return f"{retailer} order #{order_number}"
    return f"{retailer} parcel"


@dataclass
class ParsedEmailEvent:
    message_id: str
    thread_id: str
    account: str
    retailer: str
    order_number: str | None
    title: str
    status: str
    carrier: str | None
    tracking_number: str | None
    tracking_url: str | None
    event_dt: datetime
    estimated_delivery: str | None
    total_amount: str | None
    last_subject: str
    image_url: str | None = None
    items: list[dict] = field(default_factory=list)


def parse_order_email(
    *,
    account: str,
    message_id: str,
    thread_id: str,
    from_header: str,
    subject: str,
    date_header: str | None,
    internal_ms: str | int | None = None,
    plain_body: str = "",
    html_body: str = "",
) -> ParsedEmailEvent | None:
    """Parse an email into a minimal privacy-safe ParsedEmailEvent, or None if noise."""
    display_name, from_addr, from_domain = _domain_from_email(from_header)
    own_emails = USER_EMAILS | get_all_user_emails() | ({account.lower()} if account else set())
    if not from_addr or from_addr in own_emails:
        return None
    if _match_domain_map(from_domain, FOOD_DELIVERY_DOMAINS):
        return None
    if _match_domain_map(from_domain, PAYMENT_WRAPPER_DOMAINS):
        return None
    if "mailer-daemon" in from_addr or from_addr.startswith("postmaster@"):
        return None

    subject_clean = " ".join((subject or "").split())
    if not subject_clean:
        return None
    if any(pat.search(subject_clean) for pat in NOISE_SUBJECT_PATTERNS):
        return None
    is_delivered_subj = bool(re.search(r"\b(?:has been|was)\s+delivered\b", subject_clean, re.I))
    if not is_delivered_subj and SURVEY_SUBJECT_PATTERN.search(subject_clean):
        return None

    html_text, html_links = html_to_text_and_links(html_body) if html_body else ("", [])
    plain_text = (plain_body or "").strip()
    plain_links: list[tuple[str, str]] = []
    effective_html = html_body
    if plain_text and ("<!doctype" in plain_text.lower() or "<html" in plain_text.lower()):
        p_html_text, p_html_links = html_to_text_and_links(plain_text)
        html_links.extend(p_html_links)
        if p_html_text and len(p_html_text) > len(html_text):
            html_text = p_html_text
        if not effective_html:
            effective_html = plain_text
        plain_text = p_html_text
    elif plain_text:
        plain_links = extract_plain_links(plain_text)

    if html_text and (not plain_text or len(html_text) > len(plain_text) * 1.15 or len(plain_text) < 200):
        text = html_text
    else:
        text = plain_text or html_text

    search_text = (
        f"{html_text}\n{plain_text}"
        if (html_text and plain_text and html_text != plain_text)
        else (text or plain_text or html_text)
    )

    if any(pat.search(search_text[:3000]) for pat in NOISE_BODY_PATTERNS):
        return None

    status, confidence = _detect_status(subject_clean, text)
    if not status or confidence < 3:
        return None

    links = list(html_links) + plain_links + extract_plain_links(search_text)
    carrier, tracking_number, tracking_url = _extract_tracking(subject_clean, search_text, links, from_domain)
    order_number = _extract_order_number(subject_clean, search_text)

    # Require concrete order/shipping signal if confidence == 3
    if confidence == 3 and not order_number and not tracking_number and not tracking_url:
        return None

    retailer = _extract_retailer(display_name, from_domain, subject_clean, search_text, carrier)
    event_dt = parse_email_datetime(date_header, internal_ms)
    estimated_delivery = _extract_eta(subject_clean, search_text, status)
    total_amount = _extract_total(search_text)
    items, image_url = extract_items_and_images(effective_html, text, from_domain)
    title = _extract_title(retailer, subject_clean, text, order_number, items=items)

    return ParsedEmailEvent(
        message_id=message_id,
        thread_id=thread_id or message_id,
        account=account,
        retailer=retailer[:80],
        order_number=order_number[:64] if order_number else None,
        title=title[:180],
        status=status,
        carrier=carrier,
        tracking_number=tracking_number,
        tracking_url=tracking_url,
        event_dt=event_dt,
        estimated_delivery=estimated_delivery,
        total_amount=total_amount,
        last_subject=sanitize_privacy(subject_clean)[:180],
        image_url=image_url,
        items=items,
    )
