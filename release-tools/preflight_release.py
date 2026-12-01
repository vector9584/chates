#!/usr/bin/env python3
# ============================================================================
# preflight_release.py — 发版前的三道硬闸，任何一道不过就 exit 1
#
# 为什么要有这个脚本（2026-12-01 事故）：
#   1.20.10 发出去后，Windows 端工具卡只显示 "planning 3 task(s)"。
#   查下来不是前端漏渲染，而是内核源站 hermes-src.git 被归档后停在 11-23，
#   而 vol3 部署树里跑的是 11-29~12-01 的代码。CI 每次从 tag=kernel 拉 tgz，
#   拿到的永远是旧内核 —— 前端再对也拿不到 args。
#
#   同时脱敏仓落后全量仓 16 个文件（含 core/router.js、panels/terminal.js），
#   而 GitHub 打包只读脱敏仓的 app/。两个洞叠在一起，包必然残缺。
#
# 三道闸：
#   闸一 内核一致性：tag=kernel 上的 tgz 必须包含部署树的当前代码
#        （比对几个关键文件的 sha256 + 补丁特征串）
#   闸二 两仓一致性：sync_full_to_pub.py --check 必须 PASS
#   闸三 版本一致性：win/version.json 与 electron/package.json 版本相同，
#        且 kernel_commit 等于内核仓 HEAD
#
# 用法：
#   python3 release-tools/preflight_release.py            # 全跑
#   python3 release-tools/preflight_release.py --skip-net # 不查 GitHub（离线/调试）
#
# 在 make-kernel-tgz.sh 之后、push 之前跑。CI 里也在打包前跑一次。
# ============================================================================
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUB = os.path.join(os.path.dirname(ROOT), "chates")          # 脱敏仓
KERNEL_REPO = "/vol3/@apphome/chates/data/workspace/hermes-src.git"
DEPLOY_KERNEL = "/vol3/@appcenter/chates/hermes-src"
ENV_FILE = "/vol3/@apphome/chates/data/.env"

# 闸一要盯的文件：改过就必须进包的地方
CRITICAL = [
    "gateway/platforms/api_server.py",
    "agent/conversation_loop.py",
    "agent/provider_error_text.py",
    "agent/session_artifact_dir.py",
    "gateway/platforms/qqbot/adapter.py",
]

# 补丁特征串：缺一条就说明被打回旧基线
FINGERPRINTS = [
    ("gateway/platforms/api_server.py", "运行中也把 args 带上", "工具卡富渲染的 args 下发"),
    ("agent/conversation_loop.py", "disguised_error", "中转伪装错误识别"),
    ("agent/session_artifact_dir.py", "vol3/@apphome/chates", "chates 安装路径"),
]


def sh(cmd, timeout=120, cwd=None):
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True,
                       timeout=timeout, cwd=cwd)
    return r.returncode, r.stdout + r.stderr


def read_env(key):
    try:
        for line in open(ENV_FILE, encoding="utf-8", errors="replace"):
            m = re.match(rf"^{key}=(\S+)", line)
            if m:
                return m.group(1).strip("\"'")
    except OSError:
        pass
    return None


def msg(kind, text):
    icon = {"ok": "  [OK]  ", "bad": "  [FAIL]", "info": "  [..]  "}[kind]
    print(icon + text)
    return kind != "bad"


