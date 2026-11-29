"""Merge multi-email order lifecycles (ordered -> shipped -> out_for_delivery -> delivered)."""

from __future__ import annotations

import hashlib
import json
import re
from datetime import date, datetime, timedelta, timezone
from typing import Iterable

from .email_parser import CARRIER_DOMAINS, ParsedEmailEvent, build_canonical_tracking_url

CARRIER_NAMES = set(CARRIER_DOMAINS.values())

GENERIC_3PL_NAMES = {
    "frosts group",
    "green fulfilment",
    "advanced supply chain group",
    "advanced supply chain group ltd",
    "arvato",
    "arvato uk",
    "fulfiller",
}

GENERIC_TITLE_PHRASES = (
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
)

STATUS_RANK = {
    "ordered": 1,
    "shipped": 2,
    "out_for_delivery": 3,
    "delivered": 4,
    "cancelled": 5,
    "returned": 5,
}


def _norm_retailer(name: str) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "", (name or "").lower())
    for suffix in ("ltd", "limited", "uk", "inc", "llc", "co", "group"):
        if cleaned.endswith(suffix) and len(cleaned) > len(suffix) + 2:
            cleaned = cleaned[: -len(suffix)]
    return cleaned


def _norm_token(val: str | None) -> str:
    if not val:
        return ""
    return re.sub(r"[^a-z0-9]", "", val.lower())


def _is_evri_business_ref(trk: str | None) -> bool:
    norm = _norm_token(trk)
    return bool(re.fullmatch(r"\d{7,9}", norm))


def _is_cross_border_tracking(trk: str | None) -> bool:
    norm = (trk or "").strip().upper()
    if not norm:
        return False
    return bool(
        re.fullmatch(
            r"(?:4PX[A-Z0-9]{10,}|WNB[A-Z0-9]{10,}|YT\d{14,20}|LP\d{12,18}|YW[A-Z0-9]{10,}|[A-Z0-9]{12,24}CN)",
            norm,
        )
    )


def _same_order_suffix(ord_a: str | None, ord_b: str | None) -> bool:
    a = _norm_token(ord_a)
    b = _norm_token(ord_b)
    if not a or not b:
        return False
    if a == b:
        return True
    da = re.search(r"(\d{5,})$", a)
    db = re.search(r"(\d{5,})$", b)
    if not da or not db:
        return False
    sa, sb = da.group(1), db.group(1)
    shorter = min(len(sa), len(sb))
    return shorter >= 5 and (sa.endswith(sb) or sb.endswith(sa))


def _is_generic_retailer(name: str) -> bool:
    low = (name or "").strip().lower()
    return name in CARRIER_NAMES or name in ("Store", "Parcel") or low in GENERIC_3PL_NAMES


def _better_title(current: str, candidate: str) -> str:
    if not current:
        return candidate
    if not candidate:
        return current
    cur_gen = any(w in current.lower() for w in GENERIC_TITLE_PHRASES)
    cand_gen = any(w in candidate.lower() for w in GENERIC_TITLE_PHRASES)
    if cur_gen and not cand_gen:
        return candidate
    if not cur_gen and cand_gen:
        return current
    return candidate if len(candidate) > len(current) and len(current) < 25 else current


def _merge_items(existing: list[dict], incoming: list[dict]) -> list[dict]:
    """Union unique items by normalized name, preserving richer metadata and thumbnails."""
    by_key: dict[str, dict] = {}
    ordered_keys: list[str] = []

    for src in (existing or []) + (incoming or []):
        if not isinstance(src, dict):
            continue
        name = (src.get("name") or "").strip()
        if not name:
            continue
        key = _norm_token(name)
        if not key:
            continue
        if key not in by_key:
            by_key[key] = {
                "name": name[:140],
                "qty": int(src.get("qty") or 1),
                "variant": src.get("variant"),
                "price": src.get("price"),
                "image_url": src.get("image_url"),
            }
            ordered_keys.append(key)
        else:
            cur = by_key[key]
            if not cur.get("image_url") and src.get("image_url"):
                cur["image_url"] = src["image_url"]
            if not cur.get("variant") and src.get("variant"):
                cur["variant"] = src["variant"]
            if not cur.get("price") and src.get("price"):
                cur["price"] = src["price"]
            if int(src.get("qty") or 1) > int(cur.get("qty") or 1):
                cur["qty"] = int(src["qty"])
        if len(ordered_keys) >= 12:
            break

    return [by_key[k] for k in ordered_keys]


