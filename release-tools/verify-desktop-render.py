#!/usr/bin/env python3
"""Verify packaged CHATES splash and desktop panel assets in Chromium."""
from __future__ import annotations

import argparse
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
import os



def wait_ready(url: str, process: subprocess.Popen, timeout: float = 45) -> None:
    import urllib.error
    import urllib.request

    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if process.poll() is not None:
            raise RuntimeError(f"monitor exited early with {process.returncode}")
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise TimeoutError(f"panel did not start at {url}")


def verify_splash(chromium, splash: Path, original_logo: Path) -> None:
    page = chromium.new_page(viewport={"width": 460, "height": 280}, offline=True)
    try:
        page.goto(splash.resolve().as_uri())
        logo = page.get_by_role("img", name="CHATES")
        logo.evaluate("img => img.decode()")
        if logo.get_attribute("src") != "./images/logo-cat-full-dark.png":
            raise RuntimeError("splash must use a package-relative logo")
        if (splash.parent / "images" / original_logo.name).read_bytes() != original_logo.read_bytes():
            raise RuntimeError("packaged splash logo differs from the source logo")
        page.evaluate("window.__chatesProgress({stage: 'extract', pct: 42})")
        if page.locator("#bar").evaluate("el => el.style.width") != "42%":
            raise RuntimeError("splash no longer displays real unpacking progress")
        print("SPLASH: offline logo decoded; progress 42%")
    finally:
        page.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app-dir", type=Path)
    parser.add_argument("--splash", type=Path, required=True)
    parser.add_argument("--logo", type=Path, required=True)
    parser.add_argument("--python-root", type=Path, default=Path(sys.executable).parent)
    parser.add_argument("--python-script", type=Path, default=Path(sys.executable).parent)
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    from playwright.sync_api import sync_playwright

    with sync_playwright() as pw:
        chromium = pw.chromium.launch(headless=True)
        verify_splash(chromium, args.splash, args.logo)
        chromium.close()
    if args.app_dir is None:
        return 0

    with tempfile.TemporaryDirectory(prefix="chates-ui-render-") as td:
        root = Path(td)
        with socket.socket() as ui, socket.socket() as gateway, socket.socket() as dashboard:
            for listener in (ui, gateway, dashboard):
                listener.bind(("127.0.0.1", 0))
            port, gateway_port, dashboard_port = (s.getsockname()[1] for s in (ui, gateway, dashboard))
        app_dir = args.app_dir.resolve()
        data_dir = root / "data"
        var_dir = root / "var"
        data_dir.mkdir()
        var_dir.mkdir()
        env = {
            **{key: value for key, value in os.environ.items()
               if key.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "LANG"}},
            "APP_DIR": str(app_dir),
            "DATA_DIR": str(data_dir),
            "VAR_DIR": str(var_dir),
            "HERMES_VAR_DIR": str(var_dir),
            "HOME": str(root),
            "USERPROFILE": str(root),
            "LOCALAPPDATA": str(root),
            "APPDATA": str(root),
            "TEMP": str(root),
            "TMP": str(root),
            "UI_HOST": "127.0.0.1",
            "UI_PORT": str(port),
            "GATEWAY_PORT": str(gateway_port),
            "DASHBOARD_PORT": str(dashboard_port),
            "BASE_PATH": "/",
            "HERMES_HOME": str(data_dir),
            "CHATES_DESKTOP": "1",
            "CHATES_RENDER_PROBE_ONLY": "1",
            "HERMES_PANEL_TRUST_LOOPBACK": "1",
            "CHATES_PYTHON_ROOT": str(args.python_root.resolve()),
            "CHATES_PYTHON_SCRIPT": str(args.python_script.resolve()),
        }
        node = str(Path(args.node).resolve()) if Path(args.node).is_file() else args.node
        browser = subprocess.Popen(
            [node, str(app_dir / "server" / "monitor.js")], cwd=td, env=env,
        )
        try:
            wait_ready(f"http://127.0.0.1:{port}/", browser)
            failures: list[str] = []
            with sync_playwright() as pw:
                chromium = pw.chromium.launch(headless=True)
                page = chromium.new_page(viewport={"width": 1440, "height": 900})
                static_types = {"stylesheet", "script", "image", "font"}
                page.on("requestfailed", lambda req: failures.append(f"request failed {req.url}: {req.failure}")
                        if req.resource_type in static_types else None)
                page.on("response", lambda res: failures.append(f"HTTP {res.status} {res.url}")
                        if res.status >= 400 and res.request.resource_type in static_types else None)
                origin = f"http://127.0.0.1:{port}/"
                page.goto(origin, wait_until="load", timeout=45000)
                result = page.evaluate("""() => {
                  const root = document.querySelector('.app');
                  const css = [...document.querySelectorAll('link[rel=stylesheet]')].map(x => ({href:x.href, loaded:!!x.sheet}));
                  const style = root && getComputedStyle(root);
                  const box = root && root.getBoundingClientRect();
                  return {base:document.querySelector('base')?.href, title:document.title,
                    stylesheets:css, loaded:css.filter(x=>x.loaded).length,
                    root:root?{display:style.display,background:style.backgroundColor,width:box.width,height:box.height}:null,
                    bodyText:document.body.innerText.length,sidebar:!!document.querySelector('.global-sidebar'),
                    computed:style?{display:style.display,flex:style.display==='flex',visible:box.width>500&&box.height>500}:null};
                }""")
                print("BASE", result["base"])
                print("CSS", result["loaded"], "/", len(result["stylesheets"]), result["stylesheets"])
                print("ROOT", result["root"])
                print("BODY_TEXT", result["bodyText"], "SIDEBAR", result["sidebar"])
                print("RESOURCE_ERRORS", failures)
                if result["base"] != origin:
                    failures.append("base href is not the desktop root")
                if result["loaded"] != len(result["stylesheets"]) or not result["stylesheets"]:
                    failures.append("one or more CSS files failed to load")
                if not result["computed"] or not result["computed"]["flex"] or not result["computed"]["visible"]:
                    failures.append(".app computed style/layout is not rendered")
                if not result["sidebar"] or result["bodyText"] < 80:
                    failures.append("main panel content/sidebar did not render")

                chromium.close()
            print("FAILURES", failures)
            return int(bool(failures))
        finally:
            browser.terminate()
            try:
                browser.wait(timeout=5)
            except subprocess.TimeoutExpired:
                browser.kill()
                browser.wait()


if __name__ == "__main__":
    raise SystemExit(main())
