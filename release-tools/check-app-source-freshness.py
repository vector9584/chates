#!/usr/bin/env python3
"""构建源新鲜度：这个仓的 app/ui + app/server 是不是最新一次从全量仓同步下来的那份。

为什么存在（2026-11-30 主人追问「为什么全量库会回滚、打包会漏东西」）：
  verify-build-freshness.py 证明的是「包 == 本仓 app/」，它管不了「本仓 app/ 本身就旧」。
  1.20.9 的 exe 里前端停在 11-27，正是因为本仓 app/ 落后于全量仓，而没有任何闸拦。

判据（不靠自觉，靠哈希）：
  同步脚本（scripts/sync_full_to_pub.py）每次 --apply 后写一份
  release-tools/app-source.json：{generatedAt, fullHead, files:{relpath: sha256}}。
  这里重新算 app/ui + app/server 的哈希，跟登记表逐条比：
    · 登记表里有、仓库里没了        -> 红（文件被删）
    · 仓库里有、登记表里没登记      -> 红（新文件没经过同步）
    · 哈希不同                      -> 红（本地改过没回全量仓）
  没有登记表 -> 红（从没同步过，等于在盲打）。

用法：python3 release-tools/check-app-source-freshness.py
"""
from __future__ import annotations

import hashlib
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RECORD = os.path.join(ROOT, "release-tools", "app-source.json")
SCOPE = ("ui", "server")

# 构建期注入改写的文件，哈希必然变，不参与比对（与 verify-build-freshness 同口径）
INJECTED = {"ui/js/panel-issues-ui.js"}
# 构建期重装依赖的目录
SKIP_DIRS = {"_vendor", "__pycache__", "node_modules"}
SKIP_SUFFIX = (".pyc", ".pyo", ".log", ".tmp", ".map")


