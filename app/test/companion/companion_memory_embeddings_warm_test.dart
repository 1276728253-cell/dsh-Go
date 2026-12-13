// Warm local retrieval should decode each stored vector once per synchronous
// ranking. A native await or a cache write still requires the final read.
// Real SQLite/store/service; explicit synthetic vectors at the platform edge.
import 'dart:async';
import 'dart:convert';

import 'package:dsh_app/companion/companion_memory_embeddings.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sqlite3/sqlite3.dart';

const _query = '周末会做什么？';
const _changedQuery = '下雨会做什么？';
const _firstText = '周末喜欢沿海边散步。';
const _secondText = '下雨时在家读书。';
const _thirdText = '清晨会在公园跑步。';
const _model = 'explicit-local-test-model';
const _channel = MethodChannel('test/companion_embedding_warm');

List<double> _unit(int axis, {double sign = 1}) => List<double>.filled(512, 0)..[axis] = sign;

/// Forward the real database and observe only the vector JOIN's actual rows.
/// Each valid 2048-byte row enters the unchanged SDK's 512 float32 decoder.
class _CountingDatabase implements Database {
  _CountingDatabase(this.inner);
  final Database inner;
  bool enabled = false;
  String phase = 'before-native';
  final reads = <Map<String, Object?>>[];

  @override
  ResultSet select(String sql, [List<Object?> parameters = const []]) {
    final rows = inner.select(sql, parameters);
    if (enabled && sql.contains('JOIN memory_embeddings e')) {
      reads.add({
        'phase': phase,
        'vectorRows': rows.length,
        'float32Inputs': rows.fold<int>(
          0,
          (n, row) => n + (row['vector'] is List<int> && (row['vector'] as List<int>).length == 2048 ? 512 : 0),
        ),
      });
    }
    return rows;
  }

  Map<String, Object?> get counts => {
    'vectorQueries': reads.length,
    'vectorRows': reads.fold<int>(0, (n, row) => n + (row['vectorRows'] as int)),
    'float32Inputs': reads.fold<int>(0, (n, row) => n + (row['float32Inputs'] as int)),
    'reads': reads,
  };

  @override
  void execute(String sql, [List<Object?> parameters = const []]) => inner.execute(sql, parameters);
  @override
  int get userVersion => inner.userVersion;
  @override
  set userVersion(int value) => inner.userVersion = value;
  @override
  int get updatedRows => inner.updatedRows;
  @override
  int get lastInsertRowId => inner.lastInsertRowId;
  @override
  DatabaseConfig get config => inner.config;
  @override
  PreparedStatement prepare(String sql, {bool persistent = false, bool vtab = true, bool checkNoTail = false}) =>
      inner.prepare(sql, persistent: persistent, vtab: vtab, checkNoTail: checkNoTail);
  @override
  void createFunction({
    required String functionName,
    required ScalarFunction function,
    AllowedArgumentCount argumentCount = const AllowedArgumentCount.any(),
    bool deterministic = false,
    bool directOnly = true,
    bool subtype = false,
  }) => inner.createFunction(
    functionName: functionName,
    function: function,
    argumentCount: argumentCount,
    deterministic: deterministic,
    directOnly: directOnly,
    subtype: subtype,
  );
  @override
  void close() => inner.close();
  @override
  void dispose() => inner.close();
  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnsupportedError('Unobserved database API: $invocation');
}

