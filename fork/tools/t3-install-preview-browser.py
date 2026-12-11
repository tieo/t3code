#!/usr/bin/env python3
"""Install T3's matching NixOS preview browser without replacing browser state."""
import errno
import filecmp
import os
from pathlib import Path
import shutil
import sys
import tempfile

source, state, version = sys.argv[1:]
source = Path(source)
parent = Path(state) / "tools" / "chrome-headless-shell" / "linux64"
destination = parent / version
name = "chrome-headless-shell"

os.umask(0o077)
parent.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix=".install-", dir=parent) as scratch:
    scratch = Path(scratch)
    if not destination.exists():
        staged = scratch / "release"
        shutil.copytree(source, staged)
        # The copy keeps the store's read-only modes, and a directory moves to
        # another parent only when its owner may write it (it updates "..").
        staged.chmod(0o700)
        try:
            staged.rename(destination)
        except OSError as error:
            if error.errno not in (errno.EEXIST, errno.ENOTEMPTY) or not destination.is_dir():
                raise
    installed = destination / name
    if not installed.is_file() or not filecmp.cmp(source / name, installed, shallow=False):
        staged = scratch / name
        shutil.copy2(source / name, staged)
        staged.replace(installed)