def sha(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def norm_sha(path: str) -> str:
    """文本统一去掉 \\r：Windows 侧构建会把行尾改成 CRLF。"""
    raw = open(path, "rb").read()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return hashlib.sha256(raw).hexdigest()
    return hashlib.sha256(text.replace("\r\n", "\n").replace("\r", "\n").encode()).hexdigest()


def current() -> dict:
    out = {}
    app = os.path.join(ROOT, "app")
    for sub in SCOPE:
        base = os.path.join(app, sub)
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            for f in sorted(filenames):
                if f.endswith(SKIP_SUFFIX):
                    continue
                p = os.path.join(dirpath, f)
                if os.path.islink(p):
                    continue
                rel = os.path.relpath(p, app).replace(os.sep, "/")
                if rel in INJECTED:
                    # 构建期会被改写的文件只验「在不在」，不比对哈希
                    out[rel] = "INJECTED"
                    continue
                out[rel] = norm_sha(p)
    return out


def check_nsis_ascii() -> int:
    """NSIS 脚本必须纯 ASCII（2026-11-30 立）。

    makensis 按系统 ANSI 码页解析 .nsh：中文字节会吞掉行尾换行、把下一条语句
    当成注释吃掉，DetailPrint 里的中文在安装界面上显示成乱码 —— 而编译照样
    成功，只有行为变了，所以必须当硬闸拦。
    """
    nsh = os.path.join(ROOT, "electron", "build", "installer.nsh")
    if not os.path.isfile(nsh):
        print("::error::缺 electron/build/installer.nsh")
        return 1
    bad = []
    with open(nsh, "rb") as fh:
        for i, line in enumerate(fh, 1):
            if any(b < 0x20 and b not in (0x09, 0x0A, 0x0D) or b > 0x7E for b in line):
                bad.append(i)
    if bad:
        print(f"::error::installer.nsh 含非 ASCII 字节，NSIS 会解析出错（行号 {bad[:10]}）")
        print("判据：注释和字符串都算。改成英文后再提交。")
        return 1
    print("[PASS] installer.nsh 纯 ASCII")
    return 0


def check_payload_pipeline() -> int:
    """载荷必须"分块 + 可跳过"，不许退回单包（2026-11-30 立）。

    单包 186 MB 在 app-64.7z 里只算一个条目，NSIS 按条目推进度条，
    用户看到的就是"进度条卡死/没有进度"。这条闸锁住三件事：
      1) build-exe.sh 走 pack_payload.py，不再 `tar -czf` 打整包；
      2) extraResources 带上 payload-*.tgz / payload.json；
      3) pack 产物存在时，manifest 的每个 sha256 与文件对得上，
         且 installer.nsh 里出现的块名与 manifest 一一对应、runtime hash 一致。
    """
    build = os.path.join(ROOT, "release-tools", "build-exe.sh")
    nsh = os.path.join(ROOT, "electron", "build", "installer.nsh")
    pkg = os.path.join(ROOT, "electron", "package.json")
    res = os.path.join(ROOT, "electron", "resources")
    fail = []

    src = open(build, encoding="utf-8").read() if os.path.isfile(build) else ""
    if "pack_payload.py" not in src:
        fail.append("build-exe.sh 没调用 pack_payload.py")
    if "tar -czf \"$TARF\"" in src:
        fail.append("build-exe.sh 又回去打单包 chates.tgz 了")

    try:
        pkgd = json.load(open(pkg, encoding="utf-8"))
        filters = " ".join(str(e.get("filter", "")) for e in pkgd["build"]["extraResources"])
        if "payload-*.tgz" not in filters or "payload.json" not in filters:
            fail.append("electron/package.json extraResources 缺 payload 过滤项")
    except Exception as exc:  # noqa: BLE001
        fail.append(f"读 electron/package.json 失败: {exc}")

    nsh_text = open(nsh, encoding="ascii").read() if os.path.isfile(nsh) else ""
    for marker in (";@PAYLOAD_BLOCK_BEGIN@", ";@PAYLOAD_BLOCK_END@", "chatesUnpackPayload"):
        if marker not in nsh_text:
            fail.append(f"installer.nsh 缺 {marker}")

    man_path = os.path.join(res, "payload.json")
    if os.path.isfile(man_path):
        man = json.load(open(man_path, encoding="utf-8"))
        rt = man.get("runtime") or {}
        app = man.get("app") or {}
        if not app.get("chunks") or not rt.get("chunks"):
            fail.append("payload.json 分组为空")
        # runtime hash 必须和 NSIS 里写死的跳过判据一致，否则重装永远不跳过
        if rt.get("hash8") and ('!define CHATES_RT_HASH "%s"' % rt["hash8"]) not in nsh_text:
            fail.append(f"installer.nsh 的 CHATES_RT_HASH 不是 {rt.get('hash8')}（splice 没跑或跑旧了）")
        for group, data in (("app", app), ("runtime", rt)):
            for ch in data.get("chunks", []):
                p = os.path.join(res, ch["name"])
                if not os.path.isfile(p):
                    fail.append(f"缺块 {ch['name']}")
                    continue
                if sha(p) != ch["sha256"]:
                    fail.append(f"{ch['name']} sha256 与 manifest 不符")
                if ch["name"] not in nsh_text:
                    fail.append(f"{ch['name']} 没出现在 installer.nsh")
        print(f"[PASS] payload 分块：app {len(app.get('chunks', []))} 块 hash {app.get('hash8')}"
              f" / runtime {len(rt.get('chunks', []))} 块 hash {rt.get('hash8')}")
    else:
        print("[SKIP] 还没 pack 产物（payload.json 不存在），只检查了接线")

    if fail:
        for f in fail:
            print(f"::error::{f}")
        return 1
    print("[PASS] 载荷走分块解压链路")
    return 0


def main() -> int:
    if "--payload-only" in sys.argv:
        return check_payload_pipeline()
    rc = check_nsis_ascii()
    if rc:
        return rc
    rc = check_payload_pipeline()
    if rc:
        return rc
    if rc:
        return rc
    if not os.path.isfile(RECORD):
        print(f"::error::缺 app-source.json（{RECORD}）——本仓 app/ 从未登记过同步基线")
        print("本地生成：python3 scripts/sync_full_to_pub.py --apply")
        return 1
    rec = json.load(open(RECORD, encoding="utf-8"))
    want = rec.get("files") or {}
    have = current()
    # 注入文件不该出现在基线里：它每次构建都会被改，登记了就是假红
    want = {k: v for k, v in want.items() if k not in INJECTED}
    have = {k: v for k, v in have.items() if k not in INJECTED}
    missing = sorted(k for k in want if k not in have)
    extra = sorted(k for k in have if k not in want)
    differ = sorted(k for k in want if k in have and want[k] != have[k])

    print(f"基线：{rec.get('generatedAt','?')}  全量仓 HEAD={rec.get('fullHead','?')[:12]}")
    print(f"范围 {SCOPE}  登记 {len(want)} 文件 / 实有 {len(have)} 文件")
    for label, lst in (("缺失", missing), ("未登记", extra), ("哈希不同", differ)):
        if lst:
            print(f"[{label}] {len(lst)}")
            for k in lst[:15]:
                print(f"   {k}")
    if missing or extra or differ:
        print("::error::app/ 与同步基线不一致——脱敏仓的 app/ 不是最新同步产物，禁止打包")
        print("修法：全量仓改完后跑 python3 scripts/sync_full_to_pub.py --apply，提交 app-source.json")
        return 1
    print(f"[PASS] app/ 与基线一致（{len(have)} 文件），构建源是当前同步产物")
    return 0


if __name__ == "__main__":
    sys.exit(main())
