#!/usr/bin/env python3
"""全量仓 → 脱敏仓 的单向同步 + 一致性自证。

为什么存在（2026-11-30 主人追问「为什么全量库会回滚、打包会漏东西」）：
  两仓一直是「各自 commit」的：全量仓改完，脱敏仓漏一遍，脱出来的东西就停在旧版本。
  1.20.9 的 exe 里前端是 11-27 的旧快照，就是这么来的；vol3 安装实例停在 1.20.8 同理。
  这不是「忘了一次」，是流程上没有单一取数口。

规则（对应 AGENTS.md 的仓库结构）：
  全量仓 chates-gitea  = 唯一真源，随时提交
  脱敏仓 chates        = 由本脚本单向生成，不手改
  安装实例 @appcenter  = 由本脚本 --apply-runtime 单向同步，不手改

用法：
  python3 scripts/sync_full_to_pub.py --check
  python3 scripts/sync_full_to_pub.py --apply
  python3 scripts/sync_full_to_pub.py --apply --apply-runtime
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

FULL = "/vol3/@apphome/chates/data/workspace/chates-gitea"
PUB = os.path.abspath(os.environ.get("CHATES_PUB_CHECKOUT", "/vol3/@apphome/chates/data/workspace/chates"))
RUNTIME = "/vol3/@appcenter/chates"
BACKUP_ROOT = "/vol3/@apphome/chates/data/backup"
# 脱敏规则的唯一真源放在全量仓里（跟代码一起版本控制），不再在 data/scripts 留副本：
# 2026-12-02 之前两份规则文件并存，data 那份补了 3 条、release-tools 那份停在 8801B，
# 谁读哪份全看调用方式 —— 又一个静默分叉点。
RULES = os.path.join(FULL, "release-tools", "desensitize_rules.json")

# pre-push 钩子用：脱敏仓一侧取 git 索引而不是工作区（临时分支/选择性推送不误拦）
USE_INDEX = os.environ.get("SYNC_PUB_INDEX") == "1"

# ---- 公开包清单（2026-12-02 定：全量仓为底，整套搬回） ----
# 清单是唯一取数口。不在清单里的文件：全量仓独有 = 不进公开包（必须显式登记 why）；
# 脱敏仓独有 = 缺件/分叉，--check 直接 FAIL，不许再静默放过。
# 旧版只扫 app/，于是 pack_payload.py / app-source.json / .githooks 这些打包链文件
# 在脱敏仓活了整周、全量仓一直没有，--check 还报 PASS —— 就是这条暗沟。
PUB_DIRS = ("app", "cmd", "config", "data-skeleton", "docs", "electron",
            "fpk-bin", "kernel", "release-tools", "scripts", "tests-js",
            "win", "wizard", ".github")
PUB_ROOT_FILES = (".env.example", ".gitattributes", ".gitignore", "AGENTS.md",
                  "CLAUDE.md", "CONTRIBUTING.md", "JOURNEY.md", "LICENSE",
                  "NOTICE", "README.md", "RELEASE.md", "UPDATE-LOG.md",
                  "WORK-MEMORY.md", "build-slim.sh", "manifest",
                  "release-notes.md", "sync-fpk-webdav.sh",
                  # GitHub Pages 宣传页（pages.yml 只发布这 7 个文件）：
                  # 自包含单文件，无外链依赖，2026-12-03 敏感扫描零命中
                  "index.html", "favicon-16.png", "favicon-32.png",
                  "favicon-180.png", "favicon-192.png", "favicon-512.png",
                  "favicon.ico")
# 只在脱敏仓存在的生成物（每次发布重新生成，不回流全量仓）
PUB_ONLY_GENERATED = {"data-skeleton/.env.example", "release-tools/app-source.json"}

SKIP_DIRS = {"__pycache__", ".git", "node_modules", ".pytest_cache", ".vscode",
             "_vendor", "dist", "resources",
             "hermes-src"}  # app/hermes-src = 内核源码（274MB，.gitignore 排除，挂 Release 分发）
SKIP_SUFFIX = (".pyc", ".pyo", ".log", ".tmp", ".map")
# 本地私有/构建物：不入 git，两侧都可能没有
SKIP_REL = {"release-tools/.report-url", "release-tools/.oauth-relay",
            "kernel/hermes-src.tgz"}


def load_rules() -> dict:
    with open(RULES, encoding="utf-8") as fh:
        return json.load(fh)


def iter_files(root: str):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for f in sorted(filenames):
            if f.endswith(SKIP_SUFFIX):
                continue
            p = os.path.join(dirpath, f)
            if os.path.islink(p):
                continue
            yield p


def sha(path: str) -> str:
    """SYNC_PUB_INDEX=1 且路径在脱敏仓内时，取 git 索引里的内容哈希——
    这样临时分支、只推代码不推 workflow 这类操作不会被误判成「脱敏仓落后」。"""
    if USE_INDEX and path.startswith(PUB + os.sep):
        rel = os.path.relpath(path, PUB).replace(os.sep, "/")
        r = subprocess.run(["git", "-C", PUB, "show", f":{rel}"],
                           capture_output=True)
        if r.returncode != 0:
            raise RuntimeError(f"公开仓索引缺件: {rel}")
        return hashlib.sha256(r.stdout).hexdigest()
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def scan(base: str, written=()) -> dict:
    # Only tracked inputs are eligible. Newly generated paths can be examined
    # by --apply, but --check requires them to be present in the Git index.
    tracked = subprocess.check_output(["git", "-C", base, "ls-files", "-z"])
    paths = set(os.fsdecode(tracked).split("\0")) - {""}
    paths.update(written)
    out = {}
    for rel in sorted(paths):
        parts = rel.split("/")
        if rel not in PUB_ROOT_FILES:
            if len(parts) < 2 or parts[0] not in PUB_DIRS or set(parts[:-1]) & SKIP_DIRS:
                continue
            if rel in SKIP_REL or rel.endswith(SKIP_SUFFIX):
                continue
        path = os.path.join(base, rel)
        if base == PUB and USE_INDEX:
            out[rel] = path
        elif os.path.isfile(path) and (rel in PUB_ROOT_FILES or not os.path.islink(path)):
            out[rel] = path
    return out


def rewrite(src_path: str, dst_path: str, rules: list, report: str | None = None) -> None:
    """按脱敏规则改写并写入。规则形如 {"find":"...","replace":"..."}，逐条 replace。"""
    with open(src_path, "rb") as fh:
        raw = fh.read()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        os.makedirs(os.path.dirname(dst_path) or ".", exist_ok=True)
        shutil.copy2(src_path, dst_path)   # 二进制原样
        return
    for r in rules:
        find, repl = r["find"], r["replace"]
        if find not in text:
            print(f"   [规则未命中] {report or os.path.basename(dst_path)}: {find[:40]!r}")
        text = text.replace(find, repl)
    os.makedirs(os.path.dirname(dst_path) or ".", exist_ok=True)
    # 2026-12-01：原来这里给「源文件末尾没换行」的文件补一个 \n，
    # 结果这些文件永远比全量仓多 1 字节，verify 每次都报「剩余差异 … FAIL 仍有 N 处」——
    # 闸门天天哭狼，真差异就淹在里面了。现在原样落字节。
    with open(dst_path, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)


def apply_one(k: str, rules: dict) -> None:
    """把全量仓某个文件按规则落到脱敏仓。规则里没有这条就不动——不能拿全量覆盖脱敏（方向反了）。"""
    src = os.path.join(FULL, k)
    dst = os.path.join(PUB, k)
    meta = rules.get(k)
    if not meta:
        print(f"   [跳过] {k}：脱敏规则没登记，不覆盖（写规则才能同步）")
        return
    if meta.get("opaque"):
        print(f"   [跳过] {k}：两侧分别维护，机器不碰")
        return
    rewrite(src, dst, meta.get("rules", []), report=k)
    print(f"   [脱敏] {k}")


def diff_report(rules: dict, written=()):
    a, b = scan(FULL), scan(PUB, written)
    no_pub = {k for k in set(a) | set(b) if is_no_pub(k, rules)}
    only_full = sorted(k for k in a if k not in b and k not in no_pub)
    only_pub = sorted(k for k in b if k not in a and k not in no_pub)
    differ = []
    for k in sorted(a):
        if k in b and k not in no_pub and sha(a[k]) != sha(b[k]):
            differ.append(k)
    return only_full, only_pub, differ


def covered(rel: str, rules: dict) -> bool:
    """这个路径归属某条已登记规则就算「已认领」——包括目录前缀规则（app/tests/）。"""
    if rel in rules:
        return True
    for key in rules:
        if key.endswith("/") and rel.startswith(key):
            return True
    return False


def is_independent(rel: str, rules: dict) -> bool:
    """An explicit opaque file or directory may be maintained separately."""
    if rel in rules:
        return rules[rel].get("opaque") is True
    return any(key.endswith("/") and rel.startswith(key) and meta.get("opaque") is True
               for key, meta in rules.items())


def is_no_pub(rel: str, rules: dict) -> bool:
    """标了 no_pub=true 的路径「不进公开包」：全量仓留着，公开仓不该有。

    2026-12-03：原来只在 why 里写「公开仓不用」，可 rules:[] 的语义是原样复制，
    于是 pages.yml / pr-checks.yml / Build_fnos-hermes-agent.yml 三个内部流被搬进
    公开仓——它们引用的根 index.html 与 dev/ 脚本在那边根本不存在，PR 检查与 Pages
    部署长期是死配置。语义必须落成字段，不能靠备注。"""
    meta = rules.get(rel)
    if meta and meta.get("no_pub") is True:
        return True
    for key, m in rules.items():
        if key.endswith("/") and rel.startswith(key) and m.get("no_pub") is True:
            return True
    return False


def verify_transform(k: str, full_path: str, pub_path: str, rules: dict) -> bool:
    """脱敏项的真判据：把全量内容按规则改写后，必须与脱敏仓那份逐字节相等。
    opaque=true 的（两侧内容本就要分别维护）无法机器核对，返回 None 表示「不判」。"""
    meta = rules.get(k, {})
    if meta.get("opaque"):
        return None
    rs = meta.get("rules", [])
    with tempfile.TemporaryDirectory(prefix="chates-sync-") as tempdir:
        tmp = os.path.join(tempdir, "expected")
        rewrite(full_path, tmp, rs, report=f"verify:{k}")
        return sha(tmp) == sha(pub_path)


def write_app_source_record() -> None:
    """把脱敏仓 app/ui + app/server 的逐文件哈希登记进 release-tools/app-source.json。
    CI 的 check-app-source-freshness.py 拿它比对，证明「打进包的 app/ 就是这次同步的产物」。"""
    app = os.path.join(PUB, "app")
    files = {}
    for sub in ("ui", "server"):
        base = os.path.join(app, sub)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames
                                 if d not in {"_vendor", "__pycache__", "node_modules"})
            for f in sorted(filenames):
                if f.endswith((".pyc", ".pyo", ".log", ".tmp", ".map")):
                    continue
                p = os.path.join(dirpath, f)
                if os.path.islink(p):
                    continue
                rel = os.path.relpath(p, app).replace(os.sep, "/")
                if rel in {"ui/js/panel-issues-ui.js"}:
                    continue  # 构建期会被注入改写，不登记
                raw = open(p, "rb").read()
                try:
                    text = raw.decode("utf-8")
                    h = hashlib.sha256(
                        text.replace("\r\n", "\n").replace("\r", "\n").encode()).hexdigest()
                except UnicodeDecodeError:
                    h = hashlib.sha256(raw).hexdigest()
                files[rel] = h
    head = subprocess.run(["git", "-C", FULL, "rev-parse", "HEAD"],
                          capture_output=True, text=True).stdout.strip()
    out = {
        "_doc": "构建源基线。由 scripts/sync_full_to_pub.py --apply 在两仓一致后自动写入；"
                "CI 的 check-app-source-freshness.py 比对它，证明打进包的 app/ 是本次同步产物。",
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "fullHead": head,
        "files": files,
    }
    path = os.path.join(PUB, "release-tools", "app-source.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1, sort_keys=True)
        fh.write("\n")
    print(f"[基线] release-tools/app-source.json 登记 {len(files)} 文件  fullHead={head[:12]}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--check-missing", action="store_true",
                    help="只拦致命项：脱敏仓有、全量仓没有的文件（缺件/分叉）")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--apply-runtime", action="store_true")
    a = ap.parse_args()
    if not (a.check or a.apply or a.check_missing):
        ap.error("要么 --check / --check-missing 要么 --apply")

    rules = load_rules()
    only_full, only_pub, differ = diff_report(rules)
    print(f"[范围] {FULL} -> {PUB}  清单 {len(PUB_DIRS)} 目录 + {len(PUB_ROOT_FILES)} 根文件")
    print(f"[差异] 全量独有={len(only_full)} 脱敏独有={len(only_pub)} 内容不同={len(differ)}")
    for k in only_full[:20]:
        print(f"   ONLY_FULL  {k}")
    for k in only_pub[:20]:
        print(f"   ONLY_PUB   {k}")
    for k in differ[:20]:
        tag = "脱敏项" if k in rules else "真差异"
        print(f"   DIFFER     {k}  [{tag}]")

    bad = []
    for k in only_full:
        if is_independent(k, rules):
            continue
        print(f"   [公开仓缺件] {k}")
        bad.append(k)
    bad.extend(k for k in scan(PUB) if is_no_pub(k, rules))
    for k in only_pub:
        if k in PUB_ONLY_GENERATED:
            print(f"   [生成物] {k}：脱敏仓专有，每次发布重新生成")
        else:
            print(f"   [脱敏仓独有] {k}：全量仓没有这份文件 —— 缺件/分叉，必须搬回全量仓")
            bad.append(k)
    for k in differ:
        if k in rules:
            v = verify_transform(k, os.path.join(FULL, k), os.path.join(PUB, k), rules)
            if v is False:
                print(f"   [脱敏不一致] {k}：按规则改写后仍与脱敏仓不同")
                bad.append(k)
            elif v is None:
                print(f"   [手工维护] {k}：两侧分别维护，机器不判（改一侧必须改另一侧）")
        elif covered(k, rules):
            print(f"   [不进公开包] {k}")
        else:
            bad.append(k)
    if a.check_missing:
        lethal = [k for k in only_pub if k not in PUB_ONLY_GENERATED]
        for k in lethal:
            print(f"   [缺件] {k}：脱敏仓有、全量仓没有 —— 全量仓不是最全，禁止推送")
        print(f"[结论] {'PASS 全量仓没有缺件' if not lethal else f'FAIL 缺 {len(lethal)} 个文件'}")
        return 0 if not lethal else 1
    print(f"[结论] {'PASS 两仓一致' if not bad else f'FAIL 有 {len(bad)} 处，全量仓不是最全/脱敏仓有漂移'}")
    if a.check:
        return 0 if not bad else 1

    written = set()
    # no_pub：全量仓有、公开仓不该有 —— 已经躺在那儿的就移出
    for k in sorted(scan(PUB)):
        if is_no_pub(k, rules):
            os.unlink(os.path.join(PUB, k))
            print(f"   [移出公开包] {k}")
    unregistered = []
    for k in only_full + differ:
        if k not in rules:
            if covered(k, rules):
                continue          # 前缀规则已登记为「不进公开包」，不是漏登记
            if k not in unregistered:
                unregistered.append(k)   # 汇总到上面那段一次说完，不逐行刷屏
            continue
        meta = rules[k]
        src = os.path.join(FULL, k)
        dst = os.path.join(PUB, k)
        if meta.get("opaque"):
            print(f"   [跳过] {k}：两侧分别维护（{meta.get('why','')}）")
            continue
        rewrite(src, dst, meta.get("rules", []), report=k)
        print(f"   [脱敏] {k}")
        written.add(k)
    print(f"[写入] 处理 {len(written)} 个文件")
    if unregistered:
        print(f"[要你登记] {len(unregistered)} 个文件没有脱敏规则，本次没同步：")
        for k in unregistered:
            print(f"   · {k}")
        print("   修法：在 release-tools/desensitize_rules.json（全量仓那份，唯一真源）里补 {\"why\": \"...\", \"rules\": []}（空规则=原样复制）")

    if a.apply_runtime:
        ts = time.strftime("%Y%m%d-%H%M%S")
        bk = os.path.join(BACKUP_ROOT, f"runtime-sync-{ts}")
        for sub in ("ui", "server"):
            src = os.path.join(PUB, "app", sub)
            dst = os.path.join(RUNTIME, sub)
            if not os.path.isdir(src):
                continue
            if os.path.isdir(dst):
                shutil.copytree(dst, os.path.join(bk, sub))
            rs = subprocess.run(["rsync", "-a", "--delete", src + "/", dst + "/"],
                                capture_output=True, text=True)
            print(f"[runtime] {sub} rc={rs.returncode} backup={bk}")

    # ---- 自证 + 写构建源基线 ----
    only_full2, only_pub2, differ2 = diff_report(rules, written)
    bad2 = [k for k in only_full2 if not is_independent(k, rules)]
    bad2 += [k for k in only_pub2 if k not in PUB_ONLY_GENERATED]
    for k in differ2:
        if k in rules:
            v = verify_transform(k, os.path.join(FULL, k), os.path.join(PUB, k), rules)
            if v is False:
                bad2.append(k)
        elif not covered(k, rules):
            bad2.append(k)
    # opaque = 两侧分别维护，机器不判（原来只有 --check 认这条，
    # --apply 的复核把它当差异报，于是「剩余差异 … FAIL 仍有 1 处」天天挂着 win/version.json）。
    judged = [k for k in differ2
              if not (k in rules and rules[k].get("opaque"))]
    print(f"[复核] 全量独有={len(only_full2)} 内容不同={len(differ2)} "
          f"（其中 opaque 不判 {len(differ2) - len(judged)}）")
    for k in judged:
        print(f"   [剩余差异] {k}")
    print("[结论]", "PASS 脱敏仓已与全量仓一致" if not bad2 else f"FAIL 仍有 {len(bad2)} 处")
    if bad2:
        return 1

    # 只有「两仓真一致」才登记构建源基线，供 CI 的 check-app-source-freshness.py 比对
    write_app_source_record()
    return 0


if __name__ == "__main__":
    sys.exit(main())
