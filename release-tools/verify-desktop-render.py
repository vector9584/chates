#!/usr/bin/env python3
"""Verify packaged CHATES splash and desktop panel assets in Chromium."""
from __future__ import annotations

import argparse
import json
import re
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
        for element in (page.locator("html"), page.locator("body"), logo):
            background = element.evaluate("el => {const s = getComputedStyle(el); return [s.backgroundColor, s.backgroundImage];}")
            if background != ["rgba(0, 0, 0, 0)", "none"]:
                raise RuntimeError("splash logo must render without an opaque background")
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
    from playwright.sync_api import expect, sync_playwright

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
        with (app_dir / "BUILD-MANIFEST.txt").open(encoding="utf-8") as manifest:
            build = re.fullmatch(r"# commit ([a-f0-9]{40})", manifest.readline().strip())
        if not build:
            raise RuntimeError("desktop package has no valid build commit")
        version = json.loads((app_dir / "version.json").read_text(encoding="utf-8"))["version"]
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
                # Exercise the package with no local source checkout and no
                # dependency on the availability of external release services.
                page.route("**/api/update/check", lambda route: route.fulfill(json={"ok": False}))
                release_info = {"ok": True, "gitea": {"available": False},
                                "github": {"available": False, "error": "GitHub unavailable"}}
                page.route("**/api/maintenance/releases", lambda route: route.fulfill(json=release_info))
                with page.expect_response("**/api/maintenance/repositories") as repo_response:
                    page.goto(origin, wait_until="load", timeout=45000)
                repos = repo_response.value.json()
                if repos.get("buildCommit") != build[1]:
                    raise RuntimeError("maintenance API did not read the packaged build commit")
                if any(r["id"] == "panel" and r.get("available") for r in repos["repositories"]):
                    raise RuntimeError("the offline test unexpectedly found a source checkout")
                # Wait for the actual asynchronous badge code, not its initial CSS.
                page.evaluate("loadPanelVersion()")
                local_badge = page.locator("#brandVer")
                expect(local_badge).to_be_hidden()
                expect(local_badge).to_be_empty()
                # The update control independently identifies the installed release.
                expect(page.locator("#brandVerGh")).to_have_text(version, timeout=30000)
                page.locator('.nav-btn[data-group="maintenance"]').click()
                expect(page.locator("#extAccessStateText")).to_have_text("未开启", timeout=10000)
                expect(page.locator("#extAccessOpen")).to_be_visible()
                expect(page.locator("#extAccessOpen")).to_have_attribute(
                    "href", re.compile(r"^https://[^/:]+/remote/$"))
                pending_status = []
                status_pattern = "**/api/external-access/status"

                def hold_status(route):
                    pending_status.append(route)

                page.route(status_pattern, hold_status)
                with page.expect_request(status_pattern):
                    page.locator("#extAccessGear").click()
                dialog = page.get_by_role("dialog").filter(has=page.locator("#eaUser"))
                expect(dialog).to_be_visible()
                username = dialog.locator("#eaUser")
                expect(username).to_be_focused()
                username.fill("typed-user")
                username.fill("")  # A user edit that ends empty must still win.
                if not pending_status:
                    raise RuntimeError("settings did not request existing account status")
                for route in pending_status:
                    route.fulfill(json={"ok": True, "enabled": False, "user": "saved-user"})
                page.unroute(status_pattern, hold_status)
                # Wait for the fetch handler and its paint callback before asserting.
                page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
                expect(username).to_have_value("")
                dialog.get_by_role("button", name="关闭").click()
                expect(dialog).to_have_count(0)
                print("DESKTOP: gear opens before status arrives; an edited username is preserved")
                access = {"ok": True, "enabled": True, "phase": "active", "user": "saved-user"}
                page.route(status_pattern, lambda route: route.fulfill(json=access))

                def disable_access(route):
                    if route.request.post_data_json != {"enabled": False}:
                        raise AssertionError("unexpected external access toggle payload")
                    access.update(enabled=False, phase="")
                    route.fulfill(json=access)

                toggle_pattern = "**/api/external-access/toggle"
                page.route(toggle_pattern, disable_access)
                with page.expect_response(status_pattern):
                    page.evaluate("window.dispatchEvent(new Event('hashchange'))")
                toggle = page.locator("#extAccessToggle")
                expect(toggle).to_have_attribute("aria-checked", "true")
                toggle.click()
                confirmation = page.locator(".uikit-confirm")
                expect(confirmation).to_be_visible()
                confirmation.get_by_role("button", name="取消").click()
                expect(toggle).to_have_attribute("aria-checked", "true")
                toggle.click()
                with page.expect_response(toggle_pattern):
                    confirmation.get_by_role("button", name="关闭外部访问", exact=True).click()
                expect(toggle).to_have_attribute("aria-checked", "false")
                toggle.click()
                expect(username).to_be_focused()
                expect(username).to_have_value("saved-user")
                page.keyboard.press("ControlOrMeta+a")
                page.keyboard.type("new-user")
                page.keyboard.press("Tab")
                password = dialog.locator("#eaPass")
                expect(password).to_be_focused()
                page.keyboard.type("sample-pass")
                expect(username).to_have_value("new-user")
                expect(password).to_have_value("sample-pass")
                dialog.get_by_role("button", name="关闭").click()
                page.unroute(status_pattern)
                page.unroute(toggle_pattern)
                print("DESKTOP: disable, reopen and type both fields with the keyboard")
                page.locator('.section-navigation').get_by_role("button", name="本地版本", exact=True).click()
                cards = page.locator("#maintenanceReleases")
                expect(cards).to_contain_text("GitHub unavailable")
                expect(cards.locator("[data-installed-version], [data-source], code, .maintenance-release-version")).to_have_count(0)
                print(f"DESKTOP: {version} update control; no source badge or synthetic version card offline")

                # A source HEAD and a published tag distinct from the installed
                # package prove that these elements use the repository responses.
                repo_head = "eca1955ee329e183c484637629f876210cc6cf4d"
                published_tag = "v99.0.0"
                release_info.update(gitea={"available": True, "kind": "gitea", "head": repo_head, "synced": None},
                                    github={"available": True, "kind": "github", "tag": published_tag})
                page.route("**/api/maintenance/repositories", lambda route: route.fulfill(json={
                    **repos, "repositories": [{"id": "panel", "available": True, "head": repo_head, "changes": 0}],
                }))
                page.reload(wait_until="load", timeout=45000)
                expect(local_badge).to_be_visible()
                expect(local_badge).to_have_text(f"Gitea {repo_head[:7]}")
                expect(local_badge).to_have_attribute("title", re.compile(repo_head))
                page.locator('.nav-btn[data-group="maintenance"]').click()
                page.locator('.section-navigation').get_by_role("button", name="本地版本", exact=True).click()
                expect(cards.locator('[data-source="panel"] code')).to_have_text(repo_head[:12])
                expect(cards.locator('[data-source="github"] .maintenance-release-version')).to_have_text(published_tag)
                expect(cards.locator("[data-installed-version]")).to_have_count(0)
                print("DESKTOP: Gitea badge and both version cards reflect repository responses")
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
