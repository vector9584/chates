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
import time

FULL = "/vol3/@apphome/chates/data/workspace/chates-gitea"
PUB = "/vol3/@apphome/chates/data/workspace/chates"
RUNTIME = "/vol3/@appcenter/chates"
BACKUP_ROOT = "/vol3/@apphome/chates/data/backup"
RULES = "/vol3/@apphome/chates/data/scripts/desensitize_rules.json"

# pre-push 钩子用：脱敏仓一侧取 git 索引而不是工作区（临时分支/选择性推送不误拦）
USE_INDEX = os.environ.get("SYNC_PUB_INDEX") == "1"

# 同步范围：app/ 下的代码。electron/ win/ release-tools/ 由脱敏仓自己维护（打包链只在这里）。
SYNC_SUBDIRS = ("app",)

SKIP_DIRS = {"__pycache__", ".git", "node_modules", ".pytest_cache", ".vscode", "_vendor"}
SKIP_SUFFIX = (".pyc", ".pyo", ".log", ".tmp", ".map")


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
        if r.returncode == 0:
            return hashlib.sha256(r.stdout).hexdigest()
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def scan(base: str) -> dict:
    out = {}
    for sub in SYNC_SUBDIRS:
        root = os.path.join(base, sub)
        if not os.path.isdir(root):
            continue
        for p in iter_files(root):
            out[os.path.relpath(p, base).replace(os.sep, "/")] = p
    return out


def rewrite(src_path: str, dst_path: str, rules: list, report: str | None = None) -> None:
    """按脱敏规则改写并写入。规则形如 {"find":"...","replace":"..."}，逐条 replace。"""
    with open(src_path, "rb") as fh:
        raw = fh.read()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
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


def diff_report(rules: dict):
    a, b = scan(FULL), scan(PUB)
    only_full = sorted(k for k in a if k not in b)
    only_pub = sorted(k for k in b if k not in a)
    differ = []
    for k in sorted(a):
        if k in b and sha(a[k]) != sha(b[k]):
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


def verify_transform(k: str, full_path: str, pub_path: str, rules: dict) -> bool:
    """脱敏项的真判据：把全量内容按规则改写后，必须与脱敏仓那份逐字节相等。
    opaque=true 的（两侧内容本就要分别维护）无法机器核对，返回 None 表示「不判」。"""
    meta = rules.get(k, {})
    if meta.get("opaque"):
        return None
    rs = meta.get("rules", [])
    tmp = "/tmp/.sync_verify_tmp"
    rewrite(full_path, tmp, rs, report=f"verify:{k}")
    ok = sha(tmp) == sha(pub_path)
    if not ok:
        # 逐字节找第一处不同，规则漏写时能立刻看见
        a = open(tmp, "rb").read()
        b = open(pub_path, "rb").read()
        for i in range(min(len(a), len(b))):
            if a[i] != b[i]:
                print(f"   [首个不同] {k}@{i} 改写={a[max(0,i-25):i+25]!r} 脱敏={b[max(0,i-25):i+25]!r}")
                break
        else:
            print(f"   [长度差] {k} 改写={len(a)}B 脱敏={len(b)}B 尾部={a[-20:]!r} vs {b[-20:]!r}")
    os.unlink(tmp)
    return ok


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
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--apply-runtime", action="store_true")
    a = ap.parse_args()
    if not (a.check or a.apply):
        ap.error("要么 --check 要么 --apply")

    rules = load_rules()
    only_full, only_pub, differ = diff_report(rules)
    print(f"[范围] {FULL} -> {PUB}  子目录={','.join(SYNC_SUBDIRS)}")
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
        if covered(k, rules):
            print(f"   [不进公开包] {k}")
        else:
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
    print(f"[结论] {'PASS 两仓一致' if not bad else f'FAIL 有 {len(bad)} 处脱敏仓落后，需要 --apply'}")
    if a.check:
        return 0 if not bad else 1

    copied = 0
    unregistered = []
    for k in only_full + differ:
        if k not in rules:
            unregistered.append(k)
            print(f"   [跳过] {k}：脱敏规则未登记，不覆盖（先写规则再同步）")
            continue
        meta = rules[k]
        src = os.path.join(FULL, k)
        dst = os.path.join(PUB, k)
        if meta.get("opaque"):
            print(f"   [跳过] {k}：两侧分别维护（{meta.get('why','')}）")
            continue
        rewrite(src, dst, meta.get("rules", []), report=k)
        print(f"   [脱敏] {k}")
        copied += 1
    print(f"[写入] 处理 {copied} 个文件")
    if unregistered:
        print(f"[要你登记] {len(unregistered)} 个文件没有脱敏规则，本次没同步：")
        for k in unregistered:
            print(f"   · {k}")
        print("   修法：在 data/scripts/desensitize_rules.json 里补 {\"why\": \"...\", \"rules\": []}（空规则=原样复制）")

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
    only_full2, only_pub2, differ2 = diff_report(rules)
    bad2 = [k for k in only_full2 if not covered(k, rules)]
    for k in differ2:
        if k in rules:
            v = verify_transform(k, os.path.join(FULL, k), os.path.join(PUB, k), rules)
            if v is False:
                bad2.append(k)
        elif not covered(k, rules):
            bad2.append(k)
    print(f"[复核] 全量独有={len(only_full2)} 内容不同={len(differ2)}")
    for k in differ2:
        print(f"   [剩余差异] {k}")
    print("[结论]", "PASS 脱敏仓已与全量仓一致" if not bad2 else f"FAIL 仍有 {len(bad2)} 处")
    if bad2:
        return 1

    # 只有「两仓真一致」才登记构建源基线，供 CI 的 check-app-source-freshness.py 比对
    write_app_source_record()
    return 0


if __name__ == "__main__":
    sys.exit(main())
