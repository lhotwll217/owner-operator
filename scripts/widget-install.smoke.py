"""macOS GUI-session smoke check. Build apps/widget with swift build -c release first."""
import fcntl
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess as sp
import sys
import tempfile
import time
from uuid import uuid4

repo = Path(__file__).resolve().parents[1]
source = Path(sys.argv[1]) if len(sys.argv) > 1 else repo / 'apps/widget/dev/install.sh'
binary = repo / 'apps/widget/.build/release/oo-widget'
assert binary.is_file(), f'Build the release widget first: {binary}'

user_tmp = Path(sp.check_output(['getconf', 'DARWIN_USER_TEMP_DIR'], text=True).strip())
lockfile = user_tmp / 'oo-widget-install-smoke.lock'
# launchd retains enable/disable overrides after bootout. Concurrent runs share one test label.
with lockfile.open('a') as lock, tempfile.TemporaryDirectory(prefix='oo-widget-install-') as name:
    fcntl.flock(lock, fcntl.LOCK_EX)
    root = Path(name).resolve()
    tag = uuid4().hex[:6]
    exe = 'oo-w-' + tag
    label = 'dev.owner-operator.install-smoke'
    domain = f'gui/{os.getuid()}'
    job = domain + '/' + label + '.widget'
    home = root / 'home'
    tools = root / 'bin'
    widget = root / 'apps/widget'
    release = widget / '.build/release' / exe
    debug = root / 'other/apps/widget/.build/debug' / exe
    decoy = root / (exe + '-extra')
    installer = widget / 'dev/install.sh'
    for folder in (home, tools, release.parent, debug.parent, installer.parent):
        folder.mkdir(parents=True, exist_ok=True)
    installer.write_text(source.read_text().replace('com.owner-operator.', label + '.')
                         .replace('oo-widget', exe))
    for path in (debug, decoy):
        shutil.copy2(binary, path)
    for path, body in ((tools / 'swift', 'exit 0'), (root / 'oo', 'exec /bin/sleep 600')):
        path.write_text('#!/bin/sh\n' + body + '\n')
        path.chmod(0o755)
    env = dict(os.environ, HOME=str(home), OO_HOME=str(home / 'oo'),
               PATH=f"{tools}:{os.environ['PATH']}")
    children = []

    def ctl(*args):
        return sp.run(['launchctl', *args], capture_output=True, text=True, timeout=10)

    def spawn(path):
        process = sp.Popen([path], env=env, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
        children.append(process)
        return process

    def install():
        return sp.run(['bash', installer], env=env, capture_output=True, text=True, timeout=30)

    def installed_pid():
        state = ctl('print', job)
        assert state.returncode == 0, state.stderr
        assert re.search(r'^\s*state = running$', state.stdout, re.M), state.stdout
        assert re.search(r'^\s*program = ' + re.escape(str(release)) + '$', state.stdout, re.M)
        pid = re.search(r'^\s*pid = (\d+)$', state.stdout, re.M).group(1)
        peers = sp.run(['pgrep', '-u', str(os.getuid()), '-x', exe],
                       capture_output=True, text=True, check=True).stdout.split()
        assert peers == [pid], f'Expected only launchd PID {pid}, found {peers}'
        return pid

    try:
        ctl('bootout', domain + '/' + label + '.daemon')
        release.write_text('#!/bin/sh\nexec /bin/sleep 120\n')
        release.chmod(0o755)
        result = install()
        assert result.returncode != 0, 'Installer accepted a job running the wrong executable'
        assert ctl('print', domain + '/' + label + '.daemon').returncode != 0, 'Started daemon on widget failure'
        assert not (home / 'Library/LaunchAgents' / (label + '.daemon.plist')).exists(), 'Replaced daemon configuration'
        shutil.copy2(binary, release)
        print('PASS wrong running executable fails installation before daemon configuration or restart', flush=True)

        stale_debug = spawn(debug)
        stale_release = spawn(release)
        unrelated = spawn(decoy)
        time.sleep(0.3)
        assert all(child.poll() is None for child in children), 'Fixture widget exited early'
        ctl('disable', job).check_returncode()
        result = install()
        assert result.returncode == 0, result.stdout + result.stderr
        first_pid = installed_pid()
        assert stale_debug.wait(timeout=5) is not None
        assert stale_release.wait(timeout=5) is not None
        assert unrelated.poll() is None, 'Installer stopped a similarly named process'
        print('PASS disabled job starts; debug and release copies stop; sole PID owns installed path', flush=True)

        result = install()
        assert result.returncode == 0, result.stdout + result.stderr
        assert installed_pid() != first_pid, 'Reinstall did not replace the old widget'
        assert unrelated.poll() is None
        print('PASS reinstall replaces the supervised widget and preserves similarly named process', flush=True)

        agents = home / 'Library/LaunchAgents'
        widget_config = plistlib.loads((agents / (label + '.widget.plist')).read_bytes())
        daemon_config = plistlib.loads((agents / (label + '.daemon.plist')).read_bytes())
        assert widget_config['RunAtLoad'] is True
        assert daemon_config['RunAtLoad'] is True and daemon_config['KeepAlive'] is True

        before = installed_pid()
        ctl('kill', 'SIGKILL', job).check_returncode()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            state = ctl('print', job).stdout
            match = re.search(r'^\s*pid = (\d+)$', state, re.M)
            if match and match[1] != before and 'state = running' in state:
                break
            time.sleep(0.2)
        else:
            raise AssertionError('Widget did not restart after SIGKILL')
        time.sleep(1)
        pid = installed_pid()
        print('PASS widget restarts after SIGKILL', flush=True)

        sp.run(['swift', '-e', f'import AppKit; precondition(NSRunningApplication(processIdentifier: {pid})?.terminate() == true)'],
               check=True, timeout=30)
        time.sleep(12)  # Wait past launchd's default 10-second restart throttle.
        state = ctl('print', job)
        state.check_returncode()
        assert 'last exit code = 0' in state.stdout, state.stdout
        assert not re.search(r'^\s*pid = ', state.stdout, re.M), 'Widget reopened after exit code 0'
        print('PASS widget stays stopped after exit code 0', flush=True)

        ctl('bootout', job).check_returncode()
        release.unlink()
        result = install()
        assert result.returncode != 0, 'Installer reported success without an executable'
        print('PASS missing widget executable fails installation', flush=True)

    finally:
        for suffix in ('widget', 'daemon'):
            ctl('bootout', domain + '/' + label + '.' + suffix)
        ctl('enable', job)
        for child in children:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except sp.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
