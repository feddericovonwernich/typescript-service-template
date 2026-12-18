"""Throwaway Git repositories for the guards' checks, isolated from the caller's Git state.

Importing this module removes every inherited GIT_* variable (GIT_DIR, GIT_INDEX_FILE, injected
-c settings...) and the user's global and system Git configuration from this process, so no check
can touch the repository that runs it, and global ignores or hooks cannot change a result. The
checks use the kit's default Config (rules/options.py), never the adopter's guards/config.json.
"""
import atexit
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

for _key in [key for key in os.environ if key.startswith('GIT_')]:
    del os.environ[_key]
_HOME = tempfile.mkdtemp(prefix='guards-git-home-')
atexit.register(shutil.rmtree, _HOME, ignore_errors=True)
os.environ.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, XDG_CONFIG_HOME=_HOME)

from rules.options import Config  # noqa: E402
from rules.kit import Context, relative  # noqa: E402

IDENTITY = ('-c', 'user.name=guards', '-c', 'user.email=guards@example.invalid', '-c', 'commit.gpgsign=false')


class Repository:
    """A Git repository in a temporary directory; register close() with addCleanup."""

    def __init__(self, files=None):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(os.path.realpath(self._tmp.name))
        self.git('init', '-q')
        self.write(files or {})

    def close(self):
        self._tmp.cleanup()

    def git(self, *args):
        return subprocess.run(['git', *IDENTITY, *args], cwd=self.root, check=True, capture_output=True)

    def write(self, files):
        for rel, content in files.items():
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content if isinstance(content, bytes) else content.encode('utf-8'))

    def commit(self, message='base'):
        self.git('add', '-A')
        self.git('commit', '-q', '--allow-empty', '-m', message)
        return self.git('rev-parse', 'HEAD').stdout.decode().strip()

    def context(self, base=None, rules=None, root=None, **config):
        return Context(Path(root or self.root), base, Config(**config), dict(rules or {}))


def symlink(link, target, test):
    """Create a symlink, or skip the test where the platform does not allow it."""
    try:
        os.symlink(target, link)
    except (OSError, NotImplementedError) as error:
        test.skipTest(f'symlinks unavailable: {error}')


def breaches(rule, context):
    """(path relative to the root, line, message) for each breach, sorted."""
    return sorted((relative(context.root, path), line, message) for path, line, message in rule.check(context))


def lines(count):
    return ''.join(f'line {i}\n' for i in range(count))
