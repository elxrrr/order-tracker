"""Manage optional macOS launchd background sync and manual run logging."""

from __future__ import annotations

import argparse
import contextlib
import io
import os
import plistlib
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

LAUNCHD_LABEL = "com.order-tracker.sync"
DEFAULT_INTERVAL_SECONDS = 3600
MAX_LOG_BYTES = 512 * 1024
KEEP_LOG_BYTES = 200 * 1024
REPO_ROOT = Path(__file__).resolve().parent.parent


def default_plist_path() -> Path:
    """Return the per-user LaunchAgents plist path for Order Tracker."""
    return Path.home() / "Library" / "LaunchAgents" / f"{LAUNCHD_LABEL}.plist"


def default_log_path(repo_root: Path | None = None) -> Path:
    """Return the gitignored sync log path inside data/."""
    root = repo_root or REPO_ROOT
    return root / "data" / "sync.log"


def build_plist_dict(
    repo_root: Path,
    python_executable: str,
    interval_seconds: int = DEFAULT_INTERVAL_SECONDS,
    log_path: Path | None = None,
) -> dict:
    """Build a reusable macOS LaunchAgent plist dictionary without hardcoded user paths."""
    resolved_root = Path(repo_root).resolve()
    resolved_log = Path(log_path).resolve() if log_path is not None else default_log_path(resolved_root)
    return {
        "Label": LAUNCHD_LABEL,
        "ProgramArguments": [python_executable, "-m", "sync.launchd_setup", "run-scheduled"],
        "WorkingDirectory": str(resolved_root),
        "StartInterval": int(interval_seconds),
        "RunAtLoad": True,
        "StandardOutPath": str(resolved_log),
        "StandardErrorPath": str(resolved_log),
        "EnvironmentVariables": {
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
            "PYTHONUNBUFFERED": "1",
        },
    }


def trim_log_if_needed(
    log_path: Path,
    max_bytes: int = MAX_LOG_BYTES,
    keep_bytes: int = KEEP_LOG_BYTES,
) -> None:
    """Keep only the tail of sync.log once it exceeds max_bytes."""
    if not log_path.exists():
        return
    size = log_path.stat().st_size
    if size <= max_bytes:
        return
    raw = log_path.read_bytes()
    tail = raw[-keep_bytes:] if keep_bytes > 0 else b""
    nl_idx = tail.find(b"\n")
    if nl_idx != -1 and nl_idx + 1 < len(tail):
        tail = tail[nl_idx + 1 :]
    log_path.write_bytes(tail)


class _TeeWriter(io.TextIOBase):
    def __init__(self, *streams: io.TextIOBase) -> None:
        self._streams = streams

    def write(self, data: str) -> int:
        for stream in self._streams:
            stream.write(data)
            stream.flush()
        return len(data)

    def flush(self) -> None:
        for stream in self._streams:
            stream.flush()


def _gui_domain() -> str:
    return f"gui/{os.getuid()}"


def _run_launchctl(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["launchctl", *args],
        capture_output=True,
        text=True,
        check=False,
    )


def _cmd_install(interval_seconds: int) -> int:
    if interval_seconds < 300:
        print("Error: --interval must be at least 300 seconds (5 minutes).", file=sys.stderr)
        return 2

    plist_path = default_plist_path()
    log_path = default_log_path(REPO_ROOT)
    plist_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.parent.mkdir(parents=True, exist_ok=True)

    plist_dict = build_plist_dict(
        repo_root=REPO_ROOT,
        python_executable=sys.executable,
        interval_seconds=interval_seconds,
        log_path=log_path,
    )
    plist_path.write_bytes(plistlib.dumps(plist_dict, sort_keys=False))

    domain = _gui_domain()
    _run_launchctl(["bootout", f"{domain}/{LAUNCHD_LABEL}"])
    boot = _run_launchctl(["bootstrap", domain, str(plist_path)])
    if boot.returncode != 0:
        err = (boot.stderr or boot.stdout).strip()
        print(f"Failed to load LaunchAgent: {err}", file=sys.stderr)
        return boot.returncode or 1

    if interval_seconds >= 3600 and interval_seconds % 3600 == 0:
        freq_label = f"{interval_seconds // 3600}h"
    elif interval_seconds % 60 == 0 and interval_seconds < 3600:
        freq_label = f"{interval_seconds // 60}m"
    else:
        freq_label = f"{interval_seconds}s"
    print(f"Installed LaunchAgent: {LAUNCHD_LABEL} (every {freq_label})")
    print(f"  Plist: {plist_path}")
    print(f"  Log:   {log_path}")
    print(
        "  macOS UI: System Settings -> General -> Login Items & Extensions -> Allow in the Background"
    )
    print("  Check status anytime with: python3 -m sync.launchd_setup status")
    return 0


