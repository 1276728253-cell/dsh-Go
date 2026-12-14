#!/usr/bin/env python3
"""Certificate bundle bytes, links and concatenation work stay deterministic."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest import mock

RUNTIME = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("rtbuild", RUNTIME / "lib/rtbuild.py")
rt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rt)


class ObservedBytes(bytes):
    left_bytes = []

    @classmethod
    def combine(cls, left, right):
        cls.left_bytes.append(len(left))
        return cls(bytes(left) + bytes(right))

    def __add__(self, other):
        return self.combine(self, other)

    def __radd__(self, other):
        return self.combine(other, self)


class CertificateBundle(unittest.TestCase):
    prefix = "usr/share/ca-certificates/"

    def test_sorted_bundle_does_not_recopy_previous_certificates(self):
        payloads = {"z/last.crt": b"last certificate\n",
                    "a/first.crt": b"first certificate\n",
                    "m/middle.crt": b"middle certificate\n"}
        entries = {self.prefix + name: rt.Entry("file", 0o644, data=ObservedBytes(data), origin="deb")
                   for name, data in payloads.items()}
        original = dict(entries)
        report = {}
        ObservedBytes.left_bytes.clear()
        with mock.patch.object(rt.shutil, "which", return_value="/test/openssl"), \
                mock.patch.object(rt.subprocess, "run", return_value=SimpleNamespace(stdout=b"1234abcd\n")) as hashed:
            rt.install_ca_bundle(entries, report)
        names = sorted(payloads)
        expected = b"".join(payloads[name] for name in names)
        self.assertEqual(entries["etc/ssl/certs/ca-certificates.crt"].data, expected)
        self.assertEqual([call.kwargs["input"] for call in hashed.call_args_list],
                         [payloads[name] for name in names])
        self.assertEqual(report, {"caCertificates": {"certs": 3, "hashLinks": 3, "bundleBytes": len(expected)}})
        self.assertEqual(entries["etc/ca-certificates.conf"].data.decode().splitlines()[2:], names)
        for index, name in enumerate(names):
            pem = Path(name).stem + ".pem"
            self.assertEqual(entries["etc/ssl/certs/" + pem].link, "/" + self.prefix + name)
            self.assertEqual(entries["etc/ssl/certs/1234abcd." + str(index)].link, pem)
            self.assertIs(entries[self.prefix + name], original[self.prefix + name])
            self.assertEqual(entries[self.prefix + name].data, payloads[name])
        self.assertEqual(entries["etc/ssl/cert.pem"].link, "certs/ca-certificates.crt")
        # Observe bytes operands; a growing left prefix is avoidable assembly work.
        self.assertEqual(sum(ObservedBytes.left_bytes), 0)

    def test_missing_final_newline_without_openssl(self):
        entries = {self.prefix + "b.crt": rt.Entry("file", 0o644, data=b"second\n", origin="deb"),
                   self.prefix + "a.crt": rt.Entry("file", 0o644, data=b"first", origin="deb")}
        report = {}
        with mock.patch.object(rt.shutil, "which", return_value=None), mock.patch.object(rt.subprocess, "run") as run:
            rt.install_ca_bundle(entries, report)
        run.assert_not_called()
        bundle = entries["etc/ssl/certs/ca-certificates.crt"]
        self.assertEqual((bundle.kind, bundle.mode, bundle.origin, bundle.data),
                         ("file", 0o644, "deb", b"first\nsecond\n"))
        self.assertEqual(report, {"caCertificates": {"certs": 2, "hashLinks": 0, "bundleBytes": 13}})
        self.assertEqual(entries[self.prefix + "a.crt"].data, b"first")

    def test_empty_bundle_ignores_non_certificate_entries(self):
        entries = {self.prefix + "readme.txt": rt.Entry("file", 0o644, data=b"notice"),
                   self.prefix + "alias.crt": rt.Entry("symlink", 0o777, link="missing"),
                   "elsewhere/ignored.crt": rt.Entry("file", 0o644, data=b"not included")}
        report = {}
        with mock.patch.object(rt.shutil, "which", return_value=None), mock.patch.object(rt.subprocess, "run") as run:
            rt.install_ca_bundle(entries, report)
        run.assert_not_called()
        self.assertEqual(entries["etc/ssl/certs/ca-certificates.crt"].data, b"")
        self.assertEqual(report, {"caCertificates": {"certs": 0, "hashLinks": 0, "bundleBytes": 0}})


if __name__ == "__main__":
    unittest.main()
