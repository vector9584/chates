#!/usr/bin/env python3
"""打包新鲜度闸：证明"打进包的 app/ui + app/server 就是当前这次 commit 的那份"。

为什么存在（2026-11-29 事故）：1.20.9 的 exe 里前端是 11-27 的旧快照，
但包能装上、能跑、版本号也对，人肉根本没发现。根因是发布仓 app/ 漏了 11-29
那批前端改动，构建读的就是漏掉的那份。事后靠逐文件解包比对才抓到。

为什么只管 ui/ 与 server/：这两处是"发布仓 vs 全量仓"漏同步的现场，也是 11-27
那次（顶部工具条、gh 登录按钮）和 11-29 那次（专家库、下载区）的现场。内核
hermes-src 是独立 Release 资产（tag=kernel），不归本闸管；server/_vendor 与
package.json 在 Windows 侧由构建重装/改写（实测差 266 个文件），也排除。

闸门做法 —— 不信任任何"看起来新"，只认哈希：
  本轮 commit 的 app/ 先算出 {相对路径: sha256} 清单（--emit）。
  构建时把同一份清单写进包内 app/BUILD-MANIFEST.txt，并记住 HEAD 的完整 sha。
  验的时候跑两道：
    ① 包内清单 vs 包内实际文件  —— 证明清单没撒谎、包没被掉包
    ② 包内清单 vs 本轮 commit 的清单 —— 证明包是这次提交打的
  任一不符 → exit 1。

本地用法（推之前就该知道会不会红）：
  python3 release-tools/verify-build-freshness.py --emit /tmp/base.txt --pkg-dir app
  python3 release-tools/verify-build-freshness.py --pkg-dir <解包后的 app> \\
      --expect-manifest /tmp/base.txt --head $(git rev-parse HEAD)
"""
import argparse
import hashlib
import os
import sys

# 比对范围：ui/ 与 server/ 的源码。
# 不比对 package.json：Windows 侧 electron-builder 会改写它。
# 不比对 server/_vendor/**：exe 构建时用 npm 重装依赖，版本与仓库内那份不同
# （2026-11-30 实测：旧 exe 与 fpk 的 app/ 差 266 个文件，全是 _vendor 与
#  package.json，属于构建产物差异，不是漏同步）。排除后剩下的差异才是真问题。
SCOPE_DIRS = ("ui", "server")
EXCLUDE_PREFIX = ("server/_vendor/",)

# 构建期会被注入改写的文件：不参与哈希比对（否则每次都红，变成噪音闸），
# 改为专项断言。目前两处：panel-issues-ui.js 的上报地址、github-oauth.js 的中转地址。
INJECTED = {
    "server/github-oauth.js": {
        "placeholder": "__CHATES_OAUTH_RELAY__",
        "why": "打包时用 CHATES_OAUTH_RELAY 换成中转 host（公开仓里是占位符）",
    },
    "ui/js/panel-issues-ui.js": {
        "placeholder": "__CHATES_REPORT_URL__",
        "why": "打包时用 CHATES_REPORT_URL 换成真地址（公开仓里是占位符）",
    },
    "server/panel-maintenance.js": {
        "placeholder": "__CHATES_OAUTH_RELAY__",
        "why": "维护页读 GitHub 版本/提交走中转，host 同 oauth 一样打包期注入",
    },
    "server/panel-update.js": {
        "placeholder": "__CHATES_OAUTH_RELAY__",
        "why": "更新检查走同一中转，host 打包期注入",
    },
}

SKIP_DIRS = {"__pycache__", ".git", "node_modules", ".pytest_cache", ".vscode"}
SKIP_SUFFIX = (".pyc", ".pyo", ".log", ".tmp", ".map")

MANIFEST_NAME = "BUILD-MANIFEST.txt"


