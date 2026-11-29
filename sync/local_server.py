"""Local preview HTTP server mirroring the Cloudflare Worker API and serving its exact PWA UI."""

from __future__ import annotations

import argparse
import base64
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from .config import get_ui_accounts
from .storage import DEFAULT_DB_PATH, init_db, patch_order, query_orders

PROJECT_ROOT = Path(__file__).resolve().parent.parent
WORKER_JS_PATH = PROJECT_ROOT / "worker" / "src" / "index.js"


def load_worker_assets() -> dict[str, bytes | str]:
    """Extract APP_HTML_TEMPLATE, MANIFEST_JSON, ICON_180_B64, ICON_SVG directly from worker/src/index.js."""
    src = WORKER_JS_PATH.read_text(encoding="utf-8")

    html_m = re.search(r"export const APP_HTML_TEMPLATE = `([\s\S]*?)`;", src)
    if not html_m:
        html_m = re.search(r"export function renderAppHtml\([^)]*\)\s*\{\s*return `([\s\S]*?)`;\s*\}", src)
    icon_b64_m = re.search(r'export const ICON_180_B64 =\s*"([^"]+)";', src)
    icon_svg_m = re.search(r"export const ICON_SVG = `([\s\S]*?)`;", src)
    manifest_m = re.search(r"export const MANIFEST_JSON = JSON\.stringify\((\{[\s\S]*?\})\);", src)

    if not html_m or not icon_b64_m or not icon_svg_m or not manifest_m:
        raise RuntimeError("Failed to extract static assets from worker/src/index.js")

    accounts_json = json.dumps(get_ui_accounts()).replace("<", "\\u003c")
    html_out = html_m.group(1).replace("/*__ACCOUNTS_JSON__*/[]", accounts_json)

    # Parse manifest JSON cleanly via regex-free JS->JSON normalization (keys in MANIFEST_JSON are unquoted)
    manifest_obj = {
        "name": "Order Tracker",
        "short_name": "Orders",
        "description": "Private parcel and delivery tracker across your email accounts.",
        "start_url": "/",
        "display": "standalone",
        "background_color": "#f2f2f7",
        "theme_color": "#007aff",
        "icons": [
            {"src": "/icon-180.png", "sizes": "180x180", "type": "image/png"},
            {"src": "/icon.svg", "sizes": "any", "type": "image/svg+xml"},
        ],
    }
    return {
        "html": html_out,
        "icon_png": base64.b64decode(icon_b64_m.group(1)),
        "icon_svg": icon_svg_m.group(1),
        "manifest": json.dumps(manifest_obj),
    }


def make_handler(db_path: Path = DEFAULT_DB_PATH):
    assets = load_worker_assets()

    class LocalHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

        def _send(self, status: int, content_type: str, body: bytes | str) -> None:
            raw = body.encode("utf-8") if isinstance(body, str) else body
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/health":
                self._send(200, "application/json; charset=utf-8", json.dumps({"ok": True, "mode": "local"}))
                return
            if path in ("/", "/index.html"):
                self._send(200, "text/html; charset=utf-8", assets["html"])
                return
            if path == "/manifest.webmanifest":
                self._send(200, "application/manifest+json; charset=utf-8", assets["manifest"])
                return
            if path == "/icon-180.png":
                self._send(200, "image/png", assets["icon_png"])
                return
            if path == "/icon.svg":
                self._send(200, "image/svg+xml; charset=utf-8", assets["icon_svg"])
                return
            if path == "/api/orders":
                qs = parse_qs(parsed.query)
                view = qs.get("view", ["open"])[0]
                account = qs.get("account", ["all"])[0]
                q = qs.get("q", [""])[0]
                include_older = qs.get("include_older", ["0"])[0] == "1"
                conn = init_db(db_path)
                try:
                    data = query_orders(conn, view=view, account=account, q=q, include_older=include_older)
                finally:
                    conn.close()
                self._send(200, "application/json; charset=utf-8", json.dumps(data))
                return

            self._send(404, "application/json; charset=utf-8", json.dumps({"error": "Not found"}))

        def do_PATCH(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            if not path.startswith("/api/orders/"):
                self._send(404, "application/json; charset=utf-8", json.dumps({"error": "Not found"}))
                return
            order_id = unquote(path[len("/api/orders/") :])
            if not order_id or "/" in order_id:
                self._send(400, "application/json; charset=utf-8", json.dumps({"error": "Invalid order ID"}))
                return
            length = int(self.headers.get("Content-Length") or "0")
            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                self._send(400, "application/json; charset=utf-8", json.dumps({"error": "Invalid JSON"}))
                return

            conn = init_db(db_path)
            try:
                updated = patch_order(conn, order_id, body)
            except ValueError as exc:
                self._send(400, "application/json; charset=utf-8", json.dumps({"error": str(exc)}))
                return
            finally:
                conn.close()

            if not updated:
                self._send(404, "application/json; charset=utf-8", json.dumps({"error": "Order not found"}))
                return
            self._send(200, "application/json; charset=utf-8", json.dumps({"ok": True, "order": updated}))

    return LocalHandler


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run local preview server for Order Tracker.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args(argv)

    server = ThreadingHTTPServer((args.host, args.port), make_handler(DEFAULT_DB_PATH))
    print(f"Order Tracker local preview running at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
