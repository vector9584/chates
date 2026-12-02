#!/usr/bin/env python3
"""重算 app/ui/index.html 里所有 ?v= 缓存参数，使其等于目标文件 md5 前 10 位。

为什么要有这个脚本：改完前端忘了 bump ?v=，浏览器吃缓存，用户看到的是旧页面，
而磁盘上明明是新的。手工算容易漏，所以固化成一条命令。

用法：
    python3 scripts/v_bump.py                    # 处理开发仓
    python3 scripts/v_bump.py --dir <项目 app 目录>
    python3 scripts/v_bump.py --check            # 只报告，不改（退出码 1 表示有陈旧项）

两个仓 / 运行目录都能用：给哪个 --dir 就处理谁。
"""
import argparse
import hashlib
import os
import re
import sys

DEFAULT_DIR = "/vol3/@apphome/chates/data/workspace/chates-gitea/app"
PAT = re.compile(r'(?:src|href)="(?:\.\./)?((?:js|css)/[^"?]+)\?v=([0-9a-f]+)"')


def md5_10(path):
    h = hashlib.md5()
    with open(path, "rb") as fp:
        for chunk in iter(lambda: fp.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:10]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=DEFAULT_DIR, help="项目 app 目录（含 ui/index.html）")
    ap.add_argument("--check", action="store_true", help="只检查不改")
    args = ap.parse_args()

    idx = os.path.join(args.dir, "ui", "index.html")
    if not os.path.exists(idx):
        print(f"找不到 {idx}")
        return 2

    html = open(idx, encoding="utf-8").read()
    stale = []
    for path, ver in PAT.findall(html):
        fp = os.path.join(args.dir, "ui", path)
        if not os.path.exists(fp):
            stale.append((path, ver, "文件缺失"))
            continue
        real = md5_10(fp)
        if not ver.startswith(real):
            stale.append((path, ver, real))

    if not stale:
        print(f"OK  {idx} 全部 ?v= 与文件一致")
        return 0

    print(f"{'文件':38} {'现值':12} {'应为':12}")
    print("-" * 66)
    for p, old, new in stale:
        print(f"{p:38} {old:12} {new:12}")

    if args.check:
        print(f"\n陈旧 {len(stale)} 处（--check 模式未修改）")
        return 1

    for p, old, new in stale:
        if new == "文件缺失":
            continue
        html = html.replace(f"{p}?v={old}", f"{p}?v={new}")
    open(idx, "w", encoding="utf-8").write(html)
    print(f"\n已修正 {len(stale)} 处")
    return 0


if __name__ == "__main__":
    sys.exit(main())