def iter_files(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for f in sorted(filenames):
            if f.endswith(SKIP_SUFFIX):
                continue
            p = os.path.join(dirpath, f)
            if os.path.islink(p):
                continue
            yield p


def scoped_paths(root):
    """按 SCOPE 列出要算哈希的绝对路径。"""
    for name in SCOPE_DIRS:
        d = os.path.join(root, name)
        if not os.path.isdir(d):
            continue
        for p in iter_files(d):
            rel = os.path.relpath(p, root).replace(os.sep, "/")
            if any(rel.startswith(x) for x in EXCLUDE_PREFIX):
                continue
            yield p


# 文本类文件：哈希前统一行尾。Windows 侧构建会把 .js/.css/.html 全转成 CRLF
# （2026-11-30 实测：旧 exe 里 server/*.js 2772 行全是 CRLF，仓库里是 LF，
#  去掉 \r 后逐字节相等）。不规范化的话 exe 每次红 246 个文件，闸就成噪音了。
TEXT_SUFFIX = (".js", ".mjs", ".cjs", ".css", ".html", ".htm", ".json",
               ".md", ".txt", ".svg", ".yml", ".yaml", ".map",
               ".py", ".php", ".sh", ".ini", ".cfg", ".conf")


# 二进制：不做行尾替换。其余一律按文本处理——ui/config、ui/manifest.webmanifest
# 这类无扩展名文件在 Windows 侧同样被转成 CRLF（实测 18 / 35 处），只按扩展名判会漏。
BIN_SUFFIX = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
              ".woff", ".woff2", ".ttf", ".otf", ".eot",
              ".zip", ".gz", ".tgz", ".7z", ".exe", ".dll", ".so", ".node",
              ".pdf", ".mp3", ".mp4", ".db", ".sqlite", ".wasm")


def sha256_of(path):
    # 整文件读：SCOPE 内最大文件几个 MB，可接受；分块读会让 \r\n 跨块边界漏替换。
    with open(path, "rb") as fh:
        data = fh.read()
    if not path.lower().endswith(BIN_SUFFIX):
        data = data.replace(b"\r\n", b"\n")
    return hashlib.sha256(data).hexdigest(), len(data)


def manifest_of(root):
    out = {}
    total = 0
    for p in scoped_paths(root):
        rel = os.path.relpath(p, root).replace(os.sep, "/")
        if rel in INJECTED:
            continue
        h, size = sha256_of(p)
        out[rel] = h
        total += size
    return out, total


def check_injected(root):
    """注入类文件的专项断言：必须在包里，且占位符必须已被替换掉。"""
    bad = []
    for rel, meta in INJECTED.items():
        p = os.path.join(root, rel)
        if not os.path.isfile(p):
            bad.append(f"{rel} 不在包里")
            continue
        txt = open(p, encoding="utf-8", errors="replace").read()
        if meta["placeholder"] in txt:
            bad.append(f"{rel} 仍含占位符 {meta['placeholder']} → {meta['why']} 这一步没跑")
    return bad


def load_manifest(path):
    """解析 sha256sum 风格清单（两空格分隔）。

    坑（2026-11-30 反例自检抓到）：不能用 split(None,1)。哈希尾巴恰好是数字时
    （如 …ac9d 后跟两空格）会被当成路径的一部分，于是路径变成 "ac9d ui/index.html"
    查不到，比对静默跳过 —— 文件明明改了却报 PASS。所以按定宽切。
    """
    d = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n").rstrip("\r")
            if not line.strip() or line.startswith("#"):
                continue
            if len(line) > 66 and line[64:66] == "  ":
                d[line[66:].strip()] = line[:64]
            else:
                parts = line.split(None, 1)
                if len(parts) == 2 and len(parts[0]) == 64:
                    d[parts[1].strip()] = parts[0]
    return d


