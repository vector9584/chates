#!/usr/bin/env python3
"""avatar_shrink 回归：裁切框生效、动图保帧、比例不失真。"""
import subprocess, sys, os, tempfile
sys.path.insert(0, '/vol3/@apphome/chates/data/workspace/chates-gitea/app/server')
from PIL import Image, ImageDraw

SCRIPT = '/vol3/@apphome/chates/data/workspace/chates-gitea/app/server/avatar_shrink.py'
TMP = tempfile.mkdtemp()

def run(args):
    r = subprocess.run([sys.executable, SCRIPT] + args, capture_output=True, text=True)
    assert r.returncode == 0, f"rc={r.returncode} {r.stderr}"
    return r.stdout

def avg(im):
    px = im.convert('RGB').resize((1, 1))
    return px.getpixel((0, 0))

fails = []

# 造 800x400 双帧动图：左红右蓝
frames = []
for shift in (0, 40):
    f = Image.new('RGB', (800, 400), (20, 20, 26))
    d = ImageDraw.Draw(f)
    d.rectangle([0, 0, 400, 400], fill=(220, 40, 40))
    d.rectangle([400, 0, 800, 400], fill=(40, 40, 220))
    d.ellipse([300 + shift, 150, 500 + shift, 350], fill=(255, 220, 0))
    frames.append(f)
src = os.path.join(TMP, 'g.gif')
frames[0].save(src, save_all=True, append_images=frames[1:], duration=150, loop=0)
assert Image.open(src).n_frames == 2

# 1) 裁左半（红）
left = os.path.join(TMP, 'left.gif')
run([src, left, '80', '0', '0', '400', '--write-cropped'])
im = Image.open(left)
r, g, b = avg(im)
ok = im.size == (400, 400) and im.n_frames == 2 and r > 180
print(f"{'PASS' if ok else 'FAIL'} 裁左半: {im.size} {im.n_frames}帧 rgb={avg(im)}")
if not ok: fails.append('left')

# 2) 裁右半（蓝）
right = os.path.join(TMP, 'right.gif')
run([src, right, '80', '400', '0', '400', '--write-cropped'])
im = Image.open(right)
r, g, b = avg(im)
ok = im.size == (400, 400) and im.n_frames == 2 and b > 180
print(f"{'PASS' if ok else 'FAIL'} 裁右半: {im.size} {im.n_frames}帧 rgb={avg(im)}")
if not ok: fails.append('right')

# 3) 正圆不变形（决定性：旧 resize 会压成 0.5）
circ = Image.new('RGB', (800, 400), (20, 20, 26))
ImageDraw.Draw(circ).ellipse([250, 50, 550, 350], fill=(80, 180, 255))
csrc = os.path.join(TMP, 'circ.png')
circ.save(csrc)
cout = os.path.join(TMP, 'circ.webp')
run([csrc, cout, '80'])
px = Image.open(cout).convert('RGB').load()
w = h = 80
xs, ys = [], []
for y in range(h):
    for x in range(w):
        r, g, b = px[x, y]
        if b > 120 and b > r + 40:
            xs.append(x); ys.append(y)
bw, bh = max(xs) - min(xs) + 1, max(ys) - min(ys) + 1
ratio = bw / bh
ok = abs(ratio - 1.0) < 0.08
print(f"{'PASS' if ok else 'FAIL'} 正圆不变形: {bw}x{bh} ratio={ratio:.3f} (旧算法 0.500)")
if not ok: fails.append('circle')

# 4) 越界裁切框被夹回图内（不崩、输出仍是正方形）
over = os.path.join(TMP, 'over.gif')
run([src, over, '80', '9999', '9999', '400', '--write-cropped'])
im = Image.open(over)
ok = im.size == (400, 400)
print(f"{'PASS' if ok else 'FAIL'} 越界夹回: {im.size}")

print()
print(f"{4 - len(fails)}/4 通过" if not fails else f"失败: {fails}")
sys.exit(1 if fails else 0)