def _cmd_uninstall() -> int:
    domain = _gui_domain()
    _run_launchctl(["bootout", f"{domain}/{LAUNCHD_LABEL}"])
    plist_path = default_plist_path()
    if plist_path.exists():
        plist_path.unlink()
        print(f"Removed LaunchAgent {LAUNCHD_LABEL} and deleted {plist_path}")
    else:
        print(f"Unloaded LaunchAgent {LAUNCHD_LABEL} (plist already absent)")
    return 0


def _cmd_status() -> int:
    plist_path = default_plist_path()
    log_path = default_log_path(REPO_ROOT)
    domain = _gui_domain()

    print(f"LaunchAgent label: {LAUNCHD_LABEL}")
    if plist_path.exists():
        data = plistlib.loads(plist_path.read_bytes())
        interval = data.get("StartInterval", "?")
        print(f"Plist: installed at {plist_path} (interval={interval}s)")
    else:
        print(f"Plist: not installed ({plist_path})")

    info = _run_launchctl(["print", f"{domain}/{LAUNCHD_LABEL}"])
    if info.returncode == 0:
        state_line = ""
        last_exit = ""
        for line in info.stdout.splitlines():
            stripped = line.strip()
            if stripped.startswith("state ="):
                state_line = stripped
            elif stripped.startswith("last exit code ="):
                last_exit = stripped
        details = ", ".join(p for p in (state_line, last_exit) if p) or "loaded"
        print(f"launchctl: loaded ({details})")
    else:
        print("launchctl: not loaded")

    print(f"Log file: {log_path}")
    if log_path.exists():
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        tail = lines[-25:]
        if tail:
            print("--- Last sync.log lines ---")
            for line in tail:
                print(line)
        else:
            print("(sync.log is empty)")
    else:
        print("(sync.log does not exist yet)")
    return 0


def _execute_sync(with_summary: bool, tee_to_stdout: bool) -> int:
    from .sync_orders import main as sync_main

    log_path = default_log_path(REPO_ROOT)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    trim_log_if_needed(log_path)

    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    sync_args = ["--accounts", "all", "--push"]
    if with_summary:
        sync_args.append("--summary")

    exit_code = 0
    with log_path.open("a", encoding="utf-8") as log_file:
        writer = _TeeWriter(sys.stdout, log_file) if tee_to_stdout else log_file
        with contextlib.redirect_stdout(writer), contextlib.redirect_stderr(writer):
            print(f"\n[{ts}] Starting Order Tracker sync ({'manual' if with_summary else 'scheduled'})...")
            try:
                exit_code = int(sync_main(sync_args) or 0)
            except Exception as exc:
                print(f"[error] {type(exc).__name__}: {exc}")
                exit_code = 1
            done_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            print(f"[{done_ts}] Finished with exit code {exit_code}.")
    return exit_code


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint for installing, inspecting, and running Order Tracker launchd sync."""
    parser = argparse.ArgumentParser(description="Manage Order Tracker macOS launchd background sync.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_install = sub.add_parser("install", help="Install & start the per-user macOS LaunchAgent")
    p_install.add_argument(
        "--interval",
        type=int,
        default=DEFAULT_INTERVAL_SECONDS,
        help=f"Sync interval in seconds (minimum 300, default {DEFAULT_INTERVAL_SECONDS})",
    )
    sub.add_parser("uninstall", help="Stop & remove the per-user macOS LaunchAgent")
    sub.add_parser("status", help="Show LaunchAgent status and recent sync.log lines")
    sub.add_parser("run", help="Run an immediate sync now with summary, logging to data/sync.log")
    sub.add_parser("run-scheduled", help="Internal entrypoint used by launchd for background runs")

    args = parser.parse_args(argv)
    if args.command == "install":
        return _cmd_install(args.interval)
    if args.command == "uninstall":
        return _cmd_uninstall()
    if args.command == "status":
        return _cmd_status()
    if args.command == "run":
        return _execute_sync(with_summary=True, tee_to_stdout=True)
    if args.command == "run-scheduled":
        return _execute_sync(with_summary=False, tee_to_stdout=False)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
