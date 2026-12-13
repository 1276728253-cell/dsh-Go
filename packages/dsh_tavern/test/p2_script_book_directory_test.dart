import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_tavern/dsh_tavern.dart';
import 'package:test/test.dart';

import 'p2_script_test_support.dart';

void main() {
  test('book directory, identity and deletion follow authoritative resources', () async {
    final h = await ScriptFixture.open();
    final character = await h.card('目录台');
    final chat = await h.engine.createChat(character);
    await h.engine.putLorebook('existing', {'name': 'Shared', 'entries': <String, Object?>{}});
    final folder = Directory('${h.root.path}/lorebooks');
    final bad = File('${folder.path}/bad.json');
    final shape = File('${folder.path}/shape.json');
    final badUtf8 = File('${folder.path}/bad-utf8.json');
    await bad.writeAsString('{broken');
    await shape.writeAsString('[]');
    await badUtf8.writeAsBytes([0xff, 0xfe, 0x61]);
    final context = await h.context(chat, characterId: character);
    final first = await h.bridge.getBookDirectory(context.id);
    expect(first.books.map((book) => book.handle).toSet(), {
      'standalone:existing',
      'standalone:bad',
      'standalone:shape',
      'standalone:bad-utf8',
    });
    expect(first.books.where((book) => !book.readable).length, 3);
    expect(first.issues.map((issue) => issue.code).toSet(), {'invalidJson', 'shapeMismatch'});
    expect(
      await h.bridge.resolveBook(context.id, 'standalone:existing'),
      TavernScriptBookRef.standalone(bookId: 'existing'),
    );
    expect(await h.bridge.resolveBook(context.id, 'Shared'), TavernScriptBookRef.standalone(bookId: 'existing'));

    // A cached snapshot reads no book directory/files on message-only refresh.
    final away = await folder.rename('${h.root.path}/lorebooks-away');
    final blocker = File(folder.path);
    await blocker.writeAsString('directory read would fail');
    try {
      final cached = await h.bridge.snapshot(context.id);
      expect(scriptMap(cached.resourceRefs['bookDirectory'])['version'], first.version);
      expect((await h.bridge.getBookDirectory(context.id)).version, first.version);
    } finally {
      await blocker.delete();
      await away.rename(folder.path);
    }

    final created = await h.bridge.createBook(context.id, 'source-A', {
      'name': 'Shared',
      'foreign_book': {
        'keep': [false, null],
      },
      'entries': {
        '7': {
          'uid': 7,
          'key': ['unused'],
          'content': 'raw body',
          'disable': true,
          'foreign_entry': ['opaque', null],
        },
      },
    });
    final ref = created.ref as TavernScriptStandaloneBookRef;
    final physical = File('${folder.path}/${ref.bookId}.json');
    final envelope = scriptMap(jsonDecode(await physical.readAsString()));
    expect(envelope['stWorldName'], 'source-A');
    expect(envelope['book'], created.book);
    final withCreated = await h.bridge.getBookDirectory(context.id);
    expect(withCreated.version, isNot(first.version));
    final row = withCreated.books.singleWhere((book) => book.ref == ref);
    expect(row.name, 'Shared');
    expect(row.stWorldName, 'source-A');
    expect(await h.bridge.resolveBook(context.id, row.handle), ref);
    expect(await h.bridge.resolveBook(context.id, 'source-A'), ref);
    await expectLater(
      () => h.bridge.resolveBook(context.id, 'Shared'),
      throwsA(scriptError(TavernScriptErrorCode.ambiguousName)),
    );

    final changedBody = created.book
      ..['foreign_book'] = {
        'keep': [true, null],
      };
    final changed = await h.bridge.replaceBook(context.id, ref, changedBody, expectedVersion: created.version);
    expect(changed.version, isNot(created.version));
    expect((await h.bridge.getBookDirectory(context.id)).version, withCreated.version);
    await expectLater(
      () => h.bridge.deleteBook(context.id, ref, expectedVersion: created.version),
      throwsA(scriptError(TavernScriptErrorCode.revisionConflict)),
    );
    expect(await physical.exists(), isTrue);
    final renamed = await h.bridge.replaceBook(
      context.id,
      ref,
      changed.book..['name'] = 'Renamed',
      expectedVersion: changed.version,
    );
    final withRenamed = await h.bridge.getBookDirectory(context.id);
    expect(withRenamed.version, isNot(withCreated.version));
    expect(await h.bridge.resolveBook(context.id, 'Shared'), TavernScriptBookRef.standalone(bookId: 'existing'));
    expect(await h.bridge.resolveBook(context.id, 'Renamed'), ref);
    expect(await h.bridge.resolveBook(context.id, 'source-A'), ref);

    final embeddedRef = TavernScriptBookRef.embedded(characterId: character);
    final embedded = await h.bridge.replaceBook(context.id, embeddedRef, {
      'name': 'Inside',
      'entries': <Object?>[],
      'foreign_book': {'keep': 1},
    });
    final withEmbedded = await h.bridge.getBookDirectory(context.id);
    expect(withEmbedded.books.any((book) => book.ref == embeddedRef), isTrue);
    expect(await h.bridge.resolveBook(context.id, 'Inside'), embeddedRef);
    final beforeCard = scriptMap((await h.bridge.snapshot(context.id)).resourceRefs['characterData']);
    final dataBeforeDelete = scriptMap(beforeCard['data']);
    await h.bridge.deleteBook(context.id, embeddedRef, expectedVersion: embedded.version);
    final afterCard = scriptMap((await h.bridge.snapshot(context.id)).resourceRefs['characterData']);
    expect(afterCard['data'], dataBeforeDelete..remove('character_book'));
    expect((await h.bridge.getBookDirectory(context.id)).books.any((book) => book.ref == embeddedRef), isFalse);
    await expectLater(
      () => h.bridge.readBook(context.id, embeddedRef),
      throwsA(scriptError(TavernScriptErrorCode.notFound)),
    );

    // Deletion preserves existing dangling bindings rather than claiming a
    // cross-file transaction that the underlying store does not provide.
    await h.engine.bindLorebooks([ref.bookId]);
    await h.bridge.deleteBook(context.id, ref, expectedVersion: renamed.version);
    expect(await physical.exists(), isFalse);
    expect(await h.engine.lorebook(ref.bookId), isNull);
    expect((await h.bridge.getContextBooks(context.id)).any((link) => link.ref == ref), isTrue);
    expect(scriptMap(scriptMap((await h.settingsDocument())['settings'])['lorebooks'])['global'], [ref.bookId]);
    final afterDelete = await h.bridge.getBookDirectory(context.id);
    expect(afterDelete.books.any((book) => book.ref == ref), isFalse);
    await expectLater(
      () => h.bridge.resolveBook(context.id, row.handle),
      throwsA(scriptError(TavernScriptErrorCode.notFound)),
    );
    h.expectNoGeneration();

    await bad.delete();
    await badUtf8.delete();
    await shape.delete();
    await h.reopen();
    final reopened = await h.context(chat, characterId: character);
    final finalDirectory = await h.bridge.getBookDirectory(reopened.id);
    expect(finalDirectory.books.map((book) => book.handle), ['standalone:existing']);
    expect(finalDirectory.issues, isEmpty);
    expect(
      (await h.bridge.snapshot(reopened.id)).resourceRefs['bookDirectory'],
      containsPair('version', finalDirectory.version),
    );
    h.expectNoGeneration();
  });

  for (final scenario in [
    (name: 'closed book context removes a completed temporary write', close: true, failDelete: false, replace: false),
    (name: 'open book context adopts a completed temporary write', close: false, failDelete: false, replace: false),
    (name: 'temporary deletion failure preserves the book rejection', close: true, failDelete: true, replace: false),
    (name: 'rejected book replacement removes overwritten staging only', close: true, failDelete: false, replace: true),
  ]) {
    test(scenario.name, () async {
      final h = await ScriptFixture.open();
      final character = await h.card('Book write');
      final chat = await h.engine.createChat(character);
      final context = await h.context(chat, characterId: character);
      final previous = scenario.replace
          ? await h.bridge.createBook(context.id, 'Before', {'name': 'Before', 'entries': <String, Object?>{}})
          : null;
      final previousRef = previous?.ref as TavernScriptStandaloneBookRef?;
      final previousFile = previousRef == null
          ? null
          : File('${h.root.path}/lorebooks/${previousRef.bookId}.json');
      final original = previousFile == null ? null : await previousFile.readAsBytes();
      if (previousFile != null) {
        await File('${previousFile.path}.writing').writeAsString(
          jsonEncode({'name': 'Abandoned', 'entries': <String, Object?>{}}),
          flush: true,
        );
      }
      final candidate = {'name': 'After', 'entries': <String, Object?>{}};
      final writes = <({String path, String text})>[];
      var closedAfterWrite = false;
      var deleteCalls = 0;
      TavernScriptBookSnapshot? result;
      Object? failure;
      try {
        result = await _withBookWrite(
          h.root,
          () => previous == null
              ? h.bridge.createBook(context.id, 'Written book', candidate)
              : h.bridge.replaceBook(context.id, previous.ref, candidate, expectedVersion: previous.version),
          (file) async {
            writes.add((path: file.path, text: await file.readAsString()));
            if (scenario.close) {
              await h.bridge.closeContext(context.id);
              closedAfterWrite = true;
            }
          },
          deleteFile: (file, recursive) async {
            deleteCalls++;
            if (scenario.failDelete) {
              throw FileSystemException('Temporary deletion failed.', file.path);
            }
            return file.delete(recursive: recursive);
          },
        );
      } catch (error) {
        failure = error;
      }

      // Assert outside the write hook: the writer also wraps hook failures.
      expect(writes, hasLength(1));
      expect(closedAfterWrite, scenario.close);
      final written = writes.single;
      final temporary = File(written.path);
      final physical = File(written.path.substring(0, written.path.length - '.writing'.length));
      final leaf = physical.uri.pathSegments.last;
      final bookId = leaf.substring(0, leaf.length - '.json'.length);
      final resourceId = 'lorebook:$bookId';
      final envelope = scriptMap(jsonDecode(written.text));
      expect(scriptMap(envelope['book'])['name'], 'After');
      expect(scriptMap(envelope['book'])['entries'], isEmpty);
      if (previousFile != null) expect(physical.path, previousFile.path);

      if (scenario.close) {
        expect(result, isNull);
        final operation = await _closedBookWriteOperation(h, failure, resourceId);
        expect(operation.before['present'], scenario.replace);
        expect(operation.after['rawText'], written.text);
        if (original == null) {
          expect(await physical.exists(), isFalse);
        } else {
          expect(await physical.readAsBytes(), original);
          expect(operation.before['rawText'], utf8.decode(original));
        }
        expect(await temporary.exists(), scenario.failDelete);
        expect(deleteCalls, 1);
        if (scenario.failDelete) expect(await temporary.readAsString(), written.text);
        expect(await h.engine.listAuthoringRevisions(resourceId), hasLength(scenario.replace ? 1 : 0));
      } else {
        expect(failure, isNull);
        expect(result, isNotNull);
        final created = result!;
        expect((created.ref as TavernScriptStandaloneBookRef).bookId, bookId);
        expect(scriptMap(jsonDecode(await physical.readAsString()))['book'], created.book);
        expect(await temporary.exists(), isFalse);
        expect(deleteCalls, 0);
        final revisions = await h.engine.listAuthoringRevisions(resourceId);
        expect(revisions, hasLength(1));
        final revision = revisions.single;
        final operation = await h.engine.readAuthoringOperation(revision.operationId, domainId: revision.domainId);
        expect(operation, isNotNull);
        final recorded = operation!;
        expect(recorded.state, TavernAuthoringOperationState.published);
        expect(recorded.committed, isTrue);
        expect(recorded.historyPending, isFalse);
      }
      h.expectNoGeneration();
    });
  }
}

