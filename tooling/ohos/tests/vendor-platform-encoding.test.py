#!/usr/bin/env python3
"""Exercise the real vendoring CLI with UTF-8 files and an ASCII default encoding."""
import codecs
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

PATCHER = Path(__file__).resolve().parents[1] / 'vendor_platform_switches.py'
PACKAGES = ('cupertino_ui', 'gpt_markdown', 'material_ui', 'xterm')
DART_SOURCE = """import 'package:flutter/foundation.dart';

// Keep ก and € in the package source.
String label(TargetPlatform platform) {
  switch (platform) {
    case TargetPlatform.android:
      return 'ก €';
    default:
      return 'other';
  }
}
"""
DART_PATCHED = """import 'package:flutter/foundation.dart';

// Keep ก and € in the package source.
String label(TargetPlatform platform) {
  switch (platform) {
    case TargetPlatform.ohos:
    case TargetPlatform.android:
      return 'ก €';
    default:
      return 'other';
  }
}
"""
OVERRIDES_PREFIX = '# Keep ก and € in the existing overrides.\ndependency_overrides:\n'


class VendorPlatformEncodingTest(unittest.TestCase):
    def test_main_preserves_utf8_files_with_an_ascii_default(self):
        env = os.environ.copy()
        env.update(LC_ALL='C', LANG='C', PYTHONCOERCECLOCALE='0', PYTHONUTF8='0')
        env.pop('PYTHONPATH', None)
        env.pop('PYTHONHOME', None)
        # Do not use -I: it would ignore PYTHONCOERCECLOCALE.
        python = [sys.executable, '-X', 'utf8=0', '-B']
        probe = subprocess.run(
            python + ['-c', (
                'import json, os, sys\n'
                'with open(os.devnull) as stream:\n'
                '    print(json.dumps([sys.flags.utf8_mode, stream.encoding]))\n'
            )],
            env=env, capture_output=True, timeout=10,
        )
        self.assertEqual(probe.returncode, 0, probe.stderr)
        utf8_mode, encoding = json.loads(probe.stdout)
        if utf8_mode or codecs.lookup(encoding).name != 'ascii':
            self.skipTest(f'C locale did not provide an ASCII text default: {encoding!r}')

        for unicode_config in (False, True):
            with self.subTest(unicode_config=unicode_config), tempfile.TemporaryDirectory(
                prefix='vendor-platform-encoding-'
            ) as directory:
                root = Path(directory).resolve()
                if not str(root).isascii():
                    self.skipTest('An ASCII temporary path is required to isolate text encoding')
                script = root / 'tooling/ohos/vendor_platform_switches.py'
                script.parent.mkdir(parents=True)
                shutil.copyfile(PATCHER, script)
                app = root / 'app'
                config_path = app / '.dart_tool/package_config.json'
                config_path.parent.mkdir(parents=True)
                packages = []
                for name in PACKAGES:
                    package = root / 'packages' / name
                    (package / 'lib').mkdir(parents=True)
                    (package / 'pubspec.yaml').write_text(
                        f'name: {name}\nversion: 1.0.0\n', encoding='utf-8'
                    )
                    (package / 'lib/sample.dart').write_bytes(DART_SOURCE.encode('utf-8'))
                    packages.append({
                        'name': name,
                        'rootUri': package.as_uri() + '/',
                        'packageUri': 'lib/',
                        'languageVersion': '3.0',
                    })
                config = {
                    'configVersion': 2,
                    'packages': packages,
                    'generator': 'fixture ก €' if unicode_config else 'fixture',
                }
                config_bytes = (json.dumps(config, ensure_ascii=False) + '\n').encode('utf-8')
                config_path.write_bytes(config_bytes)
                overrides = app / 'pubspec_overrides.yaml'
                overrides.write_bytes(OVERRIDES_PREFIX.encode('utf-8'))

                result = subprocess.run(
                    python + [str(script)],
                    cwd=root, env=env, capture_output=True, timeout=20,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(config_path.read_bytes(), config_bytes)
                self.assertEqual(script.read_bytes(), PATCHER.read_bytes())
                for name in PACKAGES:
                    with self.subTest(package=name):
                        self.assertEqual(
                            (app / 'ohos/.vendor' / name / 'lib/sample.dart').read_text(encoding='utf-8'),
                            DART_PATCHED,
                        )
                        self.assertEqual(
                            (root / 'packages' / name / 'lib/sample.dart').read_bytes(),
                            DART_SOURCE.encode('utf-8'),
                        )
                self.assertEqual(
                    overrides.read_text(encoding='utf-8'),
                    OVERRIDES_PREFIX + ''.join(
                        f'  {name}:\n    path: ohos/.vendor/{name}\n' for name in PACKAGES
                    ),
                )


if __name__ == '__main__':
    unittest.main()
