#!/bin/bash
# 从成品包里取出 app/ 目录，供新鲜度闸比对。
#   exe：NSIS 安装包 → $PLUGINSDIR/app-64.7z → resources/chates.tgz → ./app
#        早期包是 7z 里直接放 resources/chates/，两种都认。
#   fpk：本仓 build-fpk.sh 手工 tar 出来的是 tar.gz（成员 app.tgz/cmd/config/manifest…），
#        直接 tar xzf 解一层拿 app.tgz；若是 fnpack 产的真 fpk（ar/deb 结构）再用 7z。
# 2026-11-30 实测：把 .fpk 交给 7z 只会按 gzip 解出一层裸 tar 文件，找不到 app.tgz。
# 用法: extract-pkg-app.sh <包> <输出目录>   成功时 <输出目录>/app 存在
set -euo pipefail
PKG="$1"; OUT="$2"
case "$PKG" in
  *.exe) KIND=exe ;;
  *.fpk) KIND=fpk ;;
  *) echo "未知包类型: $PKG" >&2; exit 2 ;;
esac
rm -rf "$OUT"; mkdir -p "$OUT/x"

if [ "$KIND" = fpk ]; then
  TGZ=""
  if tar xzf - -C "$OUT/x" < "$PKG" 2>/dev/null && [ -f "$OUT/x/app.tgz" ]; then
    TGZ="$OUT/x/app.tgz"
  else
    # fnpack 打的真 fpk（ar/deb 结构）
    rm -rf "$OUT/x"; mkdir -p "$OUT/x"
    7z x -y -o"$OUT/x" "$PKG" >/dev/null
    TGZ=$(find "$OUT/x" -name 'app.tgz' | head -1)
  fi
  [ -n "$TGZ" ] || { echo "fpk 里找不到 app.tgz" >&2; find "$OUT/x" -maxdepth 2 | head -20 >&2; exit 3; }
  mkdir -p "$OUT/y"
  tar xzf - -C "$OUT/y" < "$TGZ"
  # 两种内层布局都认：手工 tar 有顶层 app/；fnpack 打的 app.tgz 是散开的
  if [ -d "$OUT/y/app" ]; then
    mv "$OUT/y/app" "$OUT/app"
  elif [ -f "$OUT/y/package.json" ] || [ -d "$OUT/y/ui" ]; then
    mv "$OUT/y" "$OUT/app"
  else
    echo "app.tgz 内层既不是 app/ 也不像 app 根" >&2; ls "$OUT/y" | head >&2; exit 4
  fi
  echo "OK fpk -> $OUT/app"
  exit 0
fi

# exe
7z x -y -o"$OUT/x" "$PKG" >/dev/null
SEVEN=$(find "$OUT/x" -name 'app-64.7z' -o -name 'app-32.7z' | head -1)
mkdir -p "$OUT/y"
if [ -n "$SEVEN" ]; then
  7z x -y -o"$OUT/y" "$SEVEN" >/dev/null
  TGZ=$(find "$OUT/y" -name 'chates.tgz' | head -1)
  if [ -n "$TGZ" ]; then
    mkdir -p "$OUT/z"; tar xzf - -C "$OUT/z" < "$TGZ"
    [ -d "$OUT/z/app" ] || { echo "chates.tgz 内层不是 app/" >&2; exit 5; }
    mv "$OUT/z/app" "$OUT/app"
  elif ls "$OUT"/y/resources/payload-app-*.tgz >/dev/null 2>&1; then
    # 2026-12-01：build-exe 自 11-30 起改成 payload 分块（payload-app-NN.tgz
    # 把 app/+data/ 切成 N 块，供 NSIS 逐块报进度 + runtime 按指纹跳过）。
    # 单包 chates.tgz 已不再生成，本脚本当时漏改，导致发布闸在「包内容新鲜度
    # 核对」一步以 exit 6 挂掉，exe/fpk 都构建成功却不发布。
    # 修法：所有 app 块解到同一目录合并，再取 app/。
    mkdir -p "$OUT/z"
    for f in "$OUT"/y/resources/payload-app-*.tgz; do
      # stdin keeps drive-qualified archive names out of GNU tar’s remote syntax.
      tar xzf - -C "$OUT/z" < "$f"
    done
    [ -d "$OUT/z/app" ] || { echo "payload-app 块内层不是 app/" >&2; ls "$OUT/z" | head >&2; exit 8; }
    mv "$OUT/z/app" "$OUT/app"
  elif [ -d "$OUT/y/resources/chates/app" ]; then
    cp -a "$OUT/y/resources/chates/app" "$OUT/app"
  else
    echo "exe 里既没 chates.tgz 也没 resources/chates/app" >&2; find "$OUT/y" -maxdepth 3 | head -20 >&2; exit 6
  fi
else
  7z x -y -o"$OUT/y" "$PKG" >/dev/null
  [ -d "$OUT/y/app" ] || { echo "exe 里找不到 app-64.7z，且顶层不是 app/" >&2; exit 7; }
  cp -a "$OUT/y/app" "$OUT/app"
fi
echo "OK exe -> $OUT/app"
