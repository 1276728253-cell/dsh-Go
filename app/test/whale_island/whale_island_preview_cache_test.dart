import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dsh_app/whale_island/whale_island_preview_cache.dart';
import 'package:flutter_test/flutter_test.dart';

/// Minimal valid 1x1 lossless WebP payload (RIFF....WEBP).
final _validWebpBytes = Uint8List.fromList([
  0x52, 0x49, 0x46, 0x46, 0x1A, 0x00, 0x00, 0x00, // RIFF + size
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4C, // WEBP VP8L
  0x0D, 0x00, 0x00, 0x00, 0x2F, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

/// Minimal 1x1 PNG header + payload.
final _validPngBytes = Uint8List.fromList([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
]);

// Complete PNG fixtures from Flutter's test/image_data.dart.
final _oldPng = Uint8List.fromList([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
  0x00,
  0x00,
  0x00,
  0x01,
  0x00,
  0x00,
  0x00,
  0x01,
  0x08,
  0x06,
  0x00,
  0x00,
  0x00,
  0x1f,
  0x15,
  0xc4,
  0x89,
  0x00,
  0x00,
  0x00,
  0x06,
  0x62,
  0x4b,
  0x47,
  0x44,
  0x00,
  0xff,
  0x00,
  0xff,
  0x00,
  0xff,
  0xa0,
  0xbd,
  0xa7,
  0x93,
  0x00,
  0x00,
  0x00,
  0x09,
  0x70,
  0x48,
  0x59,
  0x73,
  0x00,
  0x00,
  0x0b,
  0x13,
  0x00,
  0x00,
  0x0b,
  0x13,
  0x01,
  0x00,
  0x9a,
  0x9c,
  0x18,
  0x00,
  0x00,
  0x00,
  0x07,
  0x74,
  0x49,
  0x4d,
  0x45,
  0x07,
  0xe6,
  0x03,
  0x10,
  0x17,
  0x07,
  0x1d,
  0x2e,
  0x5e,
  0x30,
  0x9b,
  0x00,
  0x00,
  0x00,
  0x0b,
  0x49,
  0x44,
  0x41,
  0x54,
  0x08,
  0xd7,
  0x63,
  0x60,
  0x00,
  0x02,
  0x00,
  0x00,
  0x05,
  0x00,
  0x01,
  0xe2,
  0x26,
  0x05,
  0x9b,
  0x00,
  0x00,
  0x00,
  0x00,
  0x49,
  0x45,
  0x4e,
  0x44,
  0xae,
  0x42,
  0x60,
  0x82,
]);

final _newPng = Uint8List.fromList([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
  0x00,
  0x00,
  0x00,
  0x32,
  0x00,
  0x00,
  0x00,
  0x32,
  0x08,
  0x06,
  0x00,
  0x00,
  0x00,
  0x1e,
  0x3f,
  0x88,
  0xb1,
  0x00,
  0x00,
  0x00,
  0x48,
  0x49,
  0x44,
  0x41,
  0x54,
  0x78,
  0xda,
  0xed,
  0xcf,
  0x31,
  0x0d,
  0x00,
  0x30,
  0x08,
  0x00,
  0xb0,
  0x61,
  0x63,
  0x2f,
  0xfe,
  0x2d,
  0x61,
  0x05,
  0x34,
  0xf0,
  0x92,
  0xd6,
  0x41,
  0x23,
  0x7f,
  0xf5,
  0x3b,
  0x20,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x44,
  0x36,
  0x06,
  0x03,
  0x6e,
  0x69,
  0x47,
  0x12,
  0x8e,
  0xea,
  0xaa,
  0x00,
  0x00,
  0x00,
  0x00,
  0x49,
  0x45,
  0x4e,
  0x44,
  0xae,
  0x42,
  0x60,
  0x82,
]);

enum _PreviewFault { partialWrite, cleanupDenied, occupiedTemp }

class _PreviewFaultFiles extends IOOverrides {
  _PreviewFaultFiles(Directory root, File target, this.fault, this.occupiedBytes)
    : rootPath = root.uri.path,
      targetUri = target.uri;

  final String rootPath;
  final Uri targetUri;
  final _PreviewFault fault;
  final List<int> occupiedBytes;

  String? temporaryPath;
  List<int>? prefix;
  bool wrotePrefix = false;
  bool deleteAttempted = false;

  @override
  File createFile(String path) {
    final real = super.createFile(path);
    final uri = Uri.file(path);
    if (!uri.path.startsWith(rootPath) || uri == targetUri) return real;

    if (temporaryPath == null) {
      temporaryPath = path;
      if (fault == _PreviewFault.occupiedTemp) {
        // Occupy the path before the cache tries to create its temporary file.
        real.createSync(exclusive: true);
        real.writeAsBytesSync(occupiedBytes, flush: true);
      }
    }

    if (path != temporaryPath || fault == _PreviewFault.occupiedTemp) return real;
    return _PreviewFaultFile(real, this);
  }
}

class _PreviewFaultFile implements File {
  _PreviewFaultFile(this.inner, this.faults);

  final File inner;
  final _PreviewFaultFiles faults;

  @override
  String get path => inner.path;

  @override
  Future<File> create({bool recursive = false, bool exclusive = false}) async {
    await inner.create(recursive: recursive, exclusive: exclusive);
    return this;
  }

  @override
  Future<File> writeAsBytes(List<int> bytes, {FileMode mode = FileMode.write, bool flush = false}) async {
    final prefix = bytes.sublist(0, bytes.length ~/ 2);
    await inner.writeAsBytes(prefix, mode: mode, flush: flush);
    faults.prefix = prefix;
    faults.wrotePrefix = true;
    throw FileSystemException('injected partial preview write', path);
  }

  @override
  Future<File> rename(String newPath) => inner.rename(newPath);

  @override
  Future<File> delete({bool recursive = false}) async {
    faults.deleteAttempted = true;
    if (faults.fault == _PreviewFault.cleanupDenied) {
      throw FileSystemException('injected preview cleanup failure', path);
    }
    await inner.delete(recursive: recursive);
    return this;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnsupportedError('${invocation.memberName}');
}

Future<Set<String>> _previewEntries(Directory directory) async =>
    (await directory.list(recursive: true, followLinks: false).toList()).map((entry) => entry.path).toSet();

void main() {
  late Directory tempDir;
  late WhaleIslandPreviewCache cache;

  setUp(() {
    tempDir = Directory.systemTemp.createTempSync('whale-island-cache-test');
    cache = WhaleIslandPreviewCache(directoryProvider: () async => tempDir);
  });

  tearDown(() {
    if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
  });

  test('keys cache cleanly by dnaHash, serialNo, and starLit and supports WebP/PNG data URLs', () async {
    const keyUnlit = WhaleIslandPreviewKey(dnaHash: 'hashA', serialNo: null, starLit: false);
    const keyLit = WhaleIslandPreviewKey(dnaHash: 'hashA', serialNo: 42, starLit: true);
    const keyOther = WhaleIslandPreviewKey(dnaHash: 'hashB', serialNo: 42, starLit: true);

    expect(await cache.read(keyUnlit), isNull);

    final webpDataUrl = 'data:image/webp;base64,${base64Encode(_validWebpBytes)}';
    expect(await cache.writeFromDataUrl(keyUnlit, webpDataUrl), isTrue);
    expect(await cache.read(keyUnlit), _validWebpBytes);
    expect(await cache.read(keyLit), isNull);
    expect(await cache.read(keyOther), isNull);

    // Also accepts JSON-quoted data URL returned by WebView `runJavaScriptReturningResult`.
    final pngQuoted = jsonEncode('data:image/png;base64,${base64Encode(_validPngBytes)}');
    expect(await cache.writeFromDataUrl(keyLit, pngQuoted), isTrue);
    expect(await cache.read(keyLit), _validPngBytes);
  });

  test('rejects invalid image headers, bad MIME types, and corrupt base64', () async {
    const key = WhaleIslandPreviewKey(dnaHash: 'hashInvalid', serialNo: 1, starLit: true);
    expect(await cache.write(key, Uint8List.fromList([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), isFalse);
    expect(await cache.writeFromDataUrl(key, 'data:text/html;base64,${base64Encode(_validWebpBytes)}'), isFalse);
    expect(await cache.writeFromDataUrl(key, 'data:image/webp;base64,!!!not-base64!!!'), isFalse);
    expect(await cache.writeFromDataUrl(key, ''), isFalse);
    expect(await cache.read(key), isNull);
  });

  test('prunes old preview files beyond retention limit and clears cleanly', () async {
    for (var i = 1; i <= 11; i++) {
      final key = WhaleIslandPreviewKey(dnaHash: 'hash_$i', serialNo: i, starLit: true);
      expect(await cache.write(key, _validWebpBytes), isTrue);
    }
    final files = tempDir.listSync().whereType<File>().where((f) => f.path.endsWith('.img')).toList();
    expect(files.length, lessThanOrEqualTo(8));

    await cache.clear();
    final remaining = tempDir.listSync().whereType<File>().where((f) => f.path.endsWith('.img')).toList();
    expect(remaining, isEmpty);
  });

  for (final fault in _PreviewFault.values) {
    test('preview failure preserves owned boundaries: $fault', () async {
      const key = WhaleIslandPreviewKey(dnaHash: 'write-failure', serialNo: 1, starLit: true);
      const otherKey = WhaleIslandPreviewKey(dnaHash: 'independent-preview', serialNo: 2, starLit: false);
      expect(await cache.write(key, _oldPng), isTrue);
      expect(await cache.write(otherKey, _oldPng), isTrue);

      final target = File('${tempDir.path}/${key.fileName}');
      final before = await _previewEntries(tempDir);
      final faults = _PreviewFaultFiles(tempDir, target, fault, _oldPng);
      final dataUrl = 'data:image/png;base64,${base64Encode(_newPng)}';
      final result = await IOOverrides.runWithIOOverrides(() => cache.writeFromDataUrl(key, dataUrl), faults);

      expect(result, isFalse);
      expect(faults.temporaryPath, isNotNull);
      expect(await cache.read(key), _oldPng);
      expect(await cache.read(otherKey), _oldPng);

      // Assertions use real filesystem objects outside the override.
      final temporary = File(faults.temporaryPath!);
      if (fault == _PreviewFault.occupiedTemp) {
        expect(faults.wrotePrefix, isFalse);
        expect(await temporary.readAsBytes(), _oldPng);
        return;
      }

      // Ensure the injected write failure, rather than an unimplemented proxy method, was reached.
      expect(faults.wrotePrefix, isTrue);
      expect(faults.deleteAttempted, isTrue);
      if (fault == _PreviewFault.cleanupDenied) {
        expect(await temporary.readAsBytes(), faults.prefix);
        return;
      }

      expect(await temporary.exists(), isFalse);
      expect(await _previewEntries(tempDir), unorderedEquals(before));

      // Ordinary retry, outside the override.
      expect(await cache.writeFromDataUrl(key, dataUrl), isTrue);
      expect(await cache.read(key), _newPng);
      expect(await cache.read(otherKey), _oldPng);
      expect(await _previewEntries(tempDir), unorderedEquals(before));
    });
  }
}
