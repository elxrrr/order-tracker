"""Unit and integration tests for Order Tracker sync engine, storage, and local API."""

from __future__ import annotations

import base64
import contextlib
import io
import json
import os
import plistlib
import subprocess
import tempfile
import threading
import unittest
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import HTTPServer
from pathlib import Path
from unittest.mock import patch

from sync.config import get_all_user_emails, get_gmail_accounts, get_icloud_account, get_ui_accounts
from sync.email_parser import build_canonical_tracking_url, html_to_text_and_links, parse_order_email, sanitize_privacy
from sync.gmail_client import (
    _discover_gmail_all_mail,
    _open_cache,
    _parse_imap_internaldate_ms,
    _quote_imap_string,
    _xgm_id_to_hex,
    fetch_gmail_events,
    get_gmail_app_password,
    get_sync_lookback_days,
    record_sync_watermark,
)
from sync.launchd_setup import LAUNCHD_LABEL, build_plist_dict, trim_log_if_needed
from sync.local_server import load_worker_assets, make_handler
from sync.order_merger import merge_events
from sync.storage import diff_changed_orders, init_db, patch_order, query_orders, upsert_orders
from sync.sync_orders import load_local_orders


class EmailParserTests(unittest.TestCase):
    def test_rejects_noise_and_promos_and_bounces(self) -> None:
        now_hdr = "Sat, 28 Nov 2026 12:00:00 +0000"
        samples = [
            ("noreply@uber.com", "Your Friday evening order with Uber Eats", "Receipt for your meal"),
            ("mailer-daemon@googlemail.com", "Delivery Status Notification (Failure)", "Address not found"),
            ("alice@example.com", "Order status check", "Self sent"),
            ("promo@example-shop.com", "Black Friday: 20% off your order!", "Minimum order value £30"),
            ("support@shop.com", "Re: Query about my order", "Please reply with details"),
            ("custserv@example.com", "Account closure request", "We received an order or booking email for Example"),
            ("noreply@klarna.co.uk", "Your Klarna payment update", "Merchant order reference UK12345"),
        ]
        for frm, subj, body in samples:
            ev = parse_order_email(
                account="alice@example.com",
                message_id="m1",
                thread_id="t1",
                from_header=frm,
                subject=subj,
                date_header=now_hdr,
                plain_body=body,
            )
            self.assertIsNone(ev, f"Expected noise rejection for: {frm} / {subj}")

    def test_parses_html_only_confirmation_and_strips_privacy(self) -> None:
        html_doc = """
        <html><head><style>.x { color: red; }</style></head>
        <body>
          <h1>Order #AB-90123 confirmed</h1>
          <p>Items ordered</p>
          <p>Canvas Tote Bag - Black</p>
          <p>Delivery address: 10 Example Road, London SW1A 1AA, +44 7700 900123</p>
          <p>Paid with card ending in 4242. Order total: £34.50</p>
          <a href="https://example-shop.com/orders/AB-90123">View order</a>
        </body></html>
        """
        ev = parse_order_email(
            account="alice@example.com",
            message_id="m2",
            thread_id="t2",
            from_header="Example Shop <orders@example-shop.com>",
            subject="Order #AB-90123 confirmed",
            date_header="Thu, 26 Nov 2026 10:00:00 +0000",
            html_body=html_doc,
        )
        self.assertIsNotNone(ev)
        assert ev is not None
        self.assertEqual(ev.status, "ordered")
        self.assertEqual(ev.order_number, "AB-90123")
        self.assertEqual(ev.total_amount, "£34.50")
        self.assertIn("Canvas Tote Bag", ev.title)
        self.assertNotIn("SW1A 1AA", ev.title)
        self.assertNotIn("4242", ev.title)

    def test_parses_carrier_tracking_url_and_number(self) -> None:
        body = (
            "Your package from Indie Store has been dispatched.\n"
            "Track and manage package (https://track.amazon.co.uk/tracking/UK5180825395?src=email)\n"
        )
        ev = parse_order_email(
            account="alice@example.com",
            message_id="m3",
            thread_id="t3",
            from_header="Amazon Shipping UK <no-reply@shipping.amazon.co.uk>",
            subject="Your package from Indie Store has shipped",
            date_header="Fri, 27 Nov 2026 09:00:00 +0000",
            plain_body=body,
        )
        self.assertIsNotNone(ev)
        assert ev is not None
        self.assertEqual(ev.status, "shipped")
        self.assertEqual(ev.carrier, "Amazon Shipping")
        self.assertEqual(ev.retailer, "Indie Store")
        self.assertEqual(ev.tracking_number, "UK5180825395")
        self.assertTrue(ev.tracking_url and ev.tracking_url.startswith("https://track.amazon.co.uk/tracking/UK5180825395"))

    def test_sanitize_privacy_strips_postcode_and_phone(self) -> None:
        cleaned = sanitize_privacy("Parcel to EC1A 1BB phone +44 7700 900999 card ending in 1234")
        self.assertNotIn("EC1A", cleaned)
        self.assertNotIn("900999", cleaned)
        self.assertNotIn("1234", cleaned)


class OrderMergerTests(unittest.TestCase):
    def test_merges_ordered_shipped_delivered_lifecycle(self) -> None:
        ev1 = parse_order_email(
            account="alice@example.com",
            message_id="e1",
            thread_id="th1",
            from_header="Boots <orders@care.boots.com>",
            subject="Thanks for your Boots order! 887432844",
            date_header="Thu, 26 Nov 2026 10:00:00 +0000",
            plain_body="Order number: 887432844\nItems ordered\nVitamin C Serum\nTotal: £22.00",
        )
        ev2 = parse_order_email(
            account="alice@example.com",
            message_id="e2",
            thread_id="th2",
            from_header="Boots <orders@care.boots.com>",
            subject="Your Boots order 887432844 has been dispatched",
            date_header="Fri, 27 Nov 2026 11:00:00 +0000",
            plain_body="Order number: 887432844\nTracking number: GB123456789GB\nRoyal Mail will deliver your parcel.",
        )
        ev3 = parse_order_email(
            account="alice@example.com",
            message_id="e3",
            thread_id="th3",
            from_header="Royal Mail <no-reply@royalmail.com>",
            subject="Your parcel has been delivered",
            date_header="Sat, 28 Nov 2026 14:00:00 +0000",
            plain_body="Tracking number: GB123456789GB\nYour parcel was delivered today.",
        )
        assert ev1 and ev2 and ev3
        merged = merge_events([ev3, ev1, ev2])  # out-of-order input
        self.assertEqual(len(merged), 1)
        order = merged[0]
        self.assertEqual(order["retailer"], "Boots")
        self.assertEqual(order["status"], "delivered")
        self.assertEqual(order["order_number"], "887432844")
        self.assertEqual(order["carrier"], "Royal Mail")
        self.assertEqual(order["tracking_number"], "GB123456789GB")
        self.assertEqual(order["delivered_date"], "2026-11-28")
        self.assertEqual(order["email_count"], 3)


class StorageAndServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "orders.db"
        self.conn = init_db(self.db_path)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_past_two_month_filter_and_manual_override_persistence(self) -> None:
        today = datetime.now(timezone.utc).date()
        recent_past = (today - timedelta(days=20)).isoformat()
        older_past = (today - timedelta(days=110)).isoformat()
        open_date = (today - timedelta(days=3)).isoformat()

        sample_orders = [
            {
                "id": "ord-open",
                "account": "alice@example.com",
                "retailer": "Aab",
                "order_number": "UK100",
                "title": "Linen Jacket",
                "status": "shipped",
                "carrier": "Royal Mail",
                "tracking_number": "RM11111111GB",
                "tracking_url": "https://www.royalmail.com/track-your-item",
                "order_date": open_date,
                "last_update_date": f"{open_date}T10:00:00Z",
                "estimated_delivery": "Tomorrow",
                "delivered_date": None,
                "total_amount": "£65.00",
                "email_count": 2,
                "last_subject": "Order UK100 shipped",
            },
            {
                "id": "ord-recent-past",
                "account": "shopper@example.com",
                "retailer": "Urban Outfitters",
                "order_number": "TP200",
                "title": "Ceramic Mug",
                "status": "delivered",
                "carrier": "Evri",
                "tracking_number": None,
                "tracking_url": None,
                "order_date": recent_past,
                "last_update_date": f"{recent_past}T15:00:00Z",
                "estimated_delivery": None,
                "delivered_date": recent_past,
                "total_amount": "£18.00",
                "email_count": 2,
                "last_subject": "Delivered",
            },
            {
                "id": "ord-older-past",
                "account": "alice@icloud.example",
                "retailer": "Apple",
                "order_number": "W300",
                "title": "USB-C Cable",
                "status": "delivered",
                "carrier": "DHL",
                "tracking_number": None,
                "tracking_url": None,
                "order_date": older_past,
                "last_update_date": f"{older_past}T12:00:00Z",
                "estimated_delivery": None,
                "delivered_date": older_past,
                "total_amount": "£19.00",
                "email_count": 1,
                "last_subject": "Delivered",
            },
        ]
        upsert_orders(self.conn, sample_orders, ["alice@example.com"])

        open_q = query_orders(self.conn, view="open")
        self.assertEqual([o["id"] for o in open_q["orders"]], ["ord-open"])
        self.assertEqual(open_q["counts"], {"open": 1, "past_2m": 1, "past_6m": 2, "archived": 0})

        past_2m = query_orders(self.conn, view="past", include_older=False)
        self.assertEqual([o["id"] for o in past_2m["orders"]], ["ord-recent-past"])

        past_6m = query_orders(self.conn, view="past", include_older=True)
        self.assertEqual([o["id"] for o in past_6m["orders"]], ["ord-recent-past", "ord-older-past"])

        # Mark open order delivered + add note, then re-sync and confirm overrides survive
        patch_order(self.conn, "ord-open", {"manual_status": "delivered", "note": "Left by side gate"})
        upsert_orders(self.conn, sample_orders, ["alice@example.com"])
        after_resync = query_orders(self.conn, view="past", include_older=False)
        ids = {o["id"]: o for o in after_resync["orders"]}
        self.assertIn("ord-open", ids)
        self.assertEqual(ids["ord-open"]["manual_status"], "delivered")
        self.assertEqual(ids["ord-open"]["note"], "Left by side gate")

    def test_worker_assets_and_local_http_endpoints(self) -> None:
        assets = load_worker_assets()
        html = str(assets["html"])
        for marker in (
            "Order Tracker",
            "black-translucent",
            "order_tracker_theme",
            "data-theme",
            "tabbar",
            "detailSheet",
            "appearanceSheet",
        ):
            self.assertIn(marker, html)
        self.assertTrue(assets["icon_png"].startswith(b"\x89PNG\r\n\x1a\n"))
        manifest = json.loads(assets["manifest"])
        self.assertEqual(manifest["short_name"], "Orders")

        upsert_orders(
            self.conn,
            [
                {
                    "id": "ord-http-1",
                    "account": "alice@example.com",
                    "retailer": "Boots",
                    "order_number": "887432844",
                    "title": "Skincare Set",
                    "status": "ordered",
                    "carrier": None,
                    "tracking_number": None,
                    "tracking_url": None,
                    "order_date": datetime.now(timezone.utc).date().isoformat(),
                    "last_update_date": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "estimated_delivery": None,
                    "delivered_date": None,
                    "total_amount": "£25.00",
                    "email_count": 1,
                    "last_subject": "Thanks for your Boots order! 887432844",
                }
            ],
            ["alice@example.com"],
        )

        server = HTTPServer(("127.0.0.1", 0), make_handler(self.db_path))
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/orders?view=open") as resp:
                data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(len(data["orders"]), 1)
                self.assertEqual(data["orders"][0]["retailer"], "Boots")
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/icon-180.png") as resp:
                self.assertTrue(resp.read().startswith(b"\x89PNG"))
        finally:
            server.shutdown()
            server.server_close()

    def test_evri_awstrack_merges_full_lifecycle(self) -> None:
        html_tpl = '<a href="https://tkqe7ybl.r.eu-west-1.awstrack.me/L0/https:%2F%2Fwww.evri.com%2Ftrack%2Fparcel%2FT0047A0759080070%2Fdetails/1/abc">Track your parcel</a>'
        events = [
            parse_order_email(
                account="alice@example.com",
                message_id="ev1",
                thread_id="ev1",
                from_header="Evri <do-not-reply@evri.com>",
                subject="We're expecting your FRASERS parcel",
                date_header="Mon, 23 Nov 2026 08:00:00 +0000",
                html_body=html_tpl,
            ),
            parse_order_email(
                account="alice@example.com",
                message_id="ev2",
                thread_id="ev2",
                from_header="Evri <do-not-reply@evri.com>",
                subject="We've got your FRASERS parcel",
                date_header="Mon, 23 Nov 2026 18:00:00 +0000",
                html_body=html_tpl,
            ),
            parse_order_email(
                account="alice@example.com",
                message_id="ev3",
                thread_id="ev3",
                from_header="Evri <do-not-reply@evri.com>",
                subject="Your FRASERS parcel is out for delivery",
                date_header="Tue, 24 Nov 2026 07:30:00 +0000",
                html_body=html_tpl,
            ),
            parse_order_email(
                account="alice@example.com",
                message_id="ev4",
                thread_id="ev4",
                from_header="Evri <do-not-reply@evri.com>",
                subject="We've delivered your FRASERS parcel",
                date_header="Tue, 24 Nov 2026 09:40:00 +0000",
                html_body=html_tpl,
            ),
        ]
        self.assertTrue(all(events))
        merged = merge_events([e for e in events if e is not None])
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["status"], "delivered")
        self.assertEqual(merged[0]["tracking_number"], "T0047A0759080070")
        self.assertEqual(merged[0]["retailer"], "FRASERS")
        self.assertEqual(merged[0]["email_count"], 4)

    def test_carrier_patterns_subject_priority_and_junk_filtering(self) -> None:
        # DPD spaced parcel number + subject-first status ("We're expecting..." overrides "out for delivery" in body)
        dpd_ev = parse_order_email(
            account="alice@example.com",
            message_id="d1",
            thread_id="d1",
            from_header="DPD <noreply@dpd.co.uk>",
            subject="We're expecting your OLAPLEX parcel",
            date_header="Wed, 25 Nov 2026 10:00:00 +0000",
            plain_body="We'll be in touch when it's out for delivery.\nYour parcel: 1550 5382 568 279",
        )
        assert dpd_ev is not None
        self.assertEqual(dpd_ev.status, "shipped")
        self.assertEqual(dpd_ev.tracking_number, "15505382568279")

        # Royal Mail ryml.me link
        rm_ev = parse_order_email(
            account="alice@example.com",
            message_id="r1",
            thread_id="r1",
            from_header="Royal Mail <no-reply@royalmail.com>",
            subject="Your parcel has been delivered",
            date_header="Sat, 28 Nov 2026 14:55:00 +0000",
            html_body='<a href="https://ryml.me/?YD037423166GB&G6nhRz6CToM">Track Parcel</a>',
        )
        assert rm_ev is not None
        self.assertEqual(rm_ev.tracking_number, "YD037423166GB")
        self.assertEqual(rm_ev.status, "delivered")

        # DHL Shipment number + Relay Tracking no
        dhl_ev = parse_order_email(
            account="shopper@example.com",
            message_id="dh1",
            thread_id="dh1",
            from_header="DHL <no-reply@dhlecommerce.co.uk>",
            subject="DHL eCommerce UK has delivered your Stanley 1913 parcel",
            date_header="Wed, 04 Nov 2026 11:08:00 +0000",
            plain_body="Shipment number: 60120265899518\nYour parcel has been delivered.",
        )
        assert dhl_ev is not None
        self.assertEqual(dhl_ev.tracking_number, "60120265899518")
        self.assertEqual(dhl_ev.carrier, "DHL")

        rel_ev = parse_order_email(
            account="shopper@example.com",
            message_id="rel1",
            thread_id="rel1",
            from_header="Relay <notifications@relaytech.co>",
            subject="Your parcel is scheduled for delivery today",
            date_header="Thu, 05 Nov 2026 08:00:00 +0000",
            plain_body="*Tracking no:* RELR4GJ3CGPF\nYour order is on its way.",
        )
        assert rel_ev is not None
        self.assertEqual(rel_ev.tracking_number, "RELR4GJ3CGPF")
        self.assertEqual(rel_ev.carrier, "Relay")
        self.assertEqual(rel_ev.status, "out_for_delivery")

        # Otrium return + MUJI is Shipped + order number without # + junk titles rejected
        ret_ev = parse_order_email(
            account="alice@example.com",
            message_id="ot1",
            thread_id="ot1",
            from_header="Otrium <noreply@otrium.com>",
            subject="Your return is on its way to us",
            date_header="Wed, 04 Nov 2026 12:00:00 +0000",
            plain_body="Thanks, your return parcel is on its way.",
        )
        assert ret_ev is not None
        self.assertEqual(ret_ev.status, "returned")

        muji_ev = parse_order_email(
            account="shopper@example.com",
            message_id="mj1",
            thread_id="mj1",
            from_header="MUJI UK - Ryohin Keikaku Europe Ltd <orders@muji.eu>",
            subject="MUJI UK - Ryohin Keikaku Europe Ltd Online Order Number (30094238) is Shipped",
            date_header="Mon, 02 Nov 2026 12:00:00 +0000",
            plain_body="Your order is shipped.",
        )
        assert muji_ev is not None
        self.assertEqual(muji_ev.status, "shipped")
        self.assertEqual(muji_ev.order_number, "30094238")
        self.assertEqual(muji_ev.retailer, "MUJI")

        lf_ev = parse_order_email(
            account="alice@example.com",
            message_id="lf1",
            thread_id="lf1",
            from_header="LOOKFANTASTIC <orders@lookfantastic.com>",
            subject="Your order has been delivered",
            date_header="Wed, 21 Oct 2026 12:00:00 +0000",
            plain_body="Order summary\n-------------\n£65.00\nOrder Date:\n<https://example.com>\nYour LOOKFANTASTIC order 790983398 has been delivered.",
        )
        assert lf_ev is not None
        self.assertEqual(lf_ev.order_number, "790983398")
        self.assertFalse(lf_ev.title.startswith(("---", "£65", "Order Date", "<https")))

        # Noise exclusions
        for frm, subj in [
            ("orders@dominos.co.uk", "Order Confirmation"),
            ("receipts@wifionboard.com", "Here's Your Wi-Fi Onboard Receipt"),
            ("orders@asos.com", "How was your order? Let us know"),
            ("hello@herahrt.com", "A $65 coupon for your order #12998"),
            ("support@gotogate.com", "Chat Response for Order"),
        ]:
            self.assertIsNone(
                parse_order_email(
                    account="alice@example.com",
                    message_id="n1",
                    thread_id="n1",
                    from_header=frm,
                    subject=subj,
                    date_header="Sat, 28 Nov 2026 12:00:00 +0000",
                    plain_body="Order details",
                )
            )

        as_ev = parse_order_email(
            account="alice@icloud.example",
            message_id="as1",
            thread_id="as1",
            from_header="AllSaints <orders@allsaints.com>",
            subject="Your AllSaints order confirmation",
            date_header="Sat, 28 Nov 2026 12:00:00 +0000",
            plain_body="Order number: 1002722902Order\nOrder summary\nOrder Total\n£120.00",
        )
        assert as_ev is not None
        self.assertEqual(as_ev.order_number, "1002722902")
        self.assertNotEqual(as_ev.title, "Order Total")

    def test_stale_completion_and_full_sync_pruning(self) -> None:
        ref_now = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)
        ev_ofd_old = parse_order_email(
            account="alice@example.com",
            message_id="old1",
            thread_id="old1",
            from_header="Marks and Spencer Service <orders@marksandspencer.com>",
            subject="Your order is ready to collect",
            date_header="Thu, 30 Jul 2026 10:00:00 +0000",
            plain_body="Order number: 301-0065949-5186832",
        )
        ev_ship_old = parse_order_email(
            account="alice@example.com",
            message_id="old2",
            thread_id="old2",
            from_header="Boots <orders@care.boots.com>",
            subject="Your order has been dispatched",
            date_header="Wed, 01 Jul 2026 10:00:00 +0000",
            plain_body="Order number: 800000001",
        )
        assert ev_ofd_old and ev_ship_old
        merged = merge_events([ev_ofd_old, ev_ship_old], now_dt=ref_now)
        self.assertTrue(all(m["status"] == "delivered" for m in merged))

        # Verify full_sync pruning removes untouched stale rows while keeping manually edited rows
        stale_row = {
            "id": "stale-1",
            "account": "alice@example.com",
            "retailer": "OldStore",
            "order_number": "1",
            "title": "Old",
            "status": "ordered",
            "order_date": "2026-11-01",
            "last_update_date": "2026-11-01T10:00:00Z",
        }
        edited_row = {
            "id": "edited-1",
            "account": "alice@example.com",
            "retailer": "EditedStore",
            "order_number": "2",
            "title": "Edited",
            "status": "ordered",
            "order_date": "2026-11-01",
            "last_update_date": "2026-11-01T10:00:00Z",
        }
        upsert_orders(self.conn, [stale_row, edited_row], ["alice@example.com"], full_sync=False)
        patch_order(self.conn, "edited-1", {"manual_status": "delivered"})
        upsert_orders(self.conn, [], ["alice@example.com"], full_sync=True)
        remaining = [r[0] for r in self.conn.execute("SELECT id FROM orders").fetchall()]
        self.assertEqual(remaining, ["edited-1"])

    def test_load_local_orders_filters_by_account(self) -> None:
        rows = [
            {
                "id": "g-1",
                "account": "alice@example.com",
                "retailer": "Amazon",
                "order_number": "111",
                "title": "Gmail Item",
                "status": "shipped",
                "order_date": "2026-11-20",
                "last_update_date": "2026-11-21T10:00:00Z",
            },
            {
                "id": "i-1",
                "account": "alice@icloud.example",
                "retailer": "Apple",
                "order_number": "W999",
                "title": "iCloud Item",
                "status": "ordered",
                "order_date": "2026-11-22",
                "last_update_date": "2026-11-22T12:00:00Z",
            },
        ]
        upsert_orders(self.conn, rows, ["alice@example.com", "alice@icloud.example"], full_sync=False)
        loaded = load_local_orders(self.conn, ["alice@icloud.example"])
        self.assertEqual([r["id"] for r in loaded], ["i-1"])
        self.assertEqual(loaded[0]["retailer"], "Apple")
        self.assertEqual(loaded[0]["title"], "iCloud Item")
        self.assertEqual(load_local_orders(self.conn, []), [])

    def test_html_item_and_image_extraction_filters_noise(self) -> None:
        html_doc = """
        <html><body>
          <img src="https://cdn.example.com/logo.png" alt="Shop Logo" width="180">
          <img src="https://api.parcellab.com/tracking-image?trackingNo=T00123&zip=BL2%203FP" alt="Tracking" width="200">
          <img src="https://trk.example.com/pixel?open=1" width="1" height="1">
          <table>
            <tr>
              <td><img src="https://cdn.shopify.com/s/files/1/demo/item1.jpg" width="80" height="80"></td>
              <td><p>Graphic Knit Jumper</p><p>Size: M</p><p>Qty: 2</p><p>£45.00</p></td>
            </tr>
            <tr>
              <td><img src="http://images.allsaints.com/products/1/belt.jpg" width="100" height="125"></td>
              <td><p>Leather Belt</p><p>Size: XS</p><p>£32.20</p></td>
            </tr>
          </table>
          <p>Subtotal</p><p>£122.20</p>
          <p>Personalized Picks</p>
          <img src="https://cdn.example.com/upsell.jpg" alt="Upsell Jacket" width="180">
          <p>Upsell Jacket</p><p>£99.00</p>
        </body></html>
        """
        ev = parse_order_email(
            account="alice@example.com",
            message_id="html-items-1",
            thread_id="html-items-1",
            from_header="Demo Shop <orders@demoshop.com>",
            subject="Order #DS-9001 confirmed",
            date_header="Sat, 28 Nov 2026 10:00:00 +0000",
            plain_body="View order in browser",
            html_body=html_doc,
        )
        self.assertIsNotNone(ev)
        self.assertEqual(len(ev.items), 2)
        self.assertEqual(ev.items[0]["name"], "Graphic Knit Jumper")
        self.assertEqual(ev.items[0]["qty"], 2)
        self.assertEqual(ev.items[0]["variant"], "Size: M")
        self.assertEqual(ev.items[0]["price"], "£45.00")
        self.assertEqual(ev.items[0]["image_url"], "https://cdn.shopify.com/s/files/1/demo/item1.jpg")
        self.assertEqual(ev.items[1]["image_url"], "https://images.allsaints.com/products/1/belt.jpg")
        self.assertEqual(ev.image_url, "https://cdn.shopify.com/s/files/1/demo/item1.jpg")
        self.assertIn("Graphic Knit Jumper", ev.title)
        self.assertIn("(+1 more)", ev.title)

    def test_plain_stub_uses_richer_html_text_and_bridge_merges_3pl(self) -> None:
        ev_confirm = parse_order_email(
            account="alice@example.com",
            message_id="ox-1",
            thread_id="ox-1",
            from_header="Example Pharmacy <info@oxfordonlinepharmacy.co.uk>",
            subject="Confirmation: your order has been received!",
            date_header="Thu, 26 Nov 2026 19:00:00 +0000",
            plain_body="Please enable HTML to view this message.",
            html_body="""
            <html><body>
              <p>Order Reference Number: 1557516</p>
              <p>Order Details</p>
              <div>1</div><div>Vitamin D3 Capsules</div><div>£24.99</div>
              <p>Subtotal</p><p>£24.99</p>
            </body></html>
            """,
        )
        ev_dispatch = parse_order_email(
            account="alice@example.com",
            message_id="ox-2",
            thread_id="ox-2",
            from_header="Example Pharmacy <info@oxfordonlinepharmacy.co.uk>",
            subject="Your order is on the way!",
            date_header="Fri, 27 Nov 2026 15:00:00 +0000",
            plain_body="Please view in HTML",
            html_body="""
            <html><body>
              <p>Your order, (reference number 1557516), has been collected by Royal Mail and is on its way to you.</p>
              <p>The Royal Mail tracking ID is KT022720256GB.</p>
            </body></html>
            """,
        )
        ev_3pl = parse_order_email(
            account="alice@example.com",
            message_id="ox-3",
            thread_id="ox-3",
            from_header="Royal Mail <no-reply@royalmail.com>",
            subject="Your parcel from Frosts Group is on its way",
            date_header="Sat, 28 Nov 2026 09:00:00 +0000",
            plain_body="Tracking number: KT022720256GB",
            html_body="",
        )
        self.assertIsNotNone(ev_confirm)
        self.assertEqual(ev_confirm.order_number, "1557516")
        self.assertEqual([i["name"] for i in ev_confirm.items], ["Vitamin D3 Capsules"])
        self.assertIsNotNone(ev_dispatch)
        self.assertEqual(ev_dispatch.order_number, "1557516")
        self.assertEqual(ev_dispatch.tracking_number, "KT022720256GB")
        self.assertIsNotNone(ev_3pl)
        self.assertEqual(ev_3pl.tracking_number, "KT022720256GB")

        merged = merge_events([ev_confirm, ev_dispatch, ev_3pl])
        self.assertEqual(len(merged), 1)
        m = merged[0]
        self.assertEqual(m["retailer"], "Oxford Online Pharmacy")
        self.assertEqual(m["order_number"], "1557516")
        self.assertEqual(m["tracking_number"], "KT022720256GB")
        self.assertEqual(m["carrier"], "Royal Mail")
        self.assertEqual(m["title"], "Vitamin D3 Capsules")
        self.assertEqual(m["email_count"], 3)

    def test_carrier_retailer_patterns_and_worker_ui_markers(self) -> None:
        ev_rm = parse_order_email(
            account="alice@example.com",
            message_id="rm-1",
            thread_id="rm-1",
            from_header="Royal Mail <no-reply@royalmail.com>",
            subject="Your parcel from PANDORA is due to be delivered today",
            date_header="Wed, 04 Nov 2026 08:00:00 +0000",
            plain_body="Tracking number: FA823761228GB",
            html_body="",
        )
        ev_dhl = parse_order_email(
            account="shopper@example.com",
            message_id="dhl-1",
            thread_id="dhl-1",
            from_header="DHL eCommerce UK <noreply@dhl.co.uk>",
            subject="DHL eCommerce UK has delivered your PMI WW BRANDS UK LIMITED parcel",
            date_header="Thu, 05 Nov 2026 11:08:00 +0000",
            plain_body="Shipment number: 60120265899518",
            html_body="",
        )
        self.assertIsNotNone(ev_rm)
        self.assertEqual(ev_rm.retailer, "PANDORA")
        self.assertIsNotNone(ev_dhl)
        self.assertEqual(ev_dhl.retailer, "Stanley 1913")

        html = str(load_worker_assets()["html"])
        for marker in ("item-thumb", "detail-item-row", "no-referrer"):
            self.assertIn(marker, html)

    def test_rapanui_vat_table_filters_promo_and_merges_fulfiller(self) -> None:
        ev_receipt = parse_order_email(
            account="alice@icloud.example",
            message_id="rap-1",
            thread_id="rap-1",
            from_header="Rapanui Clothing <hello@mail.rapanuiclothing.com>",
            subject="Order receipt",
            date_header="Thu, 22 Oct 2026 13:45:00 +0000",
            html_body="""
            <html><body>
              <p>Order 10873030</p><p>Order date 22/10/2026</p>
              <div>Item</div><div>Price</div><div>VAT</div><div>Quantity</div><div>Total</div>
              <div>3 Pack Leggings</div><div>(bundle)</div>
              <div>£33.33</div><div>£6.67</div><div>0%</div><div>1</div><div>£40.00</div>
              <div>Organic Cotton Leggings</div><div>Size: S, Colour: Black</div><div>Bundle item 1 of 3</div>
              <div>Subtotal</div><div>£33.33</div>
              <img src="https://images.podos.io/referral.jpg" alt="Refer a friend scheme" width="480">
              <p>Share £10 off voucher</p><p>Get the offer</p><p>Privacy | Terms</p>
            </body></html>
            """,
        )
        ev_dispatch = parse_order_email(
            account="alice@icloud.example",
            message_id="rap-2",
            thread_id="rap-2",
            from_header="Rapanui Clothing <hello@mail.rapanuiclothing.com>",
            subject="We've completed your order 10873030",
            date_header="Fri, 23 Oct 2026 17:27:00 +0000",
            html_body="<p>Order number: 10873030</p><p>It is on its way!</p>",
        )
        ev_ful_1 = parse_order_email(
            account="alice@icloud.example",
            message_id="ful-1",
            thread_id="ful-1",
            from_header="Evri <do-not-reply@evri.com>",
            subject="We're expecting your Fulfiller parcel",
            date_header="Fri, 23 Oct 2026 17:27:30 +0000",
            plain_body="https://www.evri.com/track/parcel/H057UA0000042984/details",
        )
        ev_ful_2 = parse_order_email(
            account="alice@icloud.example",
            message_id="ful-2",
            thread_id="ful-2",
            from_header="Evri <do-not-reply@evri.com>",
            subject="We've delivered your Fulfiller parcel",
            date_header="Wed, 28 Oct 2026 10:11:00 +0000",
            plain_body="https://www.evri.com/track/parcel/H057UA0000042984/details",
        )
        self.assertIsNotNone(ev_receipt)
        self.assertEqual([i["name"] for i in ev_receipt.items], ["3 Pack Leggings"])
        self.assertEqual(ev_receipt.items[0]["variant"], "Size: S, Colour: Black")
        self.assertIsNone(ev_receipt.image_url)

        merged = merge_events([ev_receipt, ev_dispatch, ev_ful_1, ev_ful_2])
        self.assertEqual(len(merged), 1)
        m = merged[0]
        self.assertEqual(m["retailer"], "Rapanui Clothing")
        self.assertEqual(m["status"], "delivered")
        self.assertEqual(m["title"], "3 Pack Leggings")
        self.assertEqual(m["tracking_number"], "H057UA0000042984")

    def test_evri_business_ref_merges_with_cotton_on_delivery(self) -> None:
        ev_biz = parse_order_email(
            account="alice@example.com",
            message_id="eb-1",
            thread_id="eb-1",
            from_header="Evri <noreply@business.evri.com>",
            subject="Your parcel will soon be dispatched.",
            date_header="Sun, 25 Oct 2026 18:09:00 +0000",
            plain_body="Tracking: https://business.evri.com/tracking/86348387",
        )
        ev_exp = parse_order_email(
            account="alice@example.com",
            message_id="eb-2",
            thread_id="eb-2",
            from_header="Evri <do-not-reply@evri.com>",
            subject="We're expecting your Cotton On Uk (Pty) Limited parcel",
            date_header="Sun, 25 Oct 2026 18:11:00 +0000",
            plain_body="https://www.evri.com/track/parcel/H0269A0018418609/details",
        )
        ev_del = parse_order_email(
            account="alice@example.com",
            message_id="eb-3",
            thread_id="eb-3",
            from_header="Evri <do-not-reply@evri.com>",
            subject="We've delivered your Cotton On Uk (Pty) Limited parcel",
            date_header="Wed, 28 Oct 2026 10:12:00 +0000",
            plain_body="https://www.evri.com/track/parcel/H0269A0018418609/details",
        )
        merged = merge_events([ev_biz, ev_exp, ev_del])
        self.assertEqual(len(merged), 1)
        m = merged[0]
        self.assertEqual(m["retailer"], "Cotton On")
        self.assertEqual(m["status"], "delivered")
        self.assertEqual(m["tracking_number"], "H0269A0018418609")
        self.assertIn("evri.com/track/parcel/H0269A0018418609", m["tracking_url"])

    def test_royal_mail_delivered_how_did_we_do_and_muji_suffix_merge(self) -> None:
        ev_muji_1 = parse_order_email(
            account="shopper@example.com",
            message_id="mj-1",
            thread_id="mj-1",
            from_header="MUJI UK - Ryohin Keikaku Europe Ltd <online@muji.eu>",
            subject="MUJI UK - Ryohin Keikaku Europe Ltd Online Order Number (30094238)",
            date_header="Sun, 01 Nov 2026 18:46:00 +0000",
            plain_body="Your order has shipped. Order Number: 30094238",
        )
        ev_muji_2 = parse_order_email(
            account="shopper@example.com",
            message_id="mj-2",
            thread_id="mj-2",
            from_header="MUJI <info@bigbluetracking.com>",
            subject="Your order is on its way",
            date_header="Tue, 03 Nov 2026 04:47:00 +0000",
            plain_body="Order #MUJIB8C94238. Tracking number: JK975672631GB",
        )
        ev_rm_del = parse_order_email(
            account="shopper@example.com",
            message_id="mj-3",
            thread_id="mj-3",
            from_header="Royal Mail <no-reply@royalmail.com>",
            subject="Your parcel from MUJI has been delivered to your Safeplace. How did we do?",
            date_header="Tue, 03 Nov 2026 10:59:00 +0000",
            plain_body="Tracking number: JK975672631GB",
        )
        self.assertIsNotNone(ev_rm_del)
        self.assertEqual(ev_rm_del.status, "delivered")

        merged = merge_events([ev_muji_1, ev_muji_2, ev_rm_del])
        self.assertEqual(len(merged), 1)
        m = merged[0]
        self.assertEqual(m["retailer"], "MUJI")
        self.assertEqual(m["status"], "delivered")
        self.assertEqual(m["tracking_number"], "JK975672631GB")

    def test_canonical_tracking_urls_and_browser_sheet_markers(self) -> None:
        self.assertEqual(
            build_canonical_tracking_url("Royal Mail", "ZK547519945GB", "https://www.royalmail.com/track-your-item"),
            "https://www.royalmail.com/track-your-item#/tracking-results/ZK547519945GB",
        )
        self.assertEqual(
            build_canonical_tracking_url("Evri", "T00M0A0104136389", "https://click.s.urbanoutfitters.eu/u/?qs=abc"),
            "https://www.evri.com/track/parcel/T00M0A0104136389/details",
        )
        self.assertEqual(
            build_canonical_tracking_url("DHL", "60120260887027", "http://url4908.dhlecommerce.co.uk/ls/click?upn=xyz"),
            "https://track.dhlecommerce.co.uk/?con=60120260887027",
        )
        self.assertEqual(
            build_canonical_tracking_url("DPD", "15505382568279", "https://www.dpd.co.uk/d/6dPrT46VGUDA"),
            "https://www.dpd.co.uk/d/6dPrT46VGUDA",
        )
        self.assertEqual(
            build_canonical_tracking_url("Royal Mail", "LP060261989UA", "https://ryml.me/?LP060261989UA&cxRrO9SgXgw"),
            "https://ryml.me/?LP060261989UA&cxRrO9SgXgw",
        )

        ev_intl = parse_order_email(
            account="alice@example.com",
            message_id="ryml-ua",
            thread_id="ryml-ua",
            from_header="Etsy <transaction@etsy.com>",
            subject="Your Etsy order shipped",
            date_header="Wed, 05 Aug 2026 10:00:00 +0000",
            html_body='<a href="https://ryml.me/?LP060261989UA&cxRrO9SgXgw">Track parcel</a>',
        )
        self.assertIsNotNone(ev_intl)
        self.assertEqual(ev_intl.tracking_number, "LP060261989UA")
        self.assertEqual(ev_intl.tracking_url, "https://ryml.me/?LP060261989UA&cxRrO9SgXgw")

        html = str(load_worker_assets()["html"])
        for marker in ("sheet-chrome", "sheet-scroll", "sheet-open", "100dvh", "resolveTrackingUrl", "pwa-standalone", "display-mode: standalone"):
            self.assertIn(marker, html)



    def test_config_loader_and_anti_billing_cooldown_and_leak_guard(self) -> None:
        cfg_file = Path(self.tmp.name) / "config.json"
        cfg_file.write_text(
            json.dumps(
                {
                    "worker_url": "https://order-tracker.example.workers.dev",
                    "icloud_account": "alice@icloud.example",
                    "gmail_accounts": ["alice@example.com", "shopper@example.com"],
                    "accounts": [
                        {"email": "alice@icloud.example", "label": "iCloud", "color": "#3b82f6"},
                        {"email": "alice@example.com", "label": "Personal", "color": "not-a-hex"},
                    ],
                }
            ),
            encoding="utf-8",
        )
        self.assertEqual(get_icloud_account(cfg_file), "alice@icloud.example")
        self.assertEqual(get_gmail_accounts(cfg_file), ["alice@example.com", "shopper@example.com"])
        ui = get_ui_accounts(cfg_file)
        self.assertEqual(len(ui), 2)
        self.assertEqual(ui[0]["color"], "#3b82f6")
        self.assertTrue(ui[1]["color"].startswith("#") and len(ui[1]["color"]) == 7)
        self.assertEqual(get_all_user_emails(cfg_file), {"alice@icloud.example", "alice@example.com", "shopper@example.com"})

        worker_src = (Path(__file__).resolve().parent.parent / "worker" / "src" / "index.js").read_text(encoding="utf-8")
        schema_src = (Path(__file__).resolve().parent.parent / "worker" / "schema.sql").read_text(encoding="utf-8")
        self.assertIn("CREATE TABLE IF NOT EXISTS daily_quota", schema_src)
        self.assertIn("CREATE TABLE IF NOT EXISTS seen_emails", schema_src)
        for marker in (
            "SYNC_COOLDOWN_SECONDS",
            "MAX_SYNCS_PER_DAY",
            "MAX_TOTAL_ORDERS",
            "MAX_DAILY_API_REQUESTS",
            "MAX_DAILY_D1_WRITES",
            "MAX_DAILY_D1_READS",
            "READ_BURST_LIMIT",
            "PATCH_BURST_LIMIT",
            "PAGE_BURST_LIMIT",
            "MANUAL_REFRESH_COOLDOWN_MS",
            "Cooldown active",
            "/api/usage",
            "/api/cloud-sync",
            "APP_HTML_TEMPLATE",
        ):
            self.assertIn(marker, worker_src)

        root = Path(__file__).resolve().parent.parent
        tracked_files = [
            root / "README.md",
            root / "config.example.json",
            root / "worker" / "wrangler.example.jsonc",
            root / "worker" / "schema.sql",
            *sorted((root / "worker" / "src").glob("*.js")),
            *sorted((root / "sync").glob("*.py")),
            *sorted((root / "tests").glob("*.py")),
        ]
        forbidden = [base64.b64decode(tok).decode("utf-8") for tok in ['ZWx4cnJy', 'ZXBoZXJycnM=', 'ZWx4ci1vcmRlcnM=', 'NGFiNzczOTg=', 'MzhhMzBlYTc=', 'cGF0aWVudC1ib2F0', 'eXZoYy14d3Ri']]
        for path in tracked_files:
            if not path.exists():
                continue
            content = path.read_text(encoding="utf-8").lower()
            for secret in forbidden:
                self.assertNotIn(secret, content, f"Personal literal {secret!r} leaked into {path.name}")

    def test_relay_retailer_extraction_delivery_merge_and_cross_border_handoff(self) -> None:
        # 1) ASOS order confirmation + Relay pre-advice + Relay scheduled ETA + Relay delivery without brand in subject
        ev_asos_conf = parse_order_email(
            account="alice@example.com",
            message_id="as-1",
            thread_id="as-1",
            from_header="ASOS <orders@asos.com>",
            subject="Thanks for your order!",
            date_header="Wed, 10 Jun 2026 08:00:00 +0000",
            html_body="<p>Order number: 1049667495</p><p>Items ordered</p><p>Estee Lauder Foundation</p>",
        )
        ev_relay_preadvice = parse_order_email(
            account="alice@example.com",
            message_id="rel-a1",
            thread_id="rel-a1",
            from_header="Relay <notifications@relaytech.co>",
            subject="Your ASOS parcel is being sent to Relay: Check your delivery or pickup options",
            date_header="Wed, 10 Jun 2026 08:04:00 +0000",
            html_body='<p>Your ASOS parcel will be delivered by Relay</p><p>Tracking no: RELR548X9TMJ</p><a href="https://u32227441.ct.sendgrid.net/ls/click?upn=abc">Track</a>',
        )
        ev_relay_eta = parse_order_email(
            account="alice@example.com",
            message_id="rel-a2",
            thread_id="rel-a2",
            from_header="Relay <notifications@relaytech.co>",
            subject="Your ASOS parcel is scheduled for delivery today",
            date_header="Fri, 12 Jun 2026 07:00:00 +0000",
            html_body="<p>Your ASOS order is scheduled to arrive today between 10:10 AM and 2:10 PM</p><p>Tracking no: RELR548X9TMJ</p>",
        )
        ev_relay_deliv = parse_order_email(
            account="alice@example.com",
            message_id="rel-a3",
            thread_id="rel-a3",
            from_header="Relay <notifications@relaytech.co>",
            subject="Your parcel has been delivered",
            date_header="Fri, 12 Jun 2026 13:22:00 +0000",
            html_body="<p>Enjoy your ASOS order !</p><p>Tracking no: RELR548X9TMJ</p>",
        )
        assert ev_asos_conf and ev_relay_preadvice and ev_relay_eta and ev_relay_deliv
        self.assertEqual(ev_relay_preadvice.status, "shipped")
        self.assertEqual(ev_relay_preadvice.retailer, "ASOS")
        self.assertEqual(ev_relay_preadvice.tracking_number, "RELR548X9TMJ")
        self.assertEqual(ev_relay_eta.estimated_delivery, "Today, 10:10 AM–2:10 PM")
        self.assertEqual(ev_relay_deliv.retailer, "ASOS")

        merged_asos = merge_events([ev_asos_conf, ev_relay_preadvice, ev_relay_eta, ev_relay_deliv])
        self.assertEqual(len(merged_asos), 1)
        self.assertEqual(merged_asos[0]["retailer"], "ASOS")
        self.assertEqual(merged_asos[0]["carrier"], "Relay")
        self.assertEqual(merged_asos[0]["tracking_number"], "RELR548X9TMJ")
        self.assertEqual(merged_asos[0]["status"], "delivered")
        self.assertEqual(merged_asos[0]["order_number"], "1049667495")

        # 2) Post-delivery review prompt "how did it go?" is filtered out
        self.assertIsNone(
            parse_order_email(
                account="shopper@example.com",
                message_id="loox-1",
                thread_id="loox-1",
                from_header="ExampleBrand <no-reply@loox.io>",
                subject="Order #26675, how did it go?",
                date_header="Fri, 27 Nov 2026 12:00:00 +0000",
                plain_body="Share how things look and feel.",
            )
        )

        # 3) Rule D1 (tracking-less Relay delivery folds onto RELR shipment) + Rule D2 (anonymous Relay links to unique 4PX cross-border order)
        ev_4px_ship = parse_order_email(
            account="shopper@example.com",
            message_id="kb-1",
            thread_id="kb-1",
            from_header="ExampleCraft <support@examplecraft.com>",
            subject="Shipping update for order #26675",
            date_header="Thu, 29 Oct 2026 10:00:00 +0000",
            html_body="<p>Order #26675</p><p>4PX tracking number: 4PX3003314285320CN</p><p>Items in this shipment</p><p>Cosplay Accessory Set</p>",
        )
        ev_rel_anon_1 = parse_order_email(
            account="shopper@example.com",
            message_id="rel-b1",
            thread_id="rel-b1",
            from_header="Relay <notifications@relaytech.co>",
            subject="Your  order will be delivered by Relay: your nearest shop is just round the corner",
            date_header="Thu, 29 Oct 2026 15:00:00 +0000",
            html_body='<p>Tracking no: RELR4GJ3CGPF</p><a href="https://u32227441.ct.sendgrid.net/ls/click?upn=xyz">Track</a>',
        )
        ev_rel_anon_2 = parse_order_email(
            account="shopper@example.com",
            message_id="rel-b2",
            thread_id="rel-b2",
            from_header="Relay <notifications@relaytech.co>",
            subject="Your parcel has been delivered",
            date_header="Fri, 30 Oct 2026 18:00:00 +0000",
            html_body="<p>Enjoy your order!</p><p>Your order was delivered.</p>",
        )
        assert ev_4px_ship and ev_rel_anon_1 and ev_rel_anon_2
        self.assertEqual(ev_rel_anon_1.retailer, "Relay")
        self.assertEqual(ev_rel_anon_1.status, "shipped")
        self.assertEqual(ev_rel_anon_2.retailer, "Relay")

        merged_xb = merge_events([ev_4px_ship, ev_rel_anon_1, ev_rel_anon_2])
        self.assertEqual(len(merged_xb), 1)
        xb = merged_xb[0]
        self.assertEqual(xb["retailer"], "ExampleCraft")
        self.assertEqual(xb["carrier"], "Relay")
        self.assertEqual(xb["tracking_number"], "RELR4GJ3CGPF")
        self.assertEqual(xb["status"], "delivered")
        self.assertEqual(xb["order_number"], "26675")

    def test_delta_sync_watermarks_and_changed_order_diff(self) -> None:
        cache_path = Path(self.tmp.name) / "cache.sqlite"
        cache_conn = _open_cache(cache_path)
        try:
            ref_now = datetime(2026, 11, 29, 20, 0, tzinfo=timezone.utc)
            self.assertEqual(get_sync_lookback_days(cache_conn, "alice@example.com", max_days=183, now_dt=ref_now), (183, True))

            # Fallback to MAX(cached_emails.fetched_at) when sync_watermarks has no row yet
            cache_conn.execute(
                """
                INSERT INTO cached_emails (
                    account, message_id, thread_id, from_header, subject, date_header,
                    internal_ms, plain_body, html_body, fetched_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "alice@example.com",
                    "m1",
                    "t1",
                    "Shop <orders@shop.com>",
                    "Order #1",
                    "Sun, 29 Nov 2026 15:00:00 +0000",
                    "",
                    "",
                    "",
                    (ref_now - timedelta(hours=3)).isoformat(),
                ),
            )
            cache_conn.commit()
            self.assertEqual(get_sync_lookback_days(cache_conn, "alice@example.com", max_days=183, now_dt=ref_now), (2, False))

            # Explicit watermark 10 days old -> 10 + 2 overlap days, unless full=True
            record_sync_watermark(cache_conn, "alice@example.com", full=False, now_dt=ref_now - timedelta(days=10))
            self.assertEqual(get_sync_lookback_days(cache_conn, "alice@example.com", max_days=183, now_dt=ref_now), (12, False))
            self.assertEqual(get_sync_lookback_days(cache_conn, "alice@example.com", max_days=183, full=True, now_dt=ref_now), (183, True))
        finally:
            cache_conn.close()

        base_order = {
            "id": "ord-diff-1",
            "account": "alice@example.com",
            "retailer": "Apple",
            "order_number": "W100",
            "title": "USB-C Cable",
            "status": "ordered",
            "carrier": None,
            "tracking_number": None,
            "tracking_url": None,
            "order_date": "2026-11-28",
            "last_update_date": "2026-11-28T10:00:00Z",
            "estimated_delivery": None,
            "delivered_date": None,
            "total_amount": "£19.00",
            "image_url": None,
            "items_json": json.dumps([{"name": "USB-C Cable", "qty": 1, "variant": None, "price": "£19.00", "image_url": None}]),
            "email_count": 1,
            "last_subject": "Order confirmed",
        }
        self.assertEqual([o["id"] for o in diff_changed_orders(self.conn, [base_order])], ["ord-diff-1"])
        upsert_orders(self.conn, [base_order], ["alice@example.com"], full_sync=False)
        self.assertEqual(diff_changed_orders(self.conn, [dict(base_order)]), [])

        updated_order = dict(base_order)
        updated_order["status"] = "shipped"
        updated_order["carrier"] = "DPD"
        updated_order["tracking_number"] = "15509988776655"
        updated_order["estimated_delivery"] = "Tomorrow"
        new_order = dict(base_order, id="ord-diff-2", order_number="W101")
        changed_ids = [o["id"] for o in diff_changed_orders(self.conn, [dict(base_order), updated_order, new_order])]
        self.assertEqual(changed_ids, ["ord-diff-1", "ord-diff-2"])

        # Delivering an order with an existing estimated_delivery clears ETA in SQLite and avoids phantom diffs
        upsert_orders(self.conn, [updated_order], ["alice@example.com"], full_sync=False)
        delivered_order = dict(updated_order, status="delivered", estimated_delivery=None, delivered_date="2026-11-30")
        self.assertEqual([o["id"] for o in diff_changed_orders(self.conn, [delivered_order])], ["ord-diff-1"])
        upsert_orders(self.conn, [delivered_order], ["alice@example.com"], full_sync=False)
        row_eta = self.conn.execute("SELECT estimated_delivery FROM orders WHERE id = ?", ("ord-diff-1",)).fetchone()[0]
        self.assertIsNone(row_eta)
        # Re-checking with None on COALESCE fields must not report phantom changes
        partial_order = dict(delivered_order, total_amount=None, carrier=None, order_date="2026-11-29")
        self.assertEqual(diff_changed_orders(self.conn, [partial_order]), [])

        # sync_orders --push skips push_to_worker when delta diff is empty
        with (
            patch("sync.sync_orders.get_gmail_accounts", return_value=["alice@example.com"]),
            patch("sync.sync_orders.get_icloud_account", return_value=""),
            patch("sync.sync_orders.fetch_gmail_events", return_value=[]),
            patch("sync.sync_orders.merge_events", return_value=[dict(partial_order)]),
            patch("sync.sync_orders.DEFAULT_DB_PATH", Path(self.tmp.name) / "empty_push.sqlite"),
            patch("sync.sync_orders.push_to_worker") as mock_push,
        ):
            init_db(Path(self.tmp.name) / "empty_push.sqlite").close()
            import sync.sync_orders as sync_orders_mod
            upsert_conn = init_db(Path(self.tmp.name) / "empty_push.sqlite")
            upsert_orders(upsert_conn, [delivered_order], ["alice@example.com"], full_sync=False)
            upsert_conn.close()
            self.assertEqual(sync_orders_mod.main(["--accounts", "gmail", "--push"]), 0)
            mock_push.assert_not_called()

    def test_gmail_imap_helpers_mocked_sync_and_missing_creds_hint(self) -> None:
        self.assertEqual(_quote_imap_string('a "b" \\ c'), '"a \\"b\\" \\\\ c"')
        self.assertEqual(_xgm_id_to_hex("1853057491234567890"), f"{1853057491234567890:016x}")
        self.assertEqual(
            _parse_imap_internaldate_ms('1 (UID 42 INTERNALDATE " 9-Nov-2026 14:20:05 +0000" BODY[] {10}'),
            str(int(datetime(2026, 11, 9, 14, 20, 5, tzinfo=timezone.utc).timestamp() * 1000)),
        )

        class FakeMailboxIMAP:
            def __init__(self, lines: list[bytes]) -> None:
                self._lines = lines

            def list(self):
                return ("OK", self._lines)

        self.assertEqual(
            _discover_gmail_all_mail(
                FakeMailboxIMAP([
                    b'(\\HasNoChildren) "/" "INBOX"',
                    b'(\\All \\HasNoChildren) "/" "[Gmail]/Todos os e-mails"',
                ])
            ),
            "[Gmail]/Todos os e-mails",
        )
        self.assertEqual(
            _discover_gmail_all_mail(
                FakeMailboxIMAP([
                    b'(\\HasNoChildren) "/" "INBOX"',
                    b'(\\HasNoChildren) "/" "[Gmail]/All Mail"',
                ])
            ),
            "[Gmail]/All Mail",
        )

        with patch.dict(os.environ, {"GMAIL_APP_PASSWORD_ALICE_EXAMPLE_COM": " abcd efgh ijkl mnop "}):
            self.assertEqual(get_gmail_app_password("alice@example.com"), "abcdefghijklmnop")

        # Full mocked IMAP4_SSL fetch skipping cached hex ID and parsing uncached message via BODY.PEEK[]
        cached_dec = "1850000000000000001"
        fresh_dec = "1850000000000000002"
        cached_hex = _xgm_id_to_hex(cached_dec)
        fresh_hex = _xgm_id_to_hex(fresh_dec)
        fresh_thrid_dec = "1850000000000000099"
        fresh_thrid_hex = _xgm_id_to_hex(fresh_thrid_dec)

        cache_path = Path(self.tmp.name) / "gmail_imap_cache.sqlite"
        conn = _open_cache(cache_path)
        now_dt = datetime.now(timezone.utc)
        recent_rfc2822 = now_dt.strftime("%a, %d %b %Y %H:%M:%S +0000")
        internal_str = now_dt.strftime("%d-%b-%Y %H:%M:%S +0000")
        conn.execute(
            """
            INSERT INTO cached_emails (
                account, message_id, thread_id, from_header, subject, date_header,
                internal_ms, plain_body, html_body, fetched_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "alice@example.com",
                cached_hex,
                cached_hex,
                "OldShop <orders@oldshop.com>",
                "Your OldShop order #OLD-1 is confirmed",
                recent_rfc2822,
                str(int(now_dt.timestamp() * 1000)),
                "Items ordered\nOld Item",
                "",
                now_dt.isoformat(),
            ),
        )
        conn.commit()
        conn.close()

        raw_email = (
            f"From: NewShop <orders@newshop.com>\r\n"
            f"Subject: Your NewShop order #NEW-77 is confirmed\r\n"
            f"Date: {recent_rfc2822}\r\n"
            f"Content-Type: text/plain; charset=utf-8\r\n"
            f"\r\n"
            f"Order #NEW-77\r\nItems ordered\r\nMerino Beanie\r\nOrder total: £25.00\r\n"
        ).encode("utf-8")

        fetch_calls: list[tuple[str, str]] = []
        search_calls: list[tuple] = []

        class MockIMAP4SSL:
            def __init__(self, host: str, port: int) -> None:
                self.logged_in = False
                self.selected_box = None
                self.logged_out = False

            def login(self, user: str, pw: str):
                assert user == "alice@example.com" and pw == "abcdefghijklmnop"
                self.logged_in = True
                return ("OK", [b"Logged in"])

            def list(self):
                return ("OK", [b'(\\All \\HasNoChildren) "/" "[Gmail]/All Mail"'])

            def select(self, mailbox: str, readonly: bool = False):
                assert readonly is True
                self.selected_box = mailbox
                return ("OK", [b"2"])

            def uid(self, cmd: str, *args):
                if cmd == "search":
                    search_calls.append(args)
                    if len(search_calls) == 1:
                        return ("OK", [b"101 102"])
                    return ("OK", [b""])
                if cmd == "fetch":
                    batch, spec = args[0], args[1]
                    fetch_calls.append((batch, spec))
                    if "BODY.PEEK[]" in spec:
                        assert batch == "102"
                        meta = (
                            f'2 (UID 102 X-GM-MSGID {fresh_dec} X-GM-THRID {fresh_thrid_dec} '
                            f'INTERNALDATE "{internal_str}" BODY[] {{{len(raw_email)}}}'
                        ).encode("ascii")
                        return ("OK", [(meta, raw_email), b")"])
                    return (
                        "OK",
                        [
                            f"1 (X-GM-MSGID {cached_dec} X-GM-THRID {cached_dec} UID 101)".encode("ascii"),
                            f"2 (X-GM-MSGID {fresh_dec} X-GM-THRID {fresh_thrid_dec} UID 102)".encode("ascii"),
                        ],
                    )
                raise AssertionError(f"Unexpected cmd {cmd}")

            def logout(self):
                self.logged_out = True
                return ("BYE", [b"Logout"])

        with (
            patch.dict(os.environ, {"GMAIL_APP_PASSWORD_ALICE_EXAMPLE_COM": "abcd efgh ijkl mnop"}),
            patch("sync.gmail_client.imaplib.IMAP4_SSL", MockIMAP4SSL),
        ):
            events = fetch_gmail_events(["alice@example.com"], days=30, cache_path=cache_path)

        self.assertTrue(any("X-GM-RAW" in c for c in search_calls))
        self.assertTrue(any("BODY.PEEK[]" in spec for _, spec in fetch_calls))
        by_mid = {ev.message_id: ev for ev in events}
        self.assertIn(cached_hex, by_mid)
        self.assertIn(fresh_hex, by_mid)
        self.assertEqual(by_mid[fresh_hex].thread_id, fresh_thrid_hex)
        self.assertEqual(by_mid[fresh_hex].order_number, "NEW-77")
        self.assertEqual(by_mid[fresh_hex].title, "Merino Beanie")

        # Verify watermark written so next run is a 2d delta
        check_conn = _open_cache(cache_path)
        try:
            self.assertEqual(get_sync_lookback_days(check_conn, "alice@example.com", max_days=183), (2, False))
        finally:
            check_conn.close()

        # Verify graceful per-account fallback when no App Password & CLI lacks credentials:
        # warns clearly mentioning Keychain service, keeps watermark unset, and preserves cached emails.
        missing_cache = Path(self.tmp.name) / "missing_creds.sqlite"
        mconn = _open_cache(missing_cache)
        mconn.execute(
            """
            INSERT INTO cached_emails (
                account, message_id, thread_id, from_header, subject, date_header,
                internal_ms, plain_body, html_body, fetched_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "missing@example.com",
                "m-cached-1",
                "t-cached-1",
                "Shop <orders@shop.com>",
                "Your Shop order #MC-9 is confirmed",
                recent_rfc2822,
                str(int(now_dt.timestamp() * 1000)),
                "Order #MC-9\nItems ordered\nCached Scarf",
                "",
                now_dt.isoformat(),
            ),
        )
        mconn.commit()
        mconn.close()

        warn_buf = io.StringIO()
        with (
            patch.dict(os.environ, {"GMAIL_APP_PASSWORD": ""}, clear=False),
            patch(
                "sync.gmail_client.subprocess.run",
                side_effect=[
                    subprocess.CompletedProcess(["security"], 44, "", "SecKeychainSearchCopyNext: item not found"),
                    subprocess.CompletedProcess(["gmail"], 1, "", "failed to obtain credentials: no credentials found"),
                ],
            ),
            contextlib.redirect_stdout(warn_buf),
        ):
            fallback_events = fetch_gmail_events(["missing@example.com"], days=30, cache_path=missing_cache)

        self.assertIn("order-tracker-gmail", warn_buf.getvalue())
        self.assertIn("using cached emails", warn_buf.getvalue())
        self.assertEqual(len(fallback_events), 1)
        self.assertEqual(fallback_events[0].order_number, "MC-9")

        wconn = _open_cache(missing_cache)
        try:
            row = wconn.execute(
                "SELECT last_synced_at FROM sync_watermarks WHERE account = ?",
                ("missing@example.com",),
            ).fetchone()
            self.assertIsNone(row)
        finally:
            wconn.close()

    def test_launchd_plist_builder_and_log_trimming(self) -> None:
        fake_root = Path(self.tmp.name) / "order-tracker"
        default_plist = build_plist_dict(fake_root, "/usr/bin/python3")
        self.assertEqual(default_plist["StartInterval"], 3600)

        plist_dict = build_plist_dict(fake_root, "/usr/bin/python3", interval_seconds=7200)
        self.assertEqual(plist_dict["Label"], LAUNCHD_LABEL)
        self.assertEqual(plist_dict["StartInterval"], 7200)
        self.assertTrue(plist_dict["RunAtLoad"])
        self.assertEqual(plist_dict["ProgramArguments"], ["/usr/bin/python3", "-m", "sync.launchd_setup", "run-scheduled"])
        self.assertEqual(plist_dict["WorkingDirectory"], str(fake_root.resolve()))
        self.assertTrue(plist_dict["StandardOutPath"].endswith("/data/sync.log"))

        raw_xml = plistlib.dumps(plist_dict)
        round_trip = plistlib.loads(raw_xml)
        self.assertEqual(round_trip, plist_dict)

        log_path = Path(self.tmp.name) / "sync.log"
        lines = [f"2026-11-30 line {i:03d} ok\n" for i in range(80)]
        log_path.write_text("".join(lines), encoding="utf-8")
        self.assertGreater(log_path.stat().st_size, 500)
        trim_log_if_needed(log_path, max_bytes=500, keep_bytes=250)
        trimmed = log_path.read_text(encoding="utf-8")
        self.assertLessEqual(len(trimmed.encode("utf-8")), 250)
        self.assertTrue(trimmed.startswith("2026-11-30 line "))
        self.assertIn("line 079 ok", trimmed)

    def test_postnl_recognition_and_kit_registered_marks_delivered(self) -> None:
        self.assertEqual(
            build_canonical_tracking_url("PostNL", "3SEXAMPLE123456", None),
            "https://www.internationalparceltracking.com/#/search?barcode=3SEXAMPLE123456",
        )
        ev_barcode = parse_order_email(
            account="alice@example.com",
            message_id="pnl-1",
            thread_id="pnl-1",
            from_header="PostNL <noreply@postnl.nl>",
            subject="Your parcel is on its way",
            date_header="Sun, 22 Nov 2026 10:00:00 +0000",
            plain_body="Tracking number: 3SEXAMPLE123456",
        )
        assert ev_barcode is not None
        self.assertEqual(ev_barcode.carrier, "PostNL")
        self.assertEqual(ev_barcode.tracking_number, "3SEXAMPLE123456")
        self.assertEqual(
            ev_barcode.tracking_url,
            "https://www.internationalparceltracking.com/#/search?barcode=3SEXAMPLE123456",
        )

        ev_conf = parse_order_email(
            account="alice@example.com",
            message_id="23m-1",
            thread_id="23m-1",
            from_header="23andMe <donotreply@23andme.com>",
            subject="23andMe Order Confirmation (M1192793386175898)",
            date_header="Fri, 20 Nov 2026 20:36:21 +0000",
            plain_body="Order M1192793386175898\nItems ordered\nPremium Ancestry + Health Membership",
        )
        ev_ship = parse_order_email(
            account="alice@example.com",
            message_id="23m-2",
            thread_id="23m-2",
            from_header="23andMe <donotreply@23andme.com>",
            subject="Your 23andMe order has shipped (M1192793386175898)",
            date_header="Mon, 23 Nov 2026 12:38:12 +0000",
            plain_body="Your order is on the way. Your order has shipped via PostNL.",
        )
        ev_reg = parse_order_email(
            account="alice@example.com",
            message_id="23m-3",
            thread_id="23m-3",
            from_header="23andMe <donotreply@23andme.com>",
            subject="Your kit has been registered",
            date_header="Wed, 25 Nov 2026 14:23:34 +0000",
            plain_body="You have successfully registered your kit. We're waiting to receive your kit at the lab.",
        )
        assert ev_conf and ev_ship and ev_reg
        self.assertEqual(ev_ship.carrier, "PostNL")
        self.assertEqual(ev_reg.status, "delivered")

        merged = merge_events([ev_conf, ev_ship, ev_reg])
        self.assertEqual(len(merged), 1)
        m = merged[0]
        self.assertEqual(m["retailer"], "23andMe")
        self.assertEqual(m["carrier"], "PostNL")
        self.assertEqual(m["status"], "delivered")
        self.assertEqual(m["delivered_date"], "2026-11-25")
        self.assertEqual(m["title"], "Premium Ancestry + Health Membership")

    def test_worker_cloud_sync_js_modules_and_parser_parity(self) -> None:
        import re as _re

        jsc_bin = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc"
        if not Path(jsc_bin).exists():
            self.skipTest("macOS jsc not present")

        worker_dir = Path(__file__).resolve().parent.parent / "worker" / "src"
        imap_src = (worker_dir / "imap.js").read_text(encoding="utf-8")
        parser_src = (worker_dir / "parser.js").read_text(encoding="utf-8")
        cloud_src = (worker_dir / "cloud_sync.js").read_text(encoding="utf-8")
        index_html = str(load_worker_assets()["html"])

        def _strip_esm(src: str) -> str:
            s = _re.sub(r"^\s*import\s+[^;]+;\s*$", "", src, flags=_re.M)
            s = _re.sub(r"\bexport\s+(?=(?:async\s+)?function\b|const\b|let\b|default\b)", "", s)
            return s

        start = index_html.index("<script>") + len("<script>")
        end = index_html.index("</script>", start)
        ui_js = "function _uiSyntaxCheck() {\n" + index_html[start:end] + "\n}\n"

        # Syntax check index.js <script> and combined cloud_sync + dependencies
        bundle_src = "\n".join([_strip_esm(imap_src), _strip_esm(parser_src), _strip_esm(cloud_src)])
        for label, src in (("ui", ui_js), ("cloud_sync_bundle", bundle_src)):
            tmp_js = Path(self.tmp.name) / f"{label}.js"
            tmp_js.write_text(src, encoding="utf-8")
            res = subprocess.run([jsc_bin, str(tmp_js)], capture_output=True, text=True, check=False)
            self.assertEqual(res.returncode, 0, f"{label} syntax failed: {res.stderr or res.stdout}")

        expected_xgm_hex = f"{1853057491234567890:016x}"
        b64_utf8_msg = base64.b64encode("Items ordered\nCanvas Tote Bag\nOrder total: £24.50".encode("utf-8")).decode("ascii")
        # Minimal Web API shims for standalone macOS jsc (Workers V8 provides these natively)
        jsc_shims = """
        if (typeof TextEncoder === "undefined") {
          globalThis.TextEncoder = class {
            encode(str) {
              var utf8 = unescape(encodeURIComponent(String(str)));
              var out = new Uint8Array(utf8.length);
              for (var i = 0; i < utf8.length; i++) out[i] = utf8.charCodeAt(i);
              return out;
            }
          };
        }
        if (typeof TextDecoder === "undefined") {
          globalThis.TextDecoder = class {
            constructor(enc) { this.enc = String(enc || "utf-8").toLowerCase(); }
            decode(bytes) {
              var s = "";
              for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
              if (this.enc === "iso-8859-1" || this.enc === "latin1") return s;
              try { return decodeURIComponent(escape(s)); } catch (_) { return s; }
            }
          };
        }
        if (typeof URL === "undefined") {
          globalThis.URL = class {
            constructor(raw) {
              var m = String(raw).match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)?\\/\\/([^/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/);
              if (!m) throw new Error("Invalid URL");
              this.protocol = m[1] || "";
              this.hostname = (m[2] || "").split(":")[0];
              this.pathname = m[3] || "/";
              this.search = m[4] || "";
              var qs = this.search.slice(1);
              var map = {};
              if (qs) {
                qs.split("&").forEach(function (kv) {
                  var parts = kv.split("=");
                  if (parts[0]) map[decodeURIComponent(parts[0])] = decodeURIComponent(parts.slice(1).join("="));
                });
              }
              this.searchParams = { get: function (k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; } };
            }
            toString() { return this.protocol + "//" + this.hostname + this.pathname + this.search; }
          };
        }
        """
        # Behavioral parity test in jsc for imap.js + parser.js
        harness = "\n".join(
            [
                jsc_shims,
                _strip_esm(imap_src),
                _strip_esm(parser_src),
                f"""
                function assertEq(a, b, msg) {{
                  if (a !== b) throw new Error((msg || "assertEq") + ": expected " + JSON.stringify(b) + ", got " + JSON.stringify(a));
                }}
                assertEq(xgmIdToHex("1853057491234567890"), "{expected_xgm_hex}", "xgmIdToHex");
                assertEq(decodeMimeHeader("=?UTF-8?Q?Your_ASOS_order_=C2=A324.50?="), "Your ASOS order £24.50", "decodeMimeHeader Q");
                assertEq(decodeMimeHeader("=?UTF-8?B?Um95YWwgTWFpbCDwn5Om?="), "Royal Mail 📦", "decodeMimeHeader B");
                assertEq(sanitizePrivacy("10 Road SW1A 1AA card ending in 4242 +44 7700 900123"), "10 Road card", "sanitizePrivacy");
                assertEq(
                  buildCanonicalTrackingUrl("Royal Mail", "ZK547519945GB", "https://www.royalmail.com/track-your-item"),
                  "https://www.royalmail.com/track-your-item#/tracking-results/ZK547519945GB",
                  "Royal Mail canonical URL"
                );
                assertEq(
                  buildCanonicalTrackingUrl("PostNL", "3SEXAMPLE123456", null),
                  "https://www.internationalparceltracking.com/#/search?barcode=3SEXAMPLE123456",
                  "PostNL canonical URL"
                );

                const promoEv = parseOrderEmail({{
                  account: "alice@example.com",
                  messageId: "p1",
                  threadId: "p1",
                  fromHeader: "Shop <promo@shop.com>",
                  subject: "Black Friday: 20% off your order!",
                  dateHeader: "Sat, 28 Nov 2026 12:00:00 +0000",
                  plainBody: "Minimum order value £30",
                }});
                assertEq(promoEv, null, "Reject promo noise");

                const relayEv = parseOrderEmail({{
                  account: "alice@example.com",
                  messageId: "r1",
                  threadId: "r1",
                  fromHeader: "Relay <notifications@relaytech.co>",
                  subject: "Your parcel has been delivered",
                  dateHeader: "Fri, 12 Jun 2026 13:22:00 +0000",
                  htmlBody: "<p>Enjoy your ASOS order !</p><p>Tracking no: RELR548X9TMJ</p>",
                }});
                assertEq(relayEv && relayEv.retailer, "ASOS", "Relay ASOS retailer");
                assertEq(relayEv && relayEv.carrier, "Relay", "Relay carrier");
                assertEq(relayEv && relayEv.status, "delivered", "Relay delivered");
                assertEq(relayEv && relayEv.tracking_number, "RELR548X9TMJ", "Relay tracking");

                const kitEv = parseOrderEmail({{
                  account: "alice@example.com",
                  messageId: "k1",
                  threadId: "k1",
                  fromHeader: "23andMe <donotreply@23andme.com>",
                  subject: "Your kit has been registered",
                  dateHeader: "Wed, 25 Nov 2026 14:23:34 +0000",
                  plainBody: "You have successfully registered your kit.",
                }});
                assertEq(kitEv && kitEv.status, "delivered", "Kit registered -> delivered");

                const rawMime = [
                  "From: Shop <orders@shop.com>",
                  "Subject: =?UTF-8?Q?Order_#AB-99_confirmed?=",
                  "Date: Sun, 29 Nov 2026 12:00:00 +0000",
                  "MIME-Version: 1.0",
                  'Content-Type: multipart/alternative; boundary="bnd123"',
                  "",
                  "--bnd123",
                  "Content-Type: text/plain; charset=utf-8",
                  "Content-Transfer-Encoding: base64",
                  "",
                  "{b64_utf8_msg}",
                  "--bnd123--",
                ].join("\\r\\n");
                const parsedMime = parseRawEmail(rawMime);
                assertEq(parsedMime.subject, "Order #AB-99 confirmed", "MIME multipart subject");
                const mimeEv = parseOrderEmail({{
                  account: "alice@example.com",
                  messageId: "m1",
                  threadId: "m1",
                  fromHeader: parsedMime.from,
                  subject: parsedMime.subject,
                  dateHeader: parsedMime.date,
                  plainBody: parsedMime.plainBody,
                  htmlBody: parsedMime.htmlBody,
                }});
                assertEq(mimeEv && mimeEv.order_number, "AB-99", "Parsed order number from MIME");
                assertEq(mimeEv && mimeEv.title, "Canvas Tote Bag", "Parsed title from MIME");
                print("JSC_PARITY_OK");
                """,
            ]
        )
        parity_file = Path(self.tmp.name) / "parity_test.js"
        parity_file.write_text(harness, encoding="utf-8")
        res = subprocess.run([jsc_bin, str(parity_file)], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, f"jsc parity test failed: {res.stderr or res.stdout}")
        self.assertIn("JSC_PARITY_OK", res.stdout)

    def test_worker_ui_refresh_button_calls_cloud_sync(self) -> None:
        jsc_bin = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc"
        if not Path(jsc_bin).exists():
            self.skipTest("macOS jsc not present")

        import re as _re

        raw_html = str(load_worker_assets()["html"])
        sample_accounts = [
            {"email": "a@icloud.com", "label": "iCloud", "color": "#3b82f6"},
            {"email": "b@gmail.com", "label": "GmailB", "color": "#af52de"},
            {"email": "c@gmail.com", "label": "GmailC", "color": "#30d158"},
        ]
        rendered_html = _re.sub(
            r"var CONFIGURED_ACCOUNTS = .*?;",
            lambda _: "var CONFIGURED_ACCOUNTS = " + json.dumps(sample_accounts).replace("<", "\\u003c") + ";",
            raw_html,
            count=1,
        )
        start = rendered_html.rindex("<script>") + len("<script>")
        end = rendered_html.index("</script>", start)
        ui_script = rendered_html[start:end]

        harness = """
        var __elements = Object.create(null);
        var __toasts = [];
        function makeMockEl(id) {
          var clsSet = new Set();
          var attrs = Object.create(null);
          var listeners = Object.create(null);
          var node = {
            id: id || "",
            children: [],
            parentNode: null,
            style: {},
            value: "",
            _textContent: "",
            attrs: attrs,
            listeners: listeners,
            classList: {
              add: function (c) { clsSet.add(c); },
              remove: function (c) { clsSet.delete(c); },
              contains: function (c) { return clsSet.has(c); },
              toggle: function (c, f) {
                if (f === undefined) {
                  if (clsSet.has(c)) clsSet.delete(c); else clsSet.add(c);
                } else if (f) clsSet.add(c); else clsSet.delete(c);
              }
            },
            setAttribute: function (k, v) { attrs[k] = String(v); },
            getAttribute: function (k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
            appendChild: function (child) { child.parentNode = node; node.children.push(child); return child; },
            removeChild: function (child) {
              var i = node.children.indexOf(child);
              if (i !== -1) node.children.splice(i, 1);
              child.parentNode = null;
              return child;
            },
            querySelector: function () { return null; },
            closest: function () { return null; },
            addEventListener: function (ev, fn) {
              if (!listeners[ev]) listeners[ev] = [];
              listeners[ev].push(fn);
            },
            dispatchEvent: function (ev) {
              (listeners[ev.type] || []).forEach(function (fn) { fn(ev); });
            }
          };
          Object.defineProperty(node, "firstChild", { get: function () { return node.children[0] || null; } });
          Object.defineProperty(node, "textContent", {
            get: function () { return node._textContent; },
            set: function (v) {
              node._textContent = String(v);
              if (id === "toast" && v) __toasts.push(String(v));
            }
          });
          return node;
        }
        function getEl(id) {
          if (!__elements[id]) __elements[id] = makeMockEl(id);
          return __elements[id];
        }
        var __docEl = makeMockEl("html");
        var __bodyEl = makeMockEl("body");
        globalThis.document = {
          documentElement: __docEl,
          body: __bodyEl,
          getElementById: getEl,
          querySelectorAll: function () { return []; },
          addEventListener: function () {},
          createElement: function (tag) { return makeMockEl(tag); },
          createTextNode: function (txt) { return { nodeType: 3, textContent: String(txt), parentNode: null }; }
        };
        globalThis.window = {
          scrollY: 0,
          pageYOffset: 0,
          addEventListener: function () {},
          scrollTo: function () {},
          matchMedia: function () { return { matches: false, addEventListener: function () {} }; }
        };
        var __ls = Object.create(null);
        globalThis.localStorage = {
          getItem: function (k) { return Object.prototype.hasOwnProperty.call(__ls, k) ? __ls[k] : null; },
          setItem: function (k, v) { __ls[k] = String(v); }
        };
        globalThis.setTimeout = function () { return 1; };
        globalThis.clearTimeout = function () {};
        globalThis.URLSearchParams = class {
          constructor(obj) { this.obj = obj || {}; }
          toString() {
            return Object.keys(this.obj).map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(this.obj[k])).join("&");
          }
        };
        var __cloudCalls = [];
        var __ordersCalls = [];
        var __holdFirstSyncResolve = null;
        globalThis.fetch = function (url, opts) {
          if (String(url).indexOf("/api/cloud-sync") === 0) {
            var body = JSON.parse((opts && opts.body) || "{}");
            __cloudCalls.push(body);
            if (__cloudCalls.length === 1) {
              return new Promise(function (resolve) {
                __holdFirstSyncResolve = function () {
                  resolve({
                    ok: true,
                    status: 200,
                    json: function () { return Promise.resolve({ ok: true, upserted: 1, remaining: 0 }); }
                  });
                };
              });
            }
            return Promise.resolve({
              ok: true,
              status: 200,
              json: function () { return Promise.resolve({ ok: true, upserted: 0, remaining: 0 }); }
            });
          }
          __ordersCalls.push(String(url));
          return Promise.resolve({
            ok: true,
            status: 200,
            json: function () {
              return Promise.resolve({
                orders: [],
                counts: { open: 0, past_2m: 0, past_6m: 0, archived: 0 },
                last_sync: { synced_at: "2026-12-02T12:00:00Z" }
              });
            }
          });
        };
        """ + "\n" + ui_script + "\n" + """
        (async function () {
          await Promise.resolve();
          await Promise.resolve();
          var initialOrdersCalls = __ordersCalls.length;
          if (initialOrdersCalls < 1) throw new Error("Expected initial loadOrders call");

          var refreshBtn = getEl("refreshBtn");
          refreshBtn.dispatchEvent({ type: "click" });
          if (!refreshBtn.classList.contains("spinning")) {
            throw new Error("Expected refreshBtn to spin immediately after first click");
          }
          if (__cloudCalls.length !== 1) {
            throw new Error("Expected first /api/cloud-sync call to start, got " + __cloudCalls.length);
          }

          // Second click while sync is still in flight must say Syncing inboxes, not cooldown
          refreshBtn.dispatchEvent({ type: "click" });
          if (__toasts[__toasts.length - 1] !== "Syncing inboxes\u2026") {
            throw new Error("Expected in-progress toast on second click, got " + JSON.stringify(__toasts));
          }

          // Release first in-flight cloud sync and wait for all 3 inboxes + reload
          __holdFirstSyncResolve();
          for (var i = 0; i < 30; i++) await Promise.resolve();

          if (__cloudCalls.length !== 3) {
            throw new Error("Expected 3 /api/cloud-sync calls, got " + JSON.stringify(__cloudCalls));
          }
          if (__cloudCalls[0].account !== "a@icloud.com" || __cloudCalls[0].finalize !== false) {
            throw new Error("Unexpected 1st cloud-sync payload: " + JSON.stringify(__cloudCalls[0]));
          }
          if (__cloudCalls[2].account !== "c@gmail.com" || __cloudCalls[2].finalize !== true) {
            throw new Error("Unexpected 3rd cloud-sync payload: " + JSON.stringify(__cloudCalls[2]));
          }
          if (__ordersCalls.length <= initialOrdersCalls) {
            throw new Error("Expected loadOrders reload after cloud sync completed");
          }
          if (__toasts[__toasts.length - 1] !== "Synced \u00b7 1 updated") {
            throw new Error("Unexpected final toast: " + JSON.stringify(__toasts));
          }
          print("UI_REFRESH_OK");
        })().catch(function (err) {
          print("UI_REFRESH_ERR: " + String(err) + "\\n" + (err && err.stack ? err.stack : ""));
          throw err;
        });
        """
        ui_test_file = Path(self.tmp.name) / "ui_refresh_test.js"
        ui_test_file.write_text(harness, encoding="utf-8")
        res = subprocess.run([jsc_bin, str(ui_test_file)], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, f"jsc UI refresh test failed: {res.stderr or res.stdout}")
        self.assertIn("UI_REFRESH_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()