def _title_from_items(items: list[dict]) -> str | None:
    if not items:
        return None
    first_name = (items[0].get("name") or "").strip()
    if not first_name:
        return None
    if len(items) == 1:
        return first_name[:140]
    return f"{first_name[:120]} (+{len(items) - 1} more)"


def _prefer_tracking_url(current_url: str | None, candidate_url: str | None, current_trk: str | None) -> str | None:
    if not candidate_url:
        return current_url
    if not current_url:
        return candidate_url
    deep_tokens = (
        "dpd.co.uk/d/", "ryml.me/?", "del.dhl.com/", "evri.com/track/parcel/",
        "royalmail.com/track-your-item#/tracking-results/", "track.dhlecommerce.co.uk/?con=", "track.amazon.",
    )
    cur_low = current_url.lower()
    cand_low = candidate_url.lower()
    cur_deep = any(t in cur_low for t in deep_tokens)
    cand_deep = any(t in cand_low for t in deep_tokens)
    if _is_evri_business_ref(current_trk) or "business.evri.com" in cur_low:
        return candidate_url
    if cand_deep and not cur_deep:
        return candidate_url
    if "track" in cand_low and "track" not in cur_low and not cur_deep:
        return candidate_url
    return current_url


def _absorb_group(primary: dict, secondary: dict) -> None:
    """Merge a secondary matched order group into the primary group."""
    if primary is secondary:
        return

    sec_msgs = secondary.get("_seen_msgs") or set()
    primary["_seen_msgs"].update(sec_msgs)
    primary["email_count"] = max(len(primary["_seen_msgs"]), primary["email_count"] + secondary.get("email_count", 0))

    if _is_generic_retailer(primary["retailer"]) and not _is_generic_retailer(secondary["retailer"]):
        primary["retailer"] = secondary["retailer"]
    if not primary["order_number"] and secondary.get("order_number"):
        primary["order_number"] = secondary["order_number"]

    primary["_items"] = _merge_items(primary.get("_items", []), secondary.get("_items", []))
    if not primary.get("image_url") and secondary.get("image_url"):
        primary["image_url"] = secondary["image_url"]
    if primary["_items"]:
        primary["title"] = _title_from_items(primary["_items"]) or primary["title"]
    else:
        primary["title"] = _better_title(primary["title"], secondary.get("title", ""))

    cur_rank = STATUS_RANK.get(primary["status"], 0)
    sec_rank = STATUS_RANK.get(secondary["status"], 0)
    if sec_rank > cur_rank:
        primary["status"] = secondary["status"]
    if primary["status"] == "delivered":
        if secondary.get("delivered_date") and (
            not primary.get("delivered_date") or secondary["delivered_date"] > primary["delivered_date"]
        ):
            primary["delivered_date"] = secondary["delivered_date"]
        primary["estimated_delivery"] = None
    elif not primary.get("estimated_delivery") and secondary.get("estimated_delivery"):
        primary["estimated_delivery"] = secondary["estimated_delivery"]

    sec_trk = secondary.get("tracking_number")
    upgrade_relay = (
        not primary.get("carrier")
        and secondary.get("carrier") == "Relay"
        and bool(sec_trk)
        and _is_cross_border_tracking(primary.get("tracking_number"))
    )
    if (not primary.get("carrier") and secondary.get("carrier")) or upgrade_relay:
        primary["carrier"] = secondary["carrier"]
    if sec_trk and (
        not primary.get("tracking_number")
        or (_is_evri_business_ref(primary.get("tracking_number")) and not _is_evri_business_ref(sec_trk))
        or upgrade_relay
    ):
        primary["tracking_number"] = sec_trk
    if secondary.get("tracking_url"):
        if upgrade_relay:
            primary["tracking_url"] = secondary["tracking_url"]
        else:
            primary["tracking_url"] = _prefer_tracking_url(
                primary.get("tracking_url"), secondary["tracking_url"], primary.get("tracking_number")
            )
    if not primary.get("total_amount") and secondary.get("total_amount"):
        primary["total_amount"] = secondary["total_amount"]

    if secondary["order_date"] < primary["order_date"]:
        primary["order_date"] = secondary["order_date"]
    if secondary["_last_dt"] >= primary["_last_dt"]:
        primary["_last_dt"] = secondary["_last_dt"]
        primary["last_update_date"] = secondary["last_update_date"]
        primary["last_subject"] = secondary["last_subject"]


