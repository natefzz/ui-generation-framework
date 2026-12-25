"""Trusted post-run snapshot; never extract an Agent-controlled archive on the host."""
import json
import os
import stat
import sys
from pathlib import Path


def snapshot(root):
    root = Path(root)
    files = {}
    total = 0
    for directory, dirs, names in os.walk(root, followlinks=False):
        relative = Path(directory).relative_to(root)
        if relative == Path('.'):
            dirs[:] = [name for name in dirs if name not in ('node_modules', 'dist', '.agent_tmp')]
            names = [name for name in names if name != 'package-lock.json']
        for name in dirs + names:
            path = Path(directory) / name
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise ValueError(f'Symbolic link not allowed: {path.relative_to(root)}')
            if stat.S_ISDIR(info.st_mode):
                continue
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f'File type not allowed: {path.relative_to(root)}')
            total += info.st_size
            if total > 2_100_000 or len(files) >= 110:
                raise ValueError('Workspace exceeds the submission size or file-count limit')
            files[path.relative_to(root).as_posix()] = path.read_text(encoding='utf-8')
    return files


if __name__ == '__main__':
    try:
        if '--artifacts' in sys.argv:
            files = {}
            for name in ('agent-summary.json', 'agent-events.jsonl'):
                path = Path('/artifacts') / name
                if not path.exists():
                    continue
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode) or info.st_size > 16_000_000:
                    raise ValueError(f'Invalid or oversized Agent artifact: {name}')
                files[name] = path.read_text()
            # Keep SDK state for audit, with a bounded, text-only export.
            # It is never used to resume a conversation or as submitted code.
            state_root = Path('/artifacts/agent-state')
            total = sum(len(text.encode()) for text in files.values())
            skipped = []
            if state_root.is_dir() and not state_root.is_symlink():
                for directory, dirs, names in os.walk(state_root, followlinks=False):
                    dirs[:] = [name for name in dirs if not (Path(directory) / name).is_symlink()]
                    for name in names:
                        path = Path(directory) / name
                        info = path.lstat()
                        relative = path.relative_to('/artifacts').as_posix()
                        if not stat.S_ISREG(info.st_mode) or total + info.st_size > 32_000_000:
                            skipped.append(relative); continue
                        try: files[relative] = path.read_text()
                        except UnicodeError: skipped.append(relative); continue
                        total += info.st_size
            files['agent-state-index.json'] = json.dumps({'skipped': skipped})
            print(json.dumps({'files': files}, ensure_ascii=False))
        else:
            print(json.dumps({'files': snapshot('/opt/bench/workspace')}, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({'error': str(error)}, ensure_ascii=False))