class _Archive {
  _Archive() {
    database = _CountingDatabase(sqlite3.openInMemory());
    store = CompanionMemoryStore(database, nowMilliseconds: () => 1800000000000, createId: _id);
    character = store.ensureCompanionCharacter(sourceKey: 'test:warm-reader')['id']! as String;
    embeddings = CompanionMemoryEmbeddings(channel: _channel, supported: true);
    native = normalReply;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (call) async {
      calls.add(call);
      if (call.method == 'unload') {
        if (!unloaded.isCompleted) unloaded.complete();
        return null;
      }
      return native(call);
    });
  }

  int nextId = 0;
  late final _CountingDatabase database;
  late final CompanionMemoryStore store;
  late final String character;
  late final CompanionMemoryEmbeddings embeddings;
  final calls = <MethodCall>[];
  final unloaded = Completer<void>();
  late Future<Object?> Function(MethodCall) native;

  String _id() => '00000000-0000-4000-8000-${(++nextId).toString().padLeft(12, '0')}';

  MemoryRow add(String text) {
    final id = _id();
    store.saveManual(
      CompanionMemory(id: id, text: text, keywords: const []),
      expectedRowRev: null,
      currentValueChange: true,
      realityKnown: true,
    );
    return store.cards().singleWhere((row) => row['id'] == id);
  }

  Future<Object?> normalReply(MethodCall call) async {
    if (call.method == 'load') return {'modelKey': _model, 'dimensions': 512};
    if (call.method != 'embed') throw StateError('Unexpected native method ${call.method}');
    final args = call.arguments as Map;
    expect(args['modelKey'], _model);
    return [
      for (final text in args['texts'] as List)
        args['query'] == true
            ? _unit(text == _changedQuery ? 1 : 0)
            : text == _thirdText
            ? _unit(0, sign: -1)
            : _unit(text == _firstText ? 0 : 1),
    ];
  }

  Future<List<MemoryRow>?> rank(String query) {
    final revision = store.archive['control_revision'];
    return embeddings.rank(
      store: store,
      characterId: character,
      query: query,
      explicitInput: query,
      isCurrent: () => store.archive['control_revision'] == revision,
    );
  }

  Future<void> close() async {
    embeddings.dispose();
    await unloaded.future;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, null);
    store.close();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('same-query warm ranking reads each stored vector once and keeps the result', () async {
    final archive = _Archive();
    addTearDown(archive.close);
    final first = archive.add(_firstText);
    final second = archive.add(_secondText);
    final seeded = await archive.rank(_query);
    expect(seeded!.map((row) => row['id']), [first['id'], second['id']]);
    final beforeCalls = archive.calls.length;
    final cards = archive.store.cards();
    final state = archive.store.archive;
    final rows = archive.database.select('SELECT card_id,model_key,vector FROM memory_embeddings ORDER BY card_id');
    final stored = [
      for (final row in rows) {...row, 'vector': List<int>.of(row['vector'] as List<int>)},
    ];

    archive.database.enabled = true;
    final result = await archive.rank(_query);
    archive.database.enabled = false;
    expect(result, seeded);
    expect(archive.calls.length, beforeCalls);
    expect(archive.store.cards(), cards);
    expect(archive.store.archive, state);
    expect([
      for (final row in archive.database.select(
        'SELECT card_id,model_key,vector FROM memory_embeddings ORDER BY card_id',
      ))
        {...row},
    ], stored);
    final counts = archive.database.counts;
    print(
      'EMBEDDING_READ_COUNTS ${jsonEncode({'case': 'warm', ...counts, 'nativeCalls': archive.calls.length - beforeCalls})}',
    );
    // All result and storage assertions precede the redundant-read budget.
    expect({'queries': counts['vectorQueries'], 'floats': counts['float32Inputs']}, {'queries': 1, 'floats': 1024});
  });

  test('a different query awaits native inference and retains the final vector read', () async {
    final archive = _Archive();
    addTearDown(archive.close);
    final first = archive.add(_firstText);
    final second = archive.add(_secondText);
    await archive.rank(_query);
    final entered = Completer<void>();
    final release = Completer<void>();
    final beforeCalls = archive.calls.length;
    archive.native = (call) async {
      expect(call.method, 'embed');
      final args = call.arguments as Map;
      expect(args['query'], isTrue);
      expect(args['texts'], [_changedQuery]);
      entered.complete();
      await release.future;
      return archive.normalReply(call);
    };
    archive.database.enabled = true;
    final pending = archive.rank(_changedQuery);
    await entered.future;
    expect(archive.database.reads, hasLength(1));
    archive.database.phase = 'after-native';
    release.complete();
    final result = await pending;
    archive.database.enabled = false;
    expect(result!.map((row) => row['id']), [second['id'], first['id']]);
    expect(archive.calls.length - beforeCalls, 1);
    expect(archive.database.reads.map((read) => read['phase']), ['before-native', 'after-native']);
    expect(archive.database.counts['float32Inputs'], 2048);
    print('EMBEDDING_READ_COUNTS ${jsonEncode({'case': 'query-await', ...archive.database.counts, 'nativeCalls': 1})}');
  });

  test('a new card awaits its vector and the final read includes its stored float32 value', () async {
    final archive = _Archive();
    addTearDown(archive.close);
    final first = archive.add(_firstText);
    final second = archive.add(_secondText);
    await archive.rank(_query);
    final third = archive.add(_thirdText);
    final entered = Completer<void>();
    final release = Completer<void>();
    final beforeCalls = archive.calls.length;
    archive.native = (call) async {
      expect(call.method, 'embed');
      final args = call.arguments as Map;
      expect(args['query'], isFalse);
      expect(args['texts'], [_thirdText]);
      entered.complete();
      await release.future;
      return archive.normalReply(call);
    };
    archive.database.enabled = true;
    final pending = archive.rank(_query);
    await entered.future;
    expect(archive.database.reads, hasLength(1));
    expect(archive.database.reads.single['vectorRows'], 2);
    archive.database.phase = 'after-native';
    release.complete();
    final result = await pending;
    archive.database.enabled = false;
    expect(result!.map((row) => row['id']), [first['id'], second['id'], third['id']]);
    expect(archive.calls.length - beforeCalls, 1);
    expect(archive.database.reads.map((read) => read['vectorRows']), [2, 3]);
    expect(archive.database.reads.map((read) => read['phase']), ['before-native', 'after-native']);
    expect(archive.database.counts['float32Inputs'], 2560);
    expect(archive.database.select('SELECT card_id FROM memory_embeddings'), hasLength(3));
    print(
      'EMBEDDING_READ_COUNTS ${jsonEncode({'case': 'missing-vector-await', ...archive.database.counts, 'nativeCalls': 1})}',
    );
  });
}