Future<TavernAuthoringOperation> _closedBookWriteOperation(
  ScriptFixture h,
  Object? failure,
  String resourceId,
) async {
  expect(failure, scriptError(TavernScriptErrorCode.storage));
  final error = failure! as TavernScriptException;
  expect(error.committed, isFalse);
  final issue = error.issues.singleWhere((issue) => issue.code == 'resource_write_failed');
  expect(issue.committed, isFalse);
  final details = issue.details;
  expect(details['physicalResourceId'], resourceId);
  expect(details['state'], 'notAdopted');
  expect(details['committed'], isFalse);
  expect(details['historyPending'], isFalse);
  final operation = await h.engine.readAuthoringOperation(
    details['operationId']! as String,
    domainId: details['domainId']! as String,
  );
  expect(operation, isNotNull);
  final recorded = operation!;
  expect(recorded.physicalResourceId, resourceId);
  expect(recorded.state, TavernAuthoringOperationState.notAdopted);
  expect(recorded.committed, isFalse);
  expect(recorded.historyPending, isFalse);
  expect(recorded.issue?.type, 'TavernScriptException');
  expect(recorded.issue?.message, startsWith('TavernScriptException(closedContext, context):'));
  return recorded;
}

Future<T> _withBookWrite<T>(
  Directory root,
  Future<T> Function() action,
  Future<void> Function(File) afterWrite, {
  required Future<FileSystemEntity> Function(File, bool) deleteFile,
}) {
  final parent = Zone.current;
  final folder = Directory('${root.path}/lorebooks').absolute.uri;
  return IOOverrides.runZoned(
    action,
    createFile: (path) {
      final real = parent.run(() => File(path));
      if (parent.run(() => real.parent.absolute.uri) != folder || !real.path.endsWith('.json.writing')) return real;
      return _AfterBookWriteFile(real, afterWrite, deleteFile);
    },
  );
}

class _AfterBookWriteFile implements File {
  _AfterBookWriteFile(this.real, this.afterWrite, this.deleteFile);
  final File real;
  final Future<void> Function(File) afterWrite;
  final Future<FileSystemEntity> Function(File, bool) deleteFile;
  @override
  String get path => real.path;
  @override
  Future<bool> exists() => real.exists();
  @override
  Future<File> writeAsString(
    String contents, {
    FileMode mode = FileMode.write,
    Encoding encoding = utf8,
    bool flush = false,
  }) async {
    final written = await real.writeAsString(contents, mode: mode, encoding: encoding, flush: flush);
    await afterWrite(real);
    return written;
  }

  @override
  Future<File> rename(String newPath) => real.rename(newPath);
  @override
  Future<FileSystemEntity> delete({bool recursive = false}) => deleteFile(real, recursive);
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
