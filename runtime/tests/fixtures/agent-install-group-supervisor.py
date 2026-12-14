"""Reap only this Linux fixture's orphaned processes, including on failure."""
import ctypes
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    raise OSError(ctypes.get_errno(), 'cannot enable child subreaper')

node, script, pid_file = sys.argv[1:]
owned = []
reaped = 0


def reap():
    global reaped
    for pid in owned:
        try:
            result, _ = os.waitpid(pid, os.WNOHANG)
            if result:
                reaped += 1
        except ChildProcessError:
            pass


probe = subprocess.Popen([node, script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
try:
    deadline = time.monotonic() + 12
    while probe.poll() is None:
        if Path(pid_file).exists():
            try:
                owned = json.loads(Path(pid_file).read_text())
            except json.JSONDecodeError:
                pass
        reap()
        if time.monotonic() >= deadline:
            raise TimeoutError('controlled process fixture timed out')
        time.sleep(0.01)
    stdout, stderr = probe.communicate()
    if probe.returncode:
        raise RuntimeError(f'controlled probe failed ({probe.returncode}): {stderr}')
    result = json.loads(stdout)
finally:
    if probe.poll() is None:
        probe.kill()
    probe.wait()
    if Path(pid_file).exists():
        owned = json.loads(Path(pid_file).read_text())
    for pid in owned:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    # All children belong to this dedicated supervisor and have been killed.
    while True:
        try:
            os.waitpid(-1, 0)
            reaped += 1
        except ChildProcessError:
            break

result['cleanupReaped'] = reaped
result['cleanupRemainingChildren'] = False
print(json.dumps(result))
