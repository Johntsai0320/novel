#!/usr/bin/env python3
"""Headless Chromium Playwright E2E smoke verifier for NAS Novel Reader."""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import os
import shutil
import socket
import socketserver
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import ClassVar
from urllib.parse import urlparse


class QuietStaticHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map: ClassVar[dict[str, str]] = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "application/javascript",
        ".mjs": "application/javascript",
    }

    def log_message(self, fmt: str, *args) -> None:
        return


class ReusableTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_health(url: str, proc: subprocess.Popen[str], timeout_sec: float = 20.0) -> None:
    deadline = time.monotonic() + timeout_sec
    last_err = ""
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            out, err = proc.communicate(timeout=2)
            raise RuntimeError(f"Server exited early (rc={proc.returncode}): {err or out}")
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    return
                last_err = f"HTTP {resp.status}"
        except (urllib.error.URLError, OSError) as exc:
            last_err = str(exc)
        time.sleep(0.2)
    raise TimeoutError(f"Timed out waiting for {url}: {last_err}")


def is_external_font_url(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return host in ("fonts.googleapis.com", "fonts.gstatic.com")


def run_smoke(mode: str, repo_root: Path, static_dir: Path, out_dir: Path) -> dict:
    from playwright.sync_api import Error as PlaywrightError
    from playwright.sync_api import sync_playwright

    expected_shots = (
        ["desktop-library.png", "desktop-reader.png", "mobile-library.png"]
        if mode == "server"
        else ["desktop-library.png", "mobile-library.png"]
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    for stale in [*expected_shots, "report.json"]:
        (out_dir / stale).unlink(missing_ok=True)

    console_errors: list[str] = []
    page_errors: list[str] = []
    local_http_errors: list[str] = []
    external_warnings: list[str] = []
    assertions: dict[str, object] = {"mode": mode}
    fatal_error: str | None = None

    proc: subprocess.Popen[str] | None = None
    static_server: ReusableTCPServer | None = None
    tmp_data_dir: tempfile.TemporaryDirectory[str] | None = None
    base_url = ""

    def attach_listeners(page, tag: str) -> None:
        def on_console(msg):
            if msg.type == "error":
                loc_url = (msg.location or {}).get("url", "")
                if loc_url and is_external_font_url(loc_url):
                    external_warnings.append(f"[{tag}] {msg.text} ({loc_url})")
                else:
                    console_errors.append(f"[{tag}] {msg.text} ({loc_url})")

        def on_pageerror(err):
            page_errors.append(f"[{tag}] {err}")

        def on_response(resp):
            if resp.status >= 400:
                if base_url and resp.url.startswith(base_url):
                    local_http_errors.append(f"[{tag}] HTTP {resp.status} {resp.url}")
                elif is_external_font_url(resp.url):
                    external_warnings.append(f"[{tag}] HTTP {resp.status} {resp.url}")

        def on_requestfailed(req):
            if base_url and req.url.startswith(base_url):
                failure = req.failure or "request failed"
                local_http_errors.append(f"[{tag}] FAILED {failure} {req.url}")
            elif is_external_font_url(req.url):
                failure = req.failure or "request failed"
                external_warnings.append(f"[{tag}] FAILED {failure} {req.url}")

        page.on("console", on_console)
        page.on("pageerror", on_pageerror)
        page.on("response", on_response)
        page.on("requestfailed", on_requestfailed)

    try:
        if mode == "server":
            port = get_free_port()
            tmp_data_dir = tempfile.TemporaryDirectory(prefix="novel-smoke-data-")
            env = {
                **os.environ,
                "PORT": str(port),
                "NOVELS_DIR": str(repo_root / "novels"),
                "DATA_DIR": tmp_data_dir.name,
            }
            proc = subprocess.Popen(
                ["node", "server/index.js"],
                cwd=str(repo_root),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            base_url = f"http://127.0.0.1:{port}/"
            wait_for_health(f"{base_url}api/health", proc)
            assertions["health_check"] = "200 OK"
        else:
            if not (static_dir / "index.html").is_file():
                raise RuntimeError(f"index.html not found in {static_dir}")
            handler = functools.partial(QuietStaticHandler, directory=str(static_dir))
            static_server = ReusableTCPServer(("127.0.0.1", 0), handler)
            port = static_server.server_address[1]
            threading.Thread(target=static_server.serve_forever, daemon=True).start()
            base_url = f"http://127.0.0.1:{port}/"

        with sync_playwright() as pw:
            try:
                browser = pw.chromium.launch(headless=True)
            except Exception:
                chrome_bin = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
                if not chrome_bin:
                    raise
                browser = pw.chromium.launch(headless=True, executable_path=chrome_bin)

            try:
                # --- Desktop 1440x900 ---
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                page = ctx.new_page()
                attach_listeners(page, "desktop")
                page.goto(base_url, wait_until="domcontentloaded", timeout=15000)

                title = page.title().strip()
                assert len(title) > 0, "Empty page title"
                assertions["title"] = title

                page.wait_for_function(
                    "() => document.querySelectorAll('#books-grid .book-card[data-book-id]').length >= 1",
                    timeout=15000,
                )
                initial_books = page.locator("#books-grid .book-card[data-book-id]").count()
                assertions["book_cards"] = initial_books
                if mode == "server":
                    page.wait_for_function(
                        "() => (document.getElementById('conn-status-text')?.textContent || '').trim() !== '正在連線至 NAS 書庫...'",
                        timeout=10000,
                    )
                    assertions["conn_status"] = page.locator("#conn-status-text").inner_text().strip()
                page.screenshot(path=str(out_dir / "desktop-library.png"), full_page=False)

                if mode == "server":
                    # Test global convert toggle
                    conv_before = page.locator("#global-convert-label").inner_text().strip()
                    page.locator("#global-convert-btn").click()
                    page.wait_for_function(
                        "(prev) => (document.getElementById('global-convert-label')?.textContent || '').trim() !== prev",
                        arg=conv_before,
                        timeout=5000,
                    )
                    assertions["convert_toggle"] = f"{conv_before} -> {page.locator('#global-convert-label').inner_text().strip()}"

                    # Test search filter & clear (search for a substring known to match fewer or equal)
                    page.locator("#search-input").fill("不存在書名ZZZ999")
                    page.wait_for_function(
                        "() => document.querySelectorAll('#books-grid .book-card[data-book-id]').length === 0",
                        timeout=5000,
                    )
                    page.locator("#search-clear-btn").click()
                    page.wait_for_function(
                        f"() => document.querySelectorAll('#books-grid .book-card[data-book-id]').length === {initial_books}",
                        timeout=5000,
                    )
                    assertions["search_and_clear_ok"] = True

                    # Open first book into reader view (target title so click doesn't hit tag/download buttons)
                    page.locator("#books-grid .book-card[data-book-id] .book-title").first.click()
                    page.wait_for_function(
                        "() => document.getElementById('reader-view')?.classList.contains('active')",
                        timeout=10000,
                    )
                    page.wait_for_function(
                        """() => {
                          const el = document.getElementById('chapter-body');
                          const txt = (el?.innerText || '').trim();
                          return txt.length > 0 && !txt.includes('正在開啟書籍') && !txt.includes('離線快取開啟');
                        }""",
                        timeout=15000,
                    )
                    ch0_title = page.locator("#chapter-main-title").inner_text().strip()
                    assertions["reader_ch0_title"] = ch0_title
                    # Advance to next chapter to verify streaming chapter navigation
                    page.locator("#next-chapter-btn").click()
                    page.wait_for_function(
                        "(prev) => (document.getElementById('chapter-main-title')?.textContent || '').trim() !== prev && (document.getElementById('chapter-body')?.innerText || '').trim().length > 50",
                        arg=ch0_title,
                        timeout=15000,
                    )
                    assertions["reader_ch1_title"] = page.locator("#chapter-main-title").inner_text().strip()
                    assertions["reader_chapter_len"] = len(page.locator("#chapter-body").inner_text().strip())
                    page.screenshot(path=str(out_dir / "desktop-reader.png"), full_page=False)

                    # Return to library
                    page.locator("#reader-back-btn").click()
                    page.wait_for_function(
                        "() => !document.getElementById('reader-view')?.classList.contains('active')",
                        timeout=5000,
                    )
                    assertions["back_to_library_ok"] = True

                ctx.close()

                # --- Mobile 390x844 ---
                mctx = browser.new_context(viewport={"width": 390, "height": 844})
                mpage = mctx.new_page()
                attach_listeners(mpage, "mobile")
                mpage.goto(base_url, wait_until="domcontentloaded", timeout=15000)
                mpage.wait_for_function(
                    "() => document.querySelectorAll('#books-grid .book-card[data-book-id]').length >= 1",
                    timeout=15000,
                )
                assertions["mobile_book_cards"] = mpage.locator("#books-grid .book-card[data-book-id]").count()
                mpage.screenshot(path=str(out_dir / "mobile-library.png"), full_page=False)
                mctx.close()
            finally:
                browser.close()

        missing_or_empty = [
            name for name in expected_shots if not (out_dir / name).is_file() or (out_dir / name).stat().st_size == 0
        ]
        assert not missing_or_empty, f"Missing/empty screenshots: {missing_or_empty}"
    except (AssertionError, OSError, RuntimeError, TimeoutError, ValueError, PlaywrightError) as exc:
        fatal_error = f"{type(exc).__name__}: {exc}"
    finally:
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        if static_server is not None:
            static_server.shutdown()
            static_server.server_close()
        if tmp_data_dir is not None:
            tmp_data_dir.cleanup()

        existing_shots = [
            name for name in expected_shots if (out_dir / name).is_file() and (out_dir / name).stat().st_size > 0
        ]
        passed = (
            fatal_error is None
            and len(existing_shots) == len(expected_shots)
            and len(console_errors) == 0
            and len(page_errors) == 0
            and len(local_http_errors) == 0
        )
        report = {
            "status": "PASS" if passed else "FAIL",
            "mode": mode,
            "assertions": assertions,
            "screenshots": existing_shots,
            "consoleErrors": console_errors,
            "pageErrors": page_errors,
            "localHttpErrors": local_http_errors,
            "externalWarnings": external_warnings,
        }
        if fatal_error is not None:
            report["error"] = fatal_error
        (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="Run headless Playwright smoke E2E against NAS Novel Reader.")
    parser.add_argument("--mode", choices=["server", "static"], default="server")
    parser.add_argument("--dir", default="_site", help="Static directory for --mode static")
    parser.add_argument("--out-dir", default="smoke-evidence", help="Output directory for screenshots and report.json")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    report = run_smoke(args.mode, repo_root, Path(args.dir).resolve(), Path(args.out_dir).resolve())
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
