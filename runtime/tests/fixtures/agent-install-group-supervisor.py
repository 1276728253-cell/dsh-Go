"""Own and reap this fixture's Linux descendants, including after a RED probe."""
import ctypes
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def manager(root, with_descendant):
    ids = {'manager': os.getpid(), 'managerGroup': os.getpgrp()}
    owned = [os.getpid()]
    (root / 'owned.json').write_text(json.dumps(owned))
    if with_descendant:
        ready_read, ready_write = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(ready_read)
            with open(os.devnull, 'w') as sink:
                os.dup2(sink.fileno(), 1)
                os.dup2(sink.fileno(), 2)
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            os.write(ready_write, b'1')
            os.close(ready_write)
            while True:
                signal.pause()
        os.close(ready_write)
        owned.append(child)
        (root / 'owned.json').write_text(json.dumps(owned))
        assert os.read(ready_read, 1) == b'1'
        os.close(ready_read)
        ids.update(descendant=child, descendantGroup=os.getpgid(child))
    print(json.dumps(ids), flush=True)
    while True:
        signal.pause()


def supervise(node, script, root):
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), 'cannot enable child subreaper')
    probe = subprocess.Popen([node, script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    owned, reaped, cleanup_killed = [], [], []

    def reap():
        for pid in owned:
            try:
                found, status = os.waitpid(pid, os.WNOHANG)
                if found:
                    reaped.append({'pid': pid, 'signal': os.WTERMSIG(status) if os.WIFSIGNALED(status) else None})
            except ChildProcessError:
                pass

    try:
        deadline = time.monotonic() + 8
        while probe.poll() is None:
            try:
                owned = json.loads((root / 'owned.json').read_text())
            except (FileNotFoundError, json.JSONDecodeError):
                pass
            reap()
            if time.monotonic() >= deadline:
                raise TimeoutError('controlled install-group probe timed out')
            time.sleep(0.01)
        stdout, stderr = probe.communicate()
        if probe.returncode:
            raise RuntimeError(f'controlled probe failed ({probe.returncode}): {stderr}')
        result = json.loads(stdout)
    finally:
        if probe.poll() is None:
            probe.kill()
        probe.wait()
        if (root / 'owned.json').exists():
            owned = json.loads((root / 'owned.json').read_text())
        reap()
        for pid in owned:
            try:
                stat = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
                if stat[0] != 'Z':
                    cleanup_killed.append(pid)
                    os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, FileNotFoundError):
                pass
        # Only this dedicated subreaper's children can be collected here.
        while True:
            try:
                pid, status = os.waitpid(-1, 0)
                reaped.append({'pid': pid, 'signal': os.WTERMSIG(status) if os.WIFSIGNALED(status) else None})
            except ChildProcessError:
                break
    result.update(cleanupKilled=cleanup_killed, reaped=reaped)
    print(json.dumps(result))


if sys.argv[1] == 'manager':
    manager(Path(sys.argv[2]), sys.argv[3] == 'descendant')
else:
    supervise(sys.argv[2], sys.argv[3], Path(sys.argv[4]))
