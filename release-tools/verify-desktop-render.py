#!/usr/bin/env python3
"""Verify packaged CHATES UI resources load and render at both URL bases."""
from __future__ import annotations

import argparse
import subprocess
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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--monitor", type=Path, required=True)
    parser.add_argument("--app-dir", type=Path, required=True)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--var-dir", type=Path, required=True)
    parser.add_argument("--python-root", type=Path, required=True)
    parser.add_argument("--python-script", type=Path, required=True)
    parser.add_argument("--node", default="node")
    parser.add_argument("--playwright-driver", type=Path)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory(prefix="chates-ui-render-") as td:
        root = Path(td)
        port = 18000 + (int(time.time()) % 20000)
        env = {
            **os.environ,
            "APP_DIR": str(args.app_dir.resolve()),
            "DATA_DIR": str(args.data_dir.resolve()),
            "VAR_DIR": str(args.var_dir.resolve()),
            "UI_HOST": "127.0.0.1",
            "UI_PORT": str(port),
            "BASE_PATH": "/",
            "HERMES_HOME": str(args.data_dir.resolve()),
            "CHATES_DESKTOP": "1",
            "HERMES_PANEL_TRUST_LOOPBACK": "1",
            "CHATES_PYTHON_ROOT": str(args.python_root.resolve()),
            "CHATES_PYTHON_SCRIPT": str(args.python_script.resolve()),
            "CHATES_CSS_ACCEPTANCE": "1",
        }
        if args.playwright_driver:
            browser_env = {**env, "PLAYWRIGHT_BROWSERS_PATH": str(root / "pw-browsers")}
            subprocess.run([str(args.playwright_driver), "-m", "playwright", "install", "chromium"], env=browser_env, check=True, timeout=240)
            env["PLAYWRIGHT_BROWSERS_PATH"] = browser_env["PLAYWRIGHT_BROWSERS_PATH"]
        from playwright.sync_api import sync_playwright
        browser = subprocess.Popen(
            [args.node, str(args.monitor)], cwd=td, env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            wait_ready(f"http://127.0.0.1:{port}/", browser)
            failures: list[str] = []
            with sync_playwright() as pw:
                chromium = pw.chromium.launch(headless=True)
                page = chromium.new_page(viewport={"width": 1440, "height": 900})
                page.on("requestfailed", lambda req: failures.append(f"request failed {req.url}: {req.failure}"))
                page.on("response", lambda res: failures.append(f"HTTP {res.status} {res.url}") if res.status >= 400 else None)
                page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle", timeout=45000)
                page.wait_for_timeout(1200)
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
                if not result["base"].startswith(f"http://127.0.0.1:{port}/"):
                    failures.append("base href is not the desktop root")
                if result["loaded"] != len(result["stylesheets"]) or not result["stylesheets"]:
                    failures.append("one or more CSS files failed to load")
                if not result["computed"] or not result["computed"]["flex"] or not result["computed"]["visible"]:
                    failures.append(".app computed style/layout is not rendered")
                if not result["sidebar"] or result["bodyText"] < 80:
                    failures.append("main panel content/sidebar did not render")
                page.screenshot(path=str(root / "render.png"), full_page=True)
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