def gate_kernel(online):
    """闸一：kernel release 上的 tgz 与部署树一致"""
    print("\n=== 闸一：内核一致性 ===")
    ok = True
    tgz = os.path.join(ROOT, "kernel", "hermes-src.tgz")

    if not os.path.exists(tgz):
        return msg("bad", f"本地 tgz 不存在：{tgz}（先跑 make-kernel-tgz.sh）")
    size = os.path.getsize(tgz)
    ok &= msg("ok" if size > 20_000_000 else "bad",
              f"本地 tgz {size:,} 字节")

    # 解包抽查特征串
    tmp = "/tmp/_preflight_kernel"
    sh(f"rm -rf {tmp} && mkdir -p {tmp} && tar xzf {tgz} -C {tmp}")
    for rel, needle, why in FINGERPRINTS:
        p = os.path.join(tmp, "hermes-src", rel)
        if not os.path.exists(p):
            ok &= msg("bad", f"{rel} 不在 tgz 里（{why}）")
            continue
        hit = needle in open(p, encoding="utf-8", errors="replace").read()
        ok &= msg("ok" if hit else "bad", f"{rel} 含「{needle}」（{why}）")

    # 关键文件逐哈希对比部署树
    for rel in CRITICAL:
        a = os.path.join(tmp, "hermes-src", rel)
        b = os.path.join(DEPLOY_KERNEL, rel)
        if not (os.path.exists(a) and os.path.exists(b)):
            ok &= msg("bad", f"{rel} 部署树或包里缺失")
            continue
        ha = hashlib.sha256(open(a, "rb").read()).hexdigest()
        hb = hashlib.sha256(open(b, "rb").read()).hexdigest()
        ok &= msg("ok" if ha == hb else "bad",
                  f"{rel} 与部署树{'一致' if ha == hb else '不一致 ' + ha[:8] + ' vs ' + hb[:8]}")

    if online:
        tok = read_env("GITHUB_PAT")
        if not tok:
            ok &= msg("bad", "GITHUB_PAT 未配置，无法核对远端资产")
        else:
            local_sha = hashlib.sha256(open(tgz, "rb").read()).hexdigest()
            url = "https://github.com/vector9584/chates/releases/download/kernel/hermes-src.tgz"
            dst = "/tmp/_preflight_remote.tgz"
            rc, _ = sh(f'curl -sL -H "Authorization: token {tok}" "{url}" -o {dst}', timeout=600)
            if rc != 0 or not os.path.exists(dst):
                ok &= msg("bad", "远端 tgz 下载失败")
            else:
                remote_sha = hashlib.sha256(open(dst, "rb").read()).hexdigest()
                ok &= msg("ok" if remote_sha == local_sha else "bad",
                          f"GitHub kernel 资产{'与本地一致' if remote_sha == local_sha else '不一致（远端是旧的，CI 会打成旧内核）'}")
    else:
        msg("info", "跳过远端核对（--skip-net）")
    return ok


def gate_two_repos():
    """闸二：脱敏仓必须与全量仓一致"""
    print("\n=== 闸二：两仓一致性 ===")
    rc, out = sh(f"cd {ROOT} && python3 release-tools/sync_full_to_pub.py --check", timeout=180)
    tail = [l for l in out.splitlines() if "结论" in l]
    verdict = tail[0] if tail else out[-200:]
    return msg("ok" if rc == 0 else "bad", verdict.strip())


def gate_version():
    """闸三：版本号与 kernel_commit"""
    print("\n=== 闸三：版本一致性 ===")
    ok = True
    win = os.path.join(PUB, "win", "version.json")
    ele = os.path.join(PUB, "electron", "package.json")
    if not (os.path.exists(win) and os.path.exists(ele)):
        return msg("bad", "win/version.json 或 electron/package.json 缺失")

    vw = json.load(open(win, encoding="utf-8"))
    ve = json.load(open(ele, encoding="utf-8"))
    ok &= msg("ok" if vw["version"] == ve["version"] else "bad",
              f"版本号 win={vw['version']} electron={ve['version']}")

    rc, head = sh(f"git --git-dir={KERNEL_REPO} rev-parse --short HEAD")
    head = head.strip()
    kc = vw.get("kernel_commit", "")
    ok &= msg("ok" if kc == head else "bad",
              f"kernel_commit={kc} 内核仓 HEAD={head}" +
              ("" if kc == head else "（改内核后必须更新 version.json）"))
    return ok


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-net", action="store_true", help="跳过 GitHub 远端核对")
    a = ap.parse_args()

    print("=" * 60)
    print("发版前置检查（preflight_release）")
    print("=" * 60)

    r1 = gate_kernel(not a.skip_net)
    r2 = gate_two_repos()
    r3 = gate_version()

    print("\n" + "=" * 60)
    if r1 and r2 and r3:
        print("全部通过，可以发版")
        return 0
    failed = [n for n, r in [("闸一内核", r1), ("闸二两仓", r2), ("闸三版本", r3)] if not r]
    print("阻断发版：" + "、".join(failed))
    print("修完再跑本脚本，不要绕过。")
    return 1


if __name__ == "__main__":
    sys.exit(main())
