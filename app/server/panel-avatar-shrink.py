#!/usr/bin/env python3
"""panel-avatar-shrink.py —— 头像压缩（同步用）

为什么需要：Gist 单文件上限 1 MB、分片上限 700 KB，而用户上传的原图
允许到 5 MB（panel-workspace.js 的 5*1024*1024 限制）。当前实例里就有
一个 1.4 MB 的 51 帧 GIF 当机器人头像，直接 base64 进分片必爆。

做法是「降档不换脸」：
  1. 静态图 → 直接缩到 128px 的 WebP
  2. 动图     → 先试 96px/10fps/64色 的动画 GIF（保住动画）
                → 还超 500 KB 就降到 64px
                → 还是超就放弃动画，取首帧存 WebP
本地原图一个字节都不动，压缩只发生在同步打包那一步。

输出约定（与 panel-chat-compress.py 一致）：最后一行是 JSON。
  {"ok":true,"mime":"image/gif","base64":"...","bytes":123,"kind":"image/gif",
   "note":"96px 动图"}
  {"ok":false,"error":"..."}
"""
import sys
import io
import os
import json
import base64
import tempfile
import subprocess

# 同步分片上限 700 KB，base64 会膨胀 4/3，所以原始字节要压在 500 KB 内留余量
BUDGET = 500 * 1024


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def out(obj):
    print(json.dumps(obj, ensure_ascii=False))
    sys.exit(0)


def fail(msg):
    out({"ok": False, "error": msg})


def try_import_pil():
    try:
        from PIL import Image  # noqa
        return Image
    except Exception as e:
        fail("服务端缺少 Pillow，无法压缩头像：%s" % e)


def shrink_static(Image, data, limit_px=128):
    """静态图：缩到 limit_px 的 WebP。返回 (bytes, note) 或 (None, 原因)"""
    for px in (limit_px, 96, 64):
        try:
            im = Image.open(io.BytesIO(data))
            im.seek(0)
            has_alpha = im.mode in ("RGBA", "LA", "P") or (
                im.mode == "P" and "transparency" in im.info
            )
            im = im.convert("RGBA" if has_alpha else "RGB")
            im.thumbnail((px, px), Image.LANCZOS)
            for q in (82, 70, 58):
                buf = io.BytesIO()
                im.save(buf, "WEBP", quality=q, method=4)
                b = buf.getvalue()
                if len(b) <= BUDGET:
                    return b, "image/webp", "%dpx WebP q%d" % (px, q)
        except Exception as e:
            log("static shrink failed at %dpx: %s" % (px, e))
    return None, None, "静态图压缩后仍超限"


def shrink_animated(ffmpeg, data):
    """动图：转 96px/10fps/64色 GIF，超限再降 64px。返回 (bytes, mime, note)"""
    tmp = tempfile.mkdtemp(prefix="avatar-")
    src = os.path.join(tmp, "in")
    with open(src, "wb") as f:
        f.write(data)
    try:
        for px in (96, 64):
            for fps in (10, 8):
                dst = os.path.join(tmp, "out_%d_%d.gif" % (px, fps))
                vf = (
                    "fps=%d,scale=%d:-1:flags=lanczos,split[a][b];"
                    "[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=bayer"
                ) % (fps, px)
                r = subprocess.run(
                    [ffmpeg, "-y", "-loglevel", "error", "-i", src, "-vf", vf, dst],
                    capture_output=True,
                            timeout=120,
                )
                if r.returncode == 0 and os.path.exists(dst):
                    b = open(dst, "rb").read()
                    if len(b) <= BUDGET:
                        return b, "image/gif", "%dpx/%dfps 动图 GIF" % (px, fps)
                    log("%dpx/%dfps 动图 %d 字节，超预算" % (px, fps, len(b)))
    except subprocess.TimeoutExpired:
        log("ffmpeg 超时")
    finally:
        for f in os.listdir(tmp):
            try:
                os.unlink(os.path.join(tmp, f))
            except OSError:
                pass
        try:
            os.rmdir(tmp)
        except OSError:
            pass
    return None, None, "动图压缩后仍超限"


def main():
    if len(sys.argv) < 2:
        fail("用法: panel-avatar-shrink.py <头像文件>")
    path = sys.argv[1]
    if not os.path.exists(path):
        fail("头像文件不存在: %s" % path)
    data = open(path, "rb").read()
    if not data:
        fail("头像文件是空的")

    Image = try_import_pil()

    # 判断是否动图：GIF 且帧数 > 1
    frames = 1
    kind = ""
    try:
        im = Image.open(io.BytesIO(data))
        kind = (im.format or "").upper()
        frames = int(getattr(im, "n_frames", 1) or 1)
    except Exception as e:
        log("识别失败，按静态处理: %s" % e)

    # 已经足够小：原样回传，不重编码（避免二次损失）
    if len(data) <= BUDGET:
        mime = {
            "GIF": "image/gif",
            "PNG": "image/png",
            "JPEG": "image/jpeg",
            "WEBP": "image/webp",
        }.get(kind, "image/png")
        out({
            "ok": True, "mime": mime,
            "base64": base64.b64encode(data).decode("ascii"),
            "bytes": len(data), "note": "原图未超限，原样同步",
        })

    ffmpeg = None
    for cand in ("/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"):
        if os.path.exists(cand):
            ffmpeg = cand
            break
    if not ffmpeg:
        import shutil
        ffmpeg = shutil.which("ffmpeg")

    if frames > 1 and ffmpeg:
        b, mime, note = shrink_animated(ffmpeg, data)
        if b:
            out({
                "ok": True, "mime": mime,
                "base64": base64.b64encode(b).decode("ascii"),
                "bytes": len(b), "note": note,
            })
        log("动图没压下来，退回静图")

    b, mime, note = shrink_static(Image, data)
    if b:
        if frames > 1:
            note += "（动图降级为静图）"
        out({
            "ok": True, "mime": mime,
            "base64": base64.b64encode(b).decode("ascii"),
            "bytes": len(b), "note": note,
        })
    fail(note)


if __name__ == "__main__":
    main()
