"""Content-addressed panel stickers and small, static previews."""
import argparse
import hashlib
import os
import re
import tempfile
import time
from pathlib import Path

from PIL import Image

NAME = re.compile(r'[a-f0-9]{64}\.(?:gif|webp|jpe?g|png)')
EXT = {'GIF': '.gif', 'WEBP': '.webp', 'PNG': '.png', 'JPEG': '.jpg'}


def atomic(path, content):
    fd, filename = tempfile.mkstemp(dir=path.parent, prefix='.sticker-')
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(filename, path)
    finally:
        Path(filename).unlink(missing_ok=True)


def register(data, folder, source, legacy=False):
    from io import BytesIO

    content = source.read_bytes()
    if len(content) > 24 * 1024**2:
        raise ValueError('贴纸超出大小限制')
    digest = hashlib.sha256(content).hexdigest()
    with Image.open(BytesIO(content)) as frame:
        ext = EXT[frame.format]
        if legacy:
            name = source.name
            if not NAME.fullmatch(name) or not name.startswith(digest):
                raise ValueError('旧文件名与内容不匹配')
        else:
            name = digest + ext
        frame = frame.convert('RGBA')
        frame.thumbnail((240, 240), Image.Resampling.LANCZOS)
        preview = BytesIO()
        frame.save(preview, format='WEBP', quality=76)
    root = data / 'sticker-store'
    root.mkdir(mode=0o700, exist_ok=True)
    folder.mkdir(mode=0o700, exist_ok=True)
    original = root / name
    poster = root / (name + '.preview.webp')
    if not original.exists():
        atomic(original, content)
    elif hashlib.sha256(original.read_bytes()).hexdigest() != digest:
        raise ValueError('共享贴纸校验失败')
    elif not legacy:
        os.utime(original, None)
    if not poster.exists() or poster.read_bytes() != preview.getvalue():
        atomic(poster, preview.getvalue())
    ref = folder / (name + '.ref')
    if not ref.exists():
        atomic(ref, b'1\n')
    return name, len(content), len(preview.getvalue())


def retire(data, days, apply):
    root = data / 'sticker-store'
    cutoff = time.time() - days * 86400
    candidates = []
    for path in sorted(root.glob('*')):
        if path.suffix not in ('.gif', '.webp') or not NAME.fullmatch(path.name) or path.is_symlink() or not path.is_file():
            continue
        stat = path.stat()
        if stat.st_mtime >= cutoff:
            continue
        try:
            with Image.open(root / (path.name + '.preview.webp')) as preview:
                if preview.format != 'WEBP' or preview.is_animated or max(preview.size) > 240:
                    continue
                preview.load()
        except OSError:
            continue
        candidates.append((path, stat.st_size))
    print(f'apply={apply} retire_candidates={len(candidates)} bytes={sum(size for _, size in candidates)}')
    if apply and candidates:
        from subprocess import run

        run([os.sys.executable, str(data / 'scripts/app_trash.py'), 'put',
             *[str(path) for path, _ in candidates], '--reason', '贴纸动图到期，保留会话静态预览', '--apply'], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('data', type=Path)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--retire-days', type=int, help='Quarantine old shared animations, keeping verified previews')
    parser.add_argument('--archive', type=Path, help='Additional archived workspaces root')
    args = parser.parse_args()
    if args.retire_days is not None:
        if args.retire_days < 1:
            parser.error('--retire-days must be positive')
        retire(args.data, args.retire_days, args.apply)
        return
    roots = [args.data / 'sessions']
    if args.archive:
        roots.append(args.archive)
    count = before = after = skipped = 0
    for folder in sorted(folder for root in roots for folder in root.rglob('stickers')):
        if not folder.is_dir() or folder.is_symlink():
            continue
        for source in sorted(folder.iterdir()):
            if not NAME.fullmatch(source.name) or source.is_symlink() or not source.is_file():
                continue
            try:
                before += source.stat().st_size
                if args.apply:
                    _, _, size = register(args.data, folder, source, legacy=True)
                    after += size
                count += 1
            except (OSError, KeyError, ValueError):
                skipped += 1
    print(f'apply={args.apply} prepared={count} skipped={skipped} original_bytes={before} preview_bytes={after}')


if __name__ == '__main__':
    main()
