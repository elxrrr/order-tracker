"""Local configuration loader reading personal accounts & URLs from data/config.json or env vars."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = PROJECT_ROOT / "data" / "config.json"

ACCOUNT_PALETTE = ["#3b82f6", "#af52de", "#30d158", "#ff9500", "#ff2d55"]
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def _resolve_config_path(config_path: Path | None = None) -> Path:
    if config_path is not None:
        return config_path
    env_path = (os.environ.get("ORDER_TRACKER_CONFIG") or "").strip()
    if env_path:
        return Path(env_path)
    return DEFAULT_CONFIG_PATH


def load_config(config_path: Path | None = None) -> dict:
    """Load local JSON configuration from data/config.json (or ORDER_TRACKER_CONFIG), else {}."""
    path = _resolve_config_path(config_path)
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def get_gmail_accounts(config_path: Path | None = None) -> list[str]:
    """Return configured Gmail addresses from env or config.json."""
    env_accts = (os.environ.get("ORDER_TRACKER_GMAIL_ACCOUNTS") or "").strip()
    if env_accts:
        return [a.strip() for a in env_accts.split(",") if a.strip()]
    cfg = load_config(config_path)
    raw = cfg.get("gmail_accounts") or []
    return [a.strip() for a in raw if isinstance(a, str) and a.strip()]


def get_icloud_account(config_path: Path | None = None) -> str:
    """Return configured iCloud email address from env or config.json."""
    env_icloud = (os.environ.get("ORDER_TRACKER_ICLOUD_ACCOUNT") or "").strip()
    if env_icloud:
        return env_icloud
    cfg = load_config(config_path)
    raw = cfg.get("icloud_account")
    return raw.strip() if isinstance(raw, str) else ""


def get_ui_accounts(config_path: Path | None = None) -> list[dict[str, str]]:
    """Return normalized UI account chip entries: [{email, label, color}]."""
    cfg = load_config(config_path)
    raw_accounts = cfg.get("accounts")
    entries: list[dict[str, str]] = []
    seen: set[str] = set()

    if isinstance(raw_accounts, list) and raw_accounts:
        for idx, item in enumerate(raw_accounts):
            if not isinstance(item, dict):
                continue
            email = (item.get("email") or "").strip()
            if not email:
                continue
            low = email.lower()
            if low in seen:
                continue
            seen.add(low)
            label = (item.get("label") or email.split("@", 1)[0]).strip() or email
            raw_color = (item.get("color") or "").strip()
            color = raw_color if HEX_COLOR_RE.match(raw_color) else ACCOUNT_PALETTE[idx % len(ACCOUNT_PALETTE)]
            entries.append({"email": email, "label": label, "color": color})
        if entries:
            return entries

    # Fallback synthesis from icloud_account + gmail_accounts
    icloud = get_icloud_account(config_path)
    if icloud:
        seen.add(icloud.lower())
        entries.append({"email": icloud, "label": "iCloud", "color": ACCOUNT_PALETTE[0]})
    for acct in get_gmail_accounts(config_path):
        low = acct.lower()
        if low in seen:
            continue
        seen.add(low)
        idx = len(entries)
        entries.append(
            {
                "email": acct,
                "label": acct.split("@", 1)[0],
                "color": ACCOUNT_PALETTE[idx % len(ACCOUNT_PALETTE)],
            }
        )
    return entries


def get_all_user_emails(config_path: Path | None = None) -> set[str]:
    """Return lowercased set of all user-owned inbox addresses."""
    emails: set[str] = set()
    for acct in get_gmail_accounts(config_path):
        emails.add(acct.lower())
    icloud = get_icloud_account(config_path)
    if icloud:
        emails.add(icloud.lower())
    for item in get_ui_accounts(config_path):
        emails.add(item["email"].lower())
    return emails
