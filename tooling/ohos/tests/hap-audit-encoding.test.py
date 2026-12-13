#!/usr/bin/env python3
"""JSON encoding at the real HAP audit entry point; the fixture must fail its audits."""
import codecs
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

HERE = Path(__file__).resolve()
ROOT = HERE.parents[3]
AUDITOR = ROOT / 'tooling/ohos/audit-hap.py'
LAYERED = 'resources/base/media/layered_image.json'


def audit_child():
    output = Path(sys.argv[2]).read_bytes()
    status = int(sys.argv[3])
    sys.argv = [str(AUDITOR), *sys.argv[4:]]
    spec = importlib.util.spec_from_file_location('hap_audit_encoding', AUDITOR)
    audit = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(audit)
    real_run = subprocess.run

    def run(argv, *args, **kwargs):
        if Path(argv[0]).name == 'restool' and argv[1:2] == ['dump']:
            # Keep the production kwargs: text=True must still decode in the caller.
            writer = (
                'import sys; sys.stdout.buffer.write(' + repr(output) + '); '
                'sys.exit(' + str(status) + ')'
            )
            return real_run([sys.executable, '-c', writer], *args, **kwargs)
        return real_run(argv, *args, **kwargs)

    with patch.object(audit.subprocess, 'run', side_effect=run):
        audit.main()


class HapAuditEncodingTest(unittest.TestCase):
    def setUp(self):
        self.env = os.environ.copy()
        self.env.update(LC_ALL='C', LANG='C', PYTHONCOERCECLOCALE='0', PYTHONUTF8='0')
        for key in ('PYTHONPATH', 'PYTHONHOME', 'PYTHONIOENCODING'):
            self.env.pop(key, None)
        # -I would ignore PYTHONCOERCECLOCALE.
        self.python = [sys.executable, '-X', 'utf8=0', '-B']
        probe = subprocess.run(
            self.python + ['-c', (
                'import json, os, sys\n'
                'with open(os.devnull) as stream:\n'
                '    print(json.dumps([sys.flags.utf8_mode, stream.encoding]))\n'
            )],
            env=self.env, capture_output=True, timeout=10,
        )
        self.assertEqual(probe.returncode, 0, probe.stderr)
        mode, encoding = json.loads(probe.stdout)
        if mode or codecs.lookup(encoding).name != 'ascii':
            self.skipTest(f'C locale did not provide an ASCII text default: {encoding!r}')
        self.temp = tempfile.TemporaryDirectory(prefix='hap-audit-encoding-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        if not str(self.root).isascii() or not str(ROOT).isascii():
            self.skipTest('ASCII paths are required to isolate JSON and text encoding')

    def invoke(self, name, label='fixture', version='1.0.0', restool_status=0):
        root = self.root / name
        (root / 'aot/flutter_assets').mkdir(parents=True)
        for directory in ('native', 'sdk', 'node-headers'):
            (root / directory).mkdir()
        module = {
            'app': {
                'bundleName': 'example.fixture',
                'versionCode': 1,
                'versionName': version,
                'debug': True,
                'compileSdkType': 'HarmonyOS',
                'compileSdkVersion': 'fixture',
                'minAPIVersion': 1,
                'targetAPIVersion': 1,
                'iconId': 2,
            },
            'module': {
                'deviceTypes': ['phone'],
                'abilities': [{'launchType': 'singleton', 'iconId': 2}],
                'extractNativeLibs': True,
                'libIsolation': False,
            },
        }
        resources = {'resource': [
            {'id': 1, 'name': 'app_name', 'entryValues': [{'value': label}]},
            {'id': 2, 'name': 'layered_image',
             'entryValues': [{'value': 'entry/' + LAYERED}]},
        ]}
        dump = root / 'restool.json'
        dump.write_bytes(json.dumps(resources, ensure_ascii=False).encode('utf-8'))
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, 'w', compression=zipfile.ZIP_STORED):
            pass
        inner = payload.getvalue()
        runtime = root / 'runtime.zip'
        with zipfile.ZipFile(runtime, 'w', compression=zipfile.ZIP_STORED) as archive:
            archive.writestr('dsh-runtime/runtime.zip', inner)
        hap = root / 'invalid.hap'
        with zipfile.ZipFile(hap, 'w', compression=zipfile.ZIP_STORED) as archive:
            archive.writestr('module.json', json.dumps(module, ensure_ascii=False).encode('utf-8'))
            archive.writestr(LAYERED, json.dumps({
                'layered-image': {'foreground': '$media:3', 'background': '$media:4'},
            }))
            archive.writestr('resources/rawfile/dsh-runtime/runtime.zip', inner)
        report = root / 'report.json'
        command = self.python + [
            str(HERE), '--audit-child', str(dump), str(restool_status),
            '--hap', str(hap), '--sdk', str(root / 'sdk'),
            '--aot', str(root / 'aot'), '--native', str(root / 'native'),
            '--runtime', str(runtime), '--node-headers', str(root / 'node-headers'),
            '--report', str(report),
        ]
        env = dict(self.env, TMPDIR=str(root), TEMP=str(root), TMP=str(root))
        result = subprocess.run(command, cwd=root, env=env, capture_output=True, timeout=30)
        return result, report

    def test_utf8_dump_and_report_survive_an_ascii_default(self):
        for name, label, version in (
            ('dump-json', 'fixture ก €', '1.0.0'),
            ('report-json', 'fixture', 'fixture ก €'),
        ):
            with self.subTest(name=name):
                result, path = self.invoke(name, label=label, version=version)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertTrue(path.is_file(), result.stderr)
                report = json.loads(path.read_text(encoding='utf-8'))
                self.assertEqual(report['moduleJson']['versionName'], version)
                self.assertEqual(report['icons'], {'app': LAYERED, 'ability': LAYERED})
                self.assertIn(
                    'native set: The set needs libdsh_host.so and libnode.so',
                    report['problems'],
                )
                self.assertTrue(any(
                    problem.startswith('libdsh_host.so from the HAP fails the N-API gate:')
                    for problem in report['problems']
                ), report['problems'])
                # Missing real headers fail the real gate; no isolation report is forged.
                self.assertIsInstance(report['hostGate'], str)
                self.assertIn('js_native_api.h', report['hostGate'])
                self.assertIn(b'audit-hap: FAILED; details in ', result.stdout)

    def test_restool_failure_still_stops_before_a_report(self):
        result, report = self.invoke('restool-failed', restool_status=7)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertFalse(report.exists())
        self.assertIn(b'CalledProcessError', result.stderr)
        self.assertIn(b'non-zero exit status 7', result.stderr)
        self.assertNotIn(b'audit-hap: FAILED; details in ', result.stdout)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--audit-child']:
        audit_child()
    else:
        unittest.main()
