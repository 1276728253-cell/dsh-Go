#!/usr/bin/env python3
"""Exercise actual start entry sections with controlled Android callbacks and a queued worker boundary.

The worker's device/file preparation body is not executed. This measures submissions,
not Android delivery timing, process launches or device startup duration.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

here = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--source', type=Path, default=here.parents[2])
parser.add_argument('--output', type=Path, required=True)
parser.add_argument('--kotlinc', default=os.environ.get('KOTLINC', 'kotlinc'))
parser.add_argument('--stdlib', type=Path)
cases = ['duplicate-start', 'single-start', 'cold-recreate', 'same-controller-recreate',
         'internal-retry', 'no-recovery-hint', 'not-installed']
parser.add_argument('--case', action='append', choices=cases)
args = parser.parse_args()
out = args.output.resolve()
out.mkdir(parents=True, exist_ok=False)
runtime = args.source.resolve() / 'app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/runtime'
fixture = here / 'service-start-probe'
texts = {name: (runtime / name).read_text() for name in ['RuntimeController.kt', 'DshService.kt', 'SafeMode.kt']}
sections = {}


def extract(name, file, begin, end):
    source = texts[file]
    if source.count(begin) != 1:
        raise ValueError(f'{name}: expected one production boundary')
    first = source.index(begin)
    last = source.index(end, first)
    value = source[first:last].rstrip()
    sections[name] = {'file': file, 'beginLine': source[:first].count('\n') + 1,
                      'endLine': source[:first + len(value)].count('\n') + 1,
                      'sha256': hashlib.sha256(value.encode()).hexdigest()}
    return value


bindings = {
    '@@PHASE@@': extract('Phase', 'RuntimeController.kt', '    enum class Phase(', '\n\n    fun interface EventSink'),
    '@@START@@': extract('start', 'RuntimeController.kt', '    @Synchronized fun start(', '\n    @Synchronized internal fun prepareServiceStart'),
    '@@PREPARE@@': extract('prepareServiceStart', 'RuntimeController.kt', '    @Synchronized internal fun prepareServiceStart(', '\n\n    internal fun canRecreateService'),
    '@@RECREATE@@': extract('canRecreateService', 'RuntimeController.kt', '    internal fun canRecreateService(', '\n\n    @Synchronized internal fun clearServiceRecovery'),
    '@@PROCESS_PREFIX@@': extract('startProcess-before-worker', 'RuntimeController.kt', '    @Synchronized internal fun startProcess(', '        worker.execute {'),
    '@@SAFE_STATE@@': extract('SafeState', 'SafeMode.kt', 'enum class SafeState(', '\n\n/** The safe-mode state machine'),
    '@@SAFE_START@@': extract('onStartRequest', 'SafeMode.kt', '    fun onStartRequest(', '\n\n    data class Outcome'),
    '@@SERVICE_START@@': extract('Service-header', 'DshService.kt', '    override fun onStartCommand(', '            ACTION_INSTALL ->') + '\n' +
        extract('Service-start-and-return', 'DshService.kt', '            ACTION_START, null ->', '\n\n    override fun onDestroy'),
}
template = (fixture / 'Contracts.kt.in').read_text()
for marker, value in bindings.items():
    if template.count(marker) != 1:
        raise ValueError(f'expected one binding: {marker}')
    template = template.replace(marker, value)
generated = out / 'Contracts.kt'
generated.write_text(template)
(out / 'method-source.json').write_text(json.dumps(sections, indent=2) + '\n')
sources = [generated, runtime / 'RuntimeServiceRecovery.kt', fixture / 'ServiceStartProbe.kt']
inputs = [runtime / name for name in texts] + [runtime / 'RuntimeServiceRecovery.kt',
          fixture / 'Contracts.kt.in', fixture / 'ServiceStartProbe.kt', Path(__file__).resolve()]
(out / 'inputs.json').write_text(json.dumps([
    {'path': str(p), 'bytes': p.stat().st_size, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()}
    for p in inputs], indent=2) + '\n')
compiler = shutil.which(args.kotlinc)
if compiler is None:
    raise SystemExit(f'Kotlin compiler unavailable: {args.kotlinc}')
stdlib = args.stdlib or Path(compiler).resolve().parents[1] / 'lib/kotlin-stdlib.jar'
if not stdlib.is_file():
    raise SystemExit(f'Kotlin runtime unavailable; pass --stdlib: {stdlib}')
jar = out / 'service-start.jar'
command = [compiler, '-jvm-target', '17', '-no-stdlib', '-no-reflect', '-classpath', str(stdlib),
           *map(str, sources), '-d', str(jar)]
result = subprocess.run(command, text=True, capture_output=True, timeout=60)
(out / 'compile.stdout.log').write_text(result.stdout)
(out / 'compile.stderr.log').write_text(result.stderr)
(out / 'compile-command.json').write_text(json.dumps({'argv': command, 'exit': result.returncode}, indent=2) + '\n')
if result.returncode:
    print(result.stderr)
    raise SystemExit(2)
records = []
for case in args.case or cases:
    command = ['java', '-cp', str(jar) + os.pathsep + str(stdlib),
               'io.github.ccch1mneyyy.dsh_app.runtime.ServiceStartProbeKt', case]
    result = subprocess.run(command, text=True, capture_output=True, timeout=10)
    (out / f'{case}.stdout.log').write_text(result.stdout)
    (out / f'{case}.stderr.log').write_text(result.stderr)
    records.append({'case': case, 'argv': command, 'exit': result.returncode})
    print(result.stdout, end='')
(out / 'commands.json').write_text(json.dumps(records, indent=2) + '\n')
summary = {'scope': 'actual start sections and Recovery, queued Android callbacks, worker submission boundary',
           'passed': sum(r['exit'] == 0 for r in records), 'failed': sum(r['exit'] != 0 for r in records)}
(out / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
print(json.dumps(summary))
raise SystemExit(0 if summary['failed'] == 0 else 1)