def merge_events(events: Iterable[ParsedEmailEvent], now_dt: datetime | None = None) -> list[dict]:
    """Group and merge parsed order/carrier emails into unified order records."""
    ref_now = now_dt or datetime.now(timezone.utc)
    sorted_events = sorted(events, key=lambda e: e.event_dt)
    groups: list[dict] = []

    by_order_key: dict[tuple[str, str, str], dict] = {}
    by_tracking: dict[str, dict] = {}
    by_thread: dict[tuple[str, str], dict] = {}

    for ev in sorted_events:
        norm_ret = _norm_retailer(ev.retailer)
        norm_ord = _norm_token(ev.order_number)
        norm_trk = _norm_token(ev.tracking_number)

        matches: list[dict] = []

        def _add_match(candidate: dict | None) -> None:
            if candidate is not None and candidate not in matches:
                matches.append(candidate)

        if norm_trk and len(norm_trk) >= 8 and norm_trk in by_tracking:
            _add_match(by_tracking[norm_trk])
        if norm_ord and (ev.account, norm_ret, norm_ord) in by_order_key:
            _add_match(by_order_key[(ev.account, norm_ret, norm_ord)])
        if norm_ord:
            for g in groups:
                if g["account"] == ev.account and _norm_token(g["order_number"]) == norm_ord:
                    _add_match(g)
        if ev.thread_id and (ev.account, ev.thread_id) in by_thread:
            _add_match(by_thread[(ev.account, ev.thread_id)])
        if not matches and norm_ret and not _is_generic_retailer(ev.retailer):
            # Rule A: Merge carrier/retailer update without conflicting order number onto same-account retailer order within +-10d
            for g in reversed(groups):
                if g["account"] != ev.account:
                    continue
                if _norm_retailer(g["retailer"]) != norm_ret:
                    continue
                if abs((ev.event_dt - g["_last_dt"]).total_seconds()) > 10 * 86400:
                    continue
                existing_trk = _norm_token(g.get("tracking_number"))
                if norm_trk and existing_trk and norm_trk != existing_trk:
                    continue
                existing_ord = _norm_token(g.get("order_number"))
                if not norm_ord or not existing_ord or _same_order_suffix(norm_ord, existing_ord):
                    _add_match(g)
                    break

        if not matches and ev.carrier == "Evri":
            # Rule B: Link Evri Business pre-dispatch alerts (7-9 digit EVR ref) with full Evri barcode updates within +-30m
            ev_is_biz = _is_evri_business_ref(ev.tracking_number)
            for g in reversed(groups):
                if g["account"] != ev.account or g.get("carrier") != "Evri":
                    continue
                if abs((ev.event_dt - g["_last_dt"]).total_seconds()) > 1800:
                    continue
                g_is_biz = _is_evri_business_ref(g.get("tracking_number"))
                if (ev_is_biz and not _is_generic_retailer(g["retailer"])) or (
                    not ev_is_biz and not _is_generic_retailer(ev.retailer) and g["retailer"] == "Evri" and g_is_biz
                ):
                    _add_match(g)
                    break

        if not matches and (ev.retailer or "").strip().lower() == "fulfiller" and ev.status == "shipped":
            # Rule C1: Link Fulfiller pre-advice to same-minute merchant dispatch email without tracking within +-20m
            for g in reversed(groups):
                if g["account"] != ev.account or _is_generic_retailer(g["retailer"]):
                    continue
                if g["status"] != "shipped" or g.get("tracking_number"):
                    continue
                if abs((ev.event_dt - g["_last_dt"]).total_seconds()) <= 1200:
                    _add_match(g)
                    break

        if not matches and not _is_generic_retailer(ev.retailer) and ev.status == "shipped" and not ev.tracking_number:
            # Rule C2: Reverse order if Fulfiller email arrived shortly before merchant dispatch
            for g in reversed(groups):
                if g["account"] != ev.account or (g["retailer"] or "").strip().lower() != "fulfiller":
                    continue
                if abs((ev.event_dt - g["_last_dt"]).total_seconds()) <= 1200:
                    _add_match(g)
                    break

        if not matches and ev.carrier == "Relay" and not norm_trk:
            # Rule D1: Fold tracking-less Relay delivery/update email onto a unique recent same-account Relay shipment
            relay_candidates = [
                g
                for g in groups
                if g["account"] == ev.account
                and g.get("carrier") == "Relay"
                and abs((ev.event_dt - g["_last_dt"]).total_seconds()) <= 36 * 3600
                and (g["status"] != "delivered" or g.get("delivered_date") == ev.event_dt.date().isoformat())
            ]
            if len(relay_candidates) == 1:
                _add_match(relay_candidates[0])

        target = None
        if matches:
            # Prefer group with non-generic retailer, order number, and earliest order_date
            matches.sort(
                key=lambda g: (
                    1 if _is_generic_retailer(g["retailer"]) else 0,
                    0 if g.get("order_number") else 1,
                    g["order_date"],
                )
            )
            target = matches[0]
            for sec in matches[1:]:
                _absorb_group(target, sec)
                if sec in groups:
                    groups.remove(sec)
                for k, val in list(by_order_key.items()):
                    if val is sec:
                        by_order_key[k] = target
                for k, val in list(by_tracking.items()):
                    if val is sec:
                        by_tracking[k] = target
                for k, val in list(by_thread.items()):
                    if val is sec:
                        by_thread[k] = target

        ev_items = getattr(ev, "items", None) or []
        ev_image = getattr(ev, "image_url", None)

        if target is None:
            if norm_ord:
                canonical = f"ord:{norm_ret}:{norm_ord}"
            elif norm_trk and len(norm_trk) >= 8:
                canonical = f"trk:{norm_trk}"
            else:
                canonical = f"msg:{ev.thread_id or ev.message_id}"
            order_id = hashlib.sha256(f"{ev.account}|{canonical}".encode("utf-8")).hexdigest()[:24]
            merged_items = _merge_items([], ev_items)
            primary_img = ev_image or next((it["image_url"] for it in merged_items if it.get("image_url")), None)
            target = {
                "id": order_id,
                "account": ev.account,
                "retailer": ev.retailer,
                "order_number": ev.order_number,
                "title": _title_from_items(merged_items) or ev.title,
                "status": ev.status,
                "carrier": ev.carrier,
                "tracking_number": ev.tracking_number,
                "tracking_url": ev.tracking_url,
                "order_date": ev.event_dt.date().isoformat(),
                "last_update_date": ev.event_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
                "estimated_delivery": ev.estimated_delivery,
                "delivered_date": ev.event_dt.date().isoformat() if ev.status == "delivered" else None,
                "total_amount": ev.total_amount,
                "image_url": primary_img,
                "_items": merged_items,
                "email_count": 1,
                "last_subject": ev.last_subject,
                "_last_dt": ev.event_dt,
                "_seen_msgs": {ev.message_id},
            }
            groups.append(target)
        else:
            if ev.message_id in target["_seen_msgs"]:
                continue
            target["_seen_msgs"].add(ev.message_id)
            target["email_count"] += 1

            if _is_generic_retailer(target["retailer"]) and not _is_generic_retailer(ev.retailer):
                target["retailer"] = ev.retailer
            if not target["order_number"] and ev.order_number:
                target["order_number"] = ev.order_number

            target["_items"] = _merge_items(target.get("_items", []), ev_items)
            if not target.get("image_url"):
                target["image_url"] = ev_image or next((it["image_url"] for it in target["_items"] if it.get("image_url")), None)

            if target["_items"]:
                target["title"] = _title_from_items(target["_items"]) or target["title"]
            else:
                target["title"] = _better_title(target["title"], ev.title)

            cur_rank = STATUS_RANK.get(target["status"], 0)
            new_rank = STATUS_RANK.get(ev.status, 0)
            if new_rank >= cur_rank:
                target["status"] = ev.status
            if ev.status == "delivered":
                target["delivered_date"] = ev.event_dt.date().isoformat()
                target["estimated_delivery"] = None

            if ev.carrier and not target["carrier"]:
                target["carrier"] = ev.carrier
            if ev.tracking_number and (
                not target["tracking_number"]
                or (_is_evri_business_ref(target["tracking_number"]) and not _is_evri_business_ref(ev.tracking_number))
            ):
                target["tracking_number"] = ev.tracking_number
            if ev.tracking_url:
                target["tracking_url"] = _prefer_tracking_url(
                    target.get("tracking_url"), ev.tracking_url, target.get("tracking_number")
                )
            if ev.estimated_delivery and target["status"] != "delivered":
                target["estimated_delivery"] = ev.estimated_delivery
            if ev.total_amount and not target["total_amount"]:
                target["total_amount"] = ev.total_amount

            ev_date = ev.event_dt.date().isoformat()
            if ev_date < target["order_date"]:
                target["order_date"] = ev_date
            if ev.event_dt >= target["_last_dt"]:
                target["_last_dt"] = ev.event_dt
                target["last_update_date"] = ev.event_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
                target["last_subject"] = ev.last_subject

        if norm_ord:
            by_order_key[(ev.account, _norm_retailer(target["retailer"]), norm_ord)] = target
        eff_ord = _norm_token(target.get("order_number"))
        if eff_ord:
            by_order_key[(ev.account, _norm_retailer(target["retailer"]), eff_ord)] = target
        if norm_trk and len(norm_trk) >= 8:
            by_tracking[norm_trk] = target
        eff_trk = _norm_token(target.get("tracking_number"))
        if eff_trk and len(eff_trk) >= 8:
            by_tracking[eff_trk] = target
        if ev.thread_id:
            by_thread[(ev.account, ev.thread_id)] = target

    # Rule D2: Uniquely link remaining anonymous Relay parcels with carrier-less cross-border merchant orders (4PX/WNB/YT/LP)
    for rg in list(groups):
        if rg not in groups:
            continue
        if rg.get("retailer") != "Relay" or rg.get("carrier") != "Relay":
            continue
        if rg.get("order_number") or rg.get("_items"):
            continue
        rg_start = date.fromisoformat(rg["order_date"])
        candidates = []
        for cg in groups:
            if cg is rg or cg["account"] != rg["account"]:
                continue
            if _is_generic_retailer(cg["retailer"]) or cg.get("carrier") is not None:
                continue
            if not _is_cross_border_tracking(cg.get("tracking_number")):
                continue
            if (
                rg["status"] == "delivered"
                and cg["status"] == "delivered"
                and rg.get("delivered_date")
                and cg.get("delivered_date")
            ):
                if abs((date.fromisoformat(rg["delivered_date"]) - date.fromisoformat(cg["delivered_date"])).days) <= 2:
                    candidates.append(cg)
                    continue
            cg_start = date.fromisoformat(cg["order_date"])
            cg_last = cg["_last_dt"].date()
            if (cg_start - timedelta(days=1)) <= rg_start <= (cg_last + timedelta(days=12)):
                candidates.append(cg)
        if len(candidates) == 1:
            _absorb_group(candidates[0], rg)
            groups.remove(rg)

    # Stale delivery completion heuristic + strip internal scratch keys
    cutoff_ofd = ref_now - timedelta(days=14)
    cutoff_shipped = ref_now - timedelta(days=45)
    results: list[dict] = []
    for g in groups:
        last_dt = g.pop("_last_dt", ref_now)
        g.pop("_seen_msgs", None)
        items = g.pop("_items", [])
        g["items_json"] = json.dumps(items, ensure_ascii=False) if items else None
        if not g.get("image_url") and items:
            g["image_url"] = next((it["image_url"] for it in items if it.get("image_url")), None)
        if items:
            g["title"] = _title_from_items(items) or g["title"]
        g["tracking_url"] = build_canonical_tracking_url(g.get("carrier"), g.get("tracking_number"), g.get("tracking_url"))
        if g["status"] == "out_for_delivery" and last_dt < cutoff_ofd:
            g["status"] = "delivered"
            g["delivered_date"] = last_dt.date().isoformat()
            g["estimated_delivery"] = None
        elif g["status"] == "shipped" and last_dt < cutoff_shipped:
            g["status"] = "delivered"
            g["delivered_date"] = last_dt.date().isoformat()
            g["estimated_delivery"] = None
        results.append(g)

    results.sort(key=lambda r: r["last_update_date"], reverse=True)
    return results
