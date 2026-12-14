#!/usr/bin/env python3
"""Disk-backed entries retain archive bytes without whole-file reads."""
import builtins
import hashlib
import importlib.util
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('rtbuild', HERE / 'lib/rtbuild.py')
rt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rt)


class ArchiveStreaming(unittest.TestCase):
    def compare(self, compress, layered):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            payload = bytes(range(256)) * 4097 + b'tail\x00\xff'
            source = root / 'source.bin'
            source.write_bytes(payload)
            empty = root / 'empty.bin'
            empty.write_bytes(b'')
            name = 'opt/dsh/' + 'long-name-' * 12 + '/payload.bin'
            entries = {
                name: rt.Entry('file', 0o755, path=source, origin='dsh'),
                'opt/dsh/empty': rt.Entry('file', 0o600, path=empty, origin='dsh'),
                'opt/dsh/memory': rt.Entry('file', 0o644, data=b'override',
                                           path=root / 'does-not-exist', origin='overlay'),
                'opt/dsh/link': rt.Entry('symlink', 0o777, link='empty', origin='dsh'),
                'opt/dsh': rt.Entry('dir', 0o755, origin='dsh'),
            }
            expected = dict(entries)
            expected[name] = rt.Entry('file', 0o755, data=payload, origin='dsh')
            expected['opt/dsh/empty'] = rt.Entry('file', 0o600, data=b'', origin='dsh')
            args = SimpleNamespace(compress=compress, threads=1, xz_preset='0',
                                   gzip_level=1, epoch=123456789)
            outputs = [root / side / ('archive.tar.' + compress) for side in ('memory', 'disk')]
            for path in outputs:
                path.parent.mkdir()
            baseline = rt.write_archive(expected, str(outputs[0]), args, layered=layered)
            reads, opened = [], []

            class ObservedFile:
                def __init__(self, file):
                    self.file = file

                def __getattr__(self, key):
                    return getattr(self.file, key)

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return self.file.__exit__(*args)

                def read(self, size=-1):
                    value = self.file.read(size)
                    reads.append((size, len(value)))
                    return value

            def observe(path, *args, **kwargs):
                file = builtins.open(path, *args, **kwargs)
                if Path(path) in (source, empty):
                    opened.append(file)
                    return ObservedFile(file)
                return file

            with mock.patch.object(rt, 'open', side_effect=observe, create=True):
                actual = rt.write_archive(entries, str(outputs[1]), args, layered=layered)
            self.assertEqual(actual, baseline)
            self.assertEqual(outputs[1].read_bytes(), outputs[0].read_bytes())
            with tarfile.open(outputs[1]) as archive:
                self.assertEqual(archive.extractfile(name).read(), payload)
                self.assertEqual(archive.extractfile('opt/dsh/memory').read(), b'override')
                self.assertEqual(archive.getmember(name).mode, 0o755)
                self.assertEqual(archive.getmember('opt/dsh/empty').size, 0)
                self.assertEqual(archive.getmember('opt/dsh/link').linkname, 'empty')
            self.assertTrue(opened and all(file.closed for file in opened))
            self.assertEqual(sum(size for _, size in reads), len(payload))
            print({'compression': compress, 'layered': layered, 'payloadBytes': len(payload),
                   'archiveSha256': hashlib.sha256(outputs[1].read_bytes()).hexdigest(),
                   'readCalls': len(reads), 'maxReturnedBytes': max(size for _, size in reads),
                   'unboundedReads': sum(requested < 0 for requested, _ in reads)})
            self.assertTrue(all(requested >= 0 for requested, _ in reads), reads)
            self.assertLess(max(size for _, size in reads), len(payload))

    def test_gzip_keeps_bytes_and_reads_disk_entries_in_chunks(self):
        self.compare('gz', False)

    @unittest.skipUnless(shutil.which('xz'), 'xz is unavailable')
    def test_xz_layer_keeps_bytes_and_reads_disk_entries_in_chunks(self):
        self.compare('xz', True)


if __name__ == '__main__':
    unittest.main()
