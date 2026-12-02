#!/usr/bin/env python3
"""统一发布代码检查；不改工作树、不连接生产服务，任一子命令失败立即非零退出。"""
import ast
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def run(args):
    print('+ ' + ' '.join(map(str, args)), flush=True)
    subprocess.run(list(map(str, args)), cwd=ROOT, check=True)


def main():
    tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
    shell = []
    python = []
    for rel in tracked:
        if not rel or not rel.startswith(('release-tools/', 'cmd/', 'config/init/', 'dev/hermes-dev.sh')):
            continue
        p = ROOT / rel
        if not p.is_file():
            continue
        if p.suffix == '.py':
            ast.parse(p.read_text(encoding='utf-8'), filename=rel)
            python.append(rel)
        elif p.suffix == '.sh' or (rel.startswith('cmd/') and p.read_bytes().startswith(b'#!/bin/')):
            run(['bash', '-n', p])
            shell.append(rel)
    print(f'PASS Python语法 {len(python)}；shell语法 {len(shell)}', flush=True)
    run(['node', '--check', 'electron/main.js'])
    run(['node', 'release-tools/tests/payload_decision.test.js'])
    run([sys.executable, 'release-tools/tests/test_payload_roundtrip.py'])
    run([sys.executable, 'release-tools/tests/test_listing_performance.py'])
    print('PASS 发布代码检查', flush=True)


if __name__ == '__main__':
    try:
        main()
    except (subprocess.CalledProcessError, SyntaxError, OSError) as exc:
        print(f'FAIL {exc}', file=sys.stderr)
        sys.exit(1)
