#!/usr/bin/env python3
"""头像缩略图生成器 —— 把大 GIF/PNG 压成小尺寸 WebP，供聊天区 40px 头像使用。

用法: python3 avatar_shrink.py <源文件> <输出文件> [边长] [x y size]
政策:
  - GIF 保留动效（裁方后缩到 80x80 动图 WebP），因为头像会动是设计的一部分
  - 静态图裁方后缩到 80x80 WebP
  - 一律先按给定正方形区域裁切再缩放，绝不直接 resize 成方（那会把人脸压扁）
  - 不给 x/y/size 时取居中最大正方形（兼容旧调用）
  - 失败不抛异常到调用方，只 stderr 报错 + 退出码 1，让上传流程继续
"""
import sys, os
from PIL import Image, ImageSequence


def _crop_box(im, x=None, y=None, size=None):
    """算裁切框。给了 size 就用它（超界时夹回图内），否则居中取最大正方形。"""
    w, h = im.size
    if size:
        s = max(1, min(int(size), w, h))
        left = int(x or 0)
        top = int(y or 0)
        # 夹回图内，避免请求越界导致 Pillow 抛错
        left = max(0, min(left, w - s))
        top = max(0, min(top, h - s))
    else:
        s = min(w, h)
        left = (w - s) // 2
        top = (h - s) // 2
    return (left, top, left + s, top + s)


def _square(im, side, x=None, y=None, size=None):
    """按裁切框裁出正方形，再缩到 side x side。
    绝不能直接 resize((side,side)) —— 那会把长方形压扁/拉长，头像人物变形。"""
    return im.crop(_crop_box(im, x, y, size)).resize((side, side), Image.LANCZOS)


def _write_cropped_gif(im, dst, x, y, size):
    """把动图按裁切框裁方后另存为 GIF（保留动画与节奏）。
    只用于「用户指定了裁剪区域」的动图：原图也要跟着变方，
    否则前端 data-full 点开还是长条。"""
    frames, durations = [], []
    for i, fr in enumerate(ImageSequence.Iterator(im)):
        if i >= 60:
            break
        box = _crop_box(fr, x, y, size)
        # GIF 用 P 模式最省；先转 RGBA 裁切保证颜色正确，再 quantize
        f = fr.convert('RGBA').crop(box).convert('P', palette=Image.ADAPTIVE, colors=255)
        frames.append(f)
        durations.append(fr.info.get('duration', 100) or 100)
    if not frames:
        raise ValueError('no frames')
    frames[0].save(dst, 'GIF', save_all=True, append_images=frames[1:],
                   duration=durations, loop=0, disposal=2, optimize=True)
    return len(frames)


def main():
    args = [a for a in sys.argv[1:]]
    write_cropped = '--write-cropped' in args
    if write_cropped:
        args.remove('--write-cropped')
    if len(args) < 2:
        print('usage: avatar_shrink.py <src> <dst> [side] [x y size] [--write-cropped]', file=sys.stderr)
        return 2
    src, dst = args[0], args[1]
    side = int(args[2]) if len(args) > 2 else 80
    x = y = size = None
    if len(args) >= 6:
        try:
            x, y, size = int(args[3]), int(args[4]), int(args[5])
        except ValueError:
            print('crop args must be integers', file=sys.stderr)
            return 2
    if not os.path.exists(src):
        print(f'src not found: {src}', file=sys.stderr)
        return 1

    # --write-cropped：这条模式只裁原图，不生成缩略图
    if write_cropped:
        try:
            im = Image.open(src)
            n = _write_cropped_gif(im, dst, x, y, size)
            print(f'cropped {src} -> {dst} ({n} frames) {os.path.getsize(dst)}B')
            return 0
        except Exception as e:
            print(f'crop failed: {e}', file=sys.stderr)
            return 1

    try:
        im = Image.open(src)
    except Exception as e:
        print(f'open failed: {e}', file=sys.stderr)
        return 1

    n = getattr(im, 'n_frames', 1)
    try:
        if n > 1:
            # 动图：逐帧裁剪缩放，保留节奏
            frames, durations = [], []
            for i, fr in enumerate(ImageSequence.Iterator(im)):
                if i >= 60:
                    break
                # 每帧尺寸一致，同一裁切参数直接套用
                frames.append(_square(fr.convert('RGBA'), side, x, y, size))
                durations.append(fr.info.get('duration', 100) or 100)
            if not frames:
                raise ValueError('no frames')
            frames[0].save(dst, 'WEBP', save_all=True, append_images=frames[1:],
                           duration=durations, loop=0, quality=72, method=4)
        else:
            im.seek(0)
            _square(im.convert('RGBA'), side, x, y, size).save(dst, 'WEBP', quality=82, method=6)
    except Exception as e:
        print(f'shrink failed: {e}', file=sys.stderr)
        return 1

    print(f'{src} -> {dst} {os.path.getsize(src)}B => {os.path.getsize(dst)}B')
    return 0


if __name__ == '__main__':
    sys.exit(main())