def diff(a, b, label_a, label_b, limit=15):
    only_a = sorted(set(a) - set(b))
    only_b = sorted(set(b) - set(a))
    changed = sorted(k for k in set(a) & set(b) if a[k] != b[k])
    if only_a:
        print(f"[FAIL] 只在 {label_a} ({len(only_a)}/{limit}): {only_a[:limit]}")
    if only_b:
        print(f"[FAIL] 只在 {label_b} ({len(only_b)}/{limit}): {only_b[:limit]}")
    if changed:
        print(f"[FAIL] 内容不同 ({len(changed)}): {changed[:limit]}")
    return bool(only_a or only_b or changed)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--emit", help="生成清单到该路径")
    ap.add_argument("--pkg-dir", required=True, help="app 目录（含 ui/、server/）")
    ap.add_argument("--expect-manifest", help="本轮 commit 的清单（验的时候要）")
    ap.add_argument("--head", default=os.environ.get("GITHUB_SHA", ""), help="本轮 commit sha")
    ap.add_argument("--commit-label", default="", help="写进清单头的 commit 标签")
    ap.add_argument("--allow-head-mismatch", action="store_true",
                    help="只验包内自洽，不要求清单头 commit 等于 --head。给部署场景用："
                         "清单由 deploy 按磁盘实际内容重算，描述「装的是什么」而非「哪个 commit 打的」")
    ap.add_argument("--deploy-mode", action="store_true",
                    help="部署态：不跑注入断言（占位符保持原样是本机部署的正确状态，"
                         "替换只发生在打包链路里）")
    a = ap.parse_args()

    if not os.path.isdir(a.pkg_dir):
        print(f"[FAIL] 目录不存在: {a.pkg_dir}")
        return 1

    if a.emit:
        files, total = manifest_of(a.pkg_dir)
        if not files:
            print(f"[FAIL] {a.pkg_dir} 下按范围没找到任何文件（ui/ server/ package.json）")
            return 1
        with open(a.emit, "w", encoding="utf-8") as f:
            f.write(f"# commit {a.head or a.commit_label or 'unknown'}\n")
            f.write(f"# files {len(files)} bytes {total}\n")
            for rel in sorted(files):
                f.write(f"{files[rel]}  {rel}\n")
        print(f"清单已写 {a.emit}  files={len(files)}  bytes={total}  commit={(a.head or a.commit_label or '-')[:12]}")
        return 0

    inner = os.path.join(a.pkg_dir, MANIFEST_NAME)
    if not os.path.exists(inner):
        print("[FAIL] 包内没有 BUILD-MANIFEST.txt → 这个包不是本流程打的，来源不可信")
        return 1
    with open(inner, encoding="utf-8") as f:
        head = f.readline().strip()
    pkg_commit = head.replace("# commit", "").strip()
    print(f"包内清单 commit = {pkg_commit or '?'}   本轮 commit = {a.head[:12] or '?'}")
    if (not a.allow_head_mismatch) and a.head and pkg_commit and not (
            a.head.startswith(pkg_commit) or pkg_commit.startswith(a.head)):
        print(f"[FAIL] 包内 commit 与本轮不一致 → 这个包是别的提交打的")
        return 1

    # ① 包内清单 vs 包内实际文件：防"清单是一份、文件是另一份"
    actual, _ = manifest_of(a.pkg_dir)
    pkg = load_manifest(inner)
    if diff(pkg, actual, "包内清单", "包内实际文件"):
        print("[FAIL] 包内清单与实际文件不符 → 包被替换过，或清单是伪造的")
        return 1

    # ①b 注入类文件专项断言（部署态跳过：本机就是这个占位符原样状态）
    injected_bad = [] if a.deploy_mode else check_injected(a.pkg_dir)
    if injected_bad:
        for b in injected_bad:
            print(f"[FAIL] {b}")
        return 1

    # ② 包内清单 vs 本轮 commit 清单（不给 expect 就只验包内自洽）
    if not a.expect_manifest:
        print(f"[PASS] {len(actual)} 个文件包内自洽；未给 --expect-manifest，跳过与 commit 的比对")
        return 0

    exp = load_manifest(a.expect_manifest)
    if diff(actual, exp, "包内", "本轮 commit"):
        print(f"[FAIL] 包与本轮 commit 不一致  pkg={len(actual)} exp={len(exp)}")
        print("       → 打包读到的 app/ 不是这次提交的那份（漏同步 / 旧快照 / 内核里混进旧前端）")
        return 1

    print(f"[PASS] {len(actual)} 个文件（ui/ + server/，排除 _vendor 与 package.json）"
          f"逐文件 sha256 一致；commit={pkg_commit[:12]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
