"""Snapshot explicitly selected dependency trees as an unprivileged caller."""
import hashlib
import os
import re
import stat
from pathlib import Path


def validate(assets):
    if not isinstance(assets, dict) or len(assets) > 8:
        raise ValueError('expected up to eight assets')
    for alias, relative in assets.items():
        if not re.fullmatch('[a-z][a-z0-9_-]{0,31}', alias):
            raise ValueError('invalid asset alias')
        if not isinstance(relative, str) or not re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_./-]*', relative):
            raise ValueError('invalid asset path')
        if any(part in ('', '.', '..') for part in relative.split('/')):
            raise ValueError('unsafe asset path')


def stage(root, assets, dest):
    validate(assets)
    budget = 2 * 1024**3
    count = 0
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    hashes = {}

    def copy_tree(fd, target, depth):
        nonlocal budget, count
        if depth > 32:
            raise ValueError('asset depth')
        target.mkdir(mode=0o700)
        for name in sorted(os.listdir(fd)):
            count += 1
            if count > 20000 or name.startswith('.') or not name.isprintable():
                raise ValueError('unsafe asset tree')
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            out = target / name
            if stat.S_ISDIR(info.st_mode):
                child = os.open(name, flags, dir_fd=fd)
                try:
                    copy_tree(child, out, depth+1)
                finally:
                    os.close(child)
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError('asset must be a single regular file')
            src = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            digest = hashlib.sha256()
            with os.fdopen(src, 'rb') as f, out.open('xb') as g:
                if not os.path.samestat(info, os.fstat(src)):
                    raise ValueError('asset changed')
                while chunk := f.read(1024**2):
                    budget -= len(chunk)
                    if budget < 0:
                        raise ValueError('asset size limit')
                    digest.update(chunk)
                    g.write(chunk)
            mode = 0o555 if info.st_mode & 0o111 else 0o444
            out.chmod(mode)
            hashes[str(out.relative_to(dest))] = (digest.hexdigest(), mode)
        target.chmod(0o755)

    for alias, relative in assets.items():
        fd = os.open(root, flags)
        try:
            for part in relative.split('/'):
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            copy_tree(fd, dest / alias, 0)
        finally:
            os.close(fd)
    return hashes
