// A single synchronous lookup stage must not re-decode saved Fetch bodies.
// Real SQLite/store/coordinator; provider replies are scripted. Cancellation
// during a later Fetch verifies that snapshots are refreshed after each await.
import 'dart:async';
import 'dart:convert';

import 'package:dsh_app/companion/companion_context.dart';
import 'package:dsh_app/companion/companion_light.dart';
import 'package:dsh_app/companion/companion_public_lookup.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sqlite3/sqlite3.dart';

const _bodies = ['青桥美术馆公告：2026-11-21临时闭馆一天，11月22日恢复开放。', '青桥美术馆参观安排：2026-11-21不对公众开放，原定活动顺延。'];

http.Response _json(Object? value) => http.Response.bytes(
  utf8.encode(jsonEncode(value)),
  200,
  headers: {'content-type': 'application/json; charset=utf-8'},
);

http.Response _answer(List<Map> pages) => http.Response.bytes(
  utf8.encode(
    [
      {
        'type': 'message_start',
        'message': {
          'usage': {'input_tokens': 20, 'output_tokens': 1},
        },
      },
      {
        'type': 'content_block_delta',
        'delta': {
          'type': 'text_delta',
          'text': jsonEncode({
            'status': 'done',
            'conclusion': '两份馆方材料均说明所问日期闭馆。',
            'applicable_date': '2026-11-21',
            'evidence': [
              for (final page in pages) {'fetchRequestId': page['fetchRequestId'], 'quote': page['content']},
            ],
          }),
        },
      },
      {
        'type': 'message_delta',
        'delta': {'stop_reason': 'end_turn'},
        'usage': {'input_tokens': 40, 'output_tokens': 50},
      },
      {'type': 'message_stop'},
    ].map((event) => 'data: ${jsonEncode(event)}\n\n').join(),
  ),
  200,
  headers: {'content-type': 'text/event-stream'},
);

/// Observe real SELECT results without replacing the store or its decoder.
/// Other production queries, commits and receipt reads are outside this count.
class _CountingDatabase implements Database {
  _CountingDatabase(this.inner);
  final Database inner;
  bool enabled = false;
  String phase = 'initial';
  final reads = <Map<String, Object?>>[];
  final unmatched = <String>[];

  @override
  ResultSet select(String sql, [List<Object?> parameters = const []]) {
    final rows = inner.select(sql, parameters);
    if (enabled && sql.contains('FROM companion_lookup_attempts WHERE task_id=?') && sql.contains('ORDER BY rowid')) {
      final stack = StackTrace.current.toString();
      if (RegExp(r'_LookupWork\.(?:get |get:)?attempts').hasMatch(stack)) {
        const jsonColumns = [
          'input_json',
          'tool_response_json',
          'raw_usage_json',
          'normalized_usage_json',
          'source_metadata_json',
        ];
        reads.add({
          'phase': phase,
          'rows': rows.length,
          // _lookupAttemptRow unconditionally decodes each non-null column.
          'jsonDecodeUnits': rows.fold<int>(0, (n, row) => n + jsonColumns.where((key) => row[key] != null).length),
          'retainedFetchBodyUnits': rows
              .where((row) => row['kind'] == 'fetch' && row['tool_response_json'] != null)
              .length,
        });
      } else if (unmatched.length < 3) {
        unmatched.add(stack);
      }
    }
    return rows;
  }

  Map<String, Object?> get counts => {
    'attemptQueries': reads.length,
    'jsonDecodeUnits': reads.fold<int>(0, (n, row) => n + (row['jsonDecodeUnits'] as int)),
    'retainedFetchBodyUnits': reads.fold<int>(0, (n, row) => n + (row['retainedFetchBodyUnits'] as int)),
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
    store = CompanionMemoryStore(database, nowMilliseconds: () => now);
    lookups = CompanionLookups(store: store, nowMilliseconds: () => now, changed: () {}, retainReceipt: (_) {});
  }
  final int now = DateTime.utc(2026, 11, 21, 10).millisecondsSinceEpoch;
  int next = 0;
  late final _CountingDatabase database;
  late final CompanionMemoryStore store;
  late final CompanionLookups lookups;

  MemoryRow say(String text) => store.submitMessage(
    id: 'source-${++next}',
    sessionId: store.lightSessionId,
    text: text,
    saidAtUtc: now,
    offsetMinutes: 480,
    zoneId: 'Asia/Shanghai',
    offsetSeconds: 28800,
  );
  MemoryRow create() {
    final source = say('查一下今天青桥美术馆开不开，给我馆方公告。');
    return store.createLookupFromMessage(
      messageId: source['id']! as String,
      expectedSourceRev: 1,
      itemNo: 0,
      roomMode: 'light',
      executorId: 'original-phone',
      lookup: CompanionLookupSpec(
        placeName: '青桥美术馆',
        localDate: '2026-11-21',
        zoneId: 'Asia/Shanghai',
        question: source['text']! as String,
        deadlineAtMs: now + 120000,
      ),
    );
  }

  Future<MemoryRow> run(MemoryRow task, Future<http.Response> Function(http.Request) reply) => lookups.run(
    task,
    executorId: 'original-phone',
    requestId: () => 'request-${++next}',
    estimateTokens: estimateCompanionMemoryTokens,
    direct: CompanionLookupDirect(
      client: () => MockClient(reply),
      apiKey: () => 'synthetic-key',
      nowMilliseconds: () => now,
      estimateTokens: estimateCompanionMemoryTokens,
    ),
  );
}

Map<String, Object?> _search() => {
  'results': [
    for (var i = 0; i < 2; i++) {'url': 'https://museum.example/notice-$i', 'title': '青桥美术馆公告 $i', 'snippet': '馆方实际公告'},
  ],
};

void main() {
  test('lookup reuses one synchronous attempt snapshot after ordinary fetched bodies', () async {
    final archive = _Archive();
    addTearDown(archive.store.close);
    final task = archive.create();
    final paths = <String>[];
    archive.database.enabled = true;
    final result = await archive.run(task, (request) async {
      paths.add(request.url.path);
      if (request.url.toString() == companionLookupSearchEndpoint) {
        archive.database.phase = 'search';
        return _json(_search());
      }
      if (request.url.toString() == companionLookupFetchEndpoint) {
        final url = (jsonDecode(request.body) as Map)['url'] as String;
        final index = int.parse(url.substring(url.length - 1));
        archive.database.phase = 'fetch-$index';
        return _json({'title': '馆方公告 $index', 'content': _bodies[index]});
      }
      expect(request.url.toString(), companionLightEndpoint);
      archive.database.phase = 'answer';
      final sent = jsonDecode(request.body) as Map;
      final input = jsonDecode(sent['messages'][0]['content'] as String) as Map;
      final pages = (input['sources'] as List).cast<Map>();
      expect(pages.map((page) => page['content']), _bodies);
      expect(input['task'], companionLookupTaskInput(task));
      return _answer(pages);
    });
    archive.database.enabled = false;
    expect(result['state'], 'done');
    expect(result['task_rev'], 1);
    expect(((result['result'] as Map)['evidence'] as List).map((row) => row['quote']), _bodies);
    expect(paths, ['/v1/tools/search', '/v1/tools/fetch', '/v1/tools/fetch', '/anthropic/v1/messages']);
    final attempts = archive.store.lookupAttempts(task['task_id']! as String);
    expect(attempts, hasLength(4));
    expect(attempts.every((row) => row['finished_at_ms'] != null && row['bodyRetained'] == false), isTrue);
    final again = await archive.run(archive.store.lookupTask(task['task_id']! as String)!, (_) async {
      fail('A completed lookup must not dispatch again');
    });
    expect(again['result'], result['result']);
    final counts = archive.database.counts;
    print(
      'LOOKUP_READ_COUNTS ${jsonEncode({'case': 'done', ...counts, 'requests': paths.length, 'bodyCodeUnits': _bodies.map((body) => body.length).toList()})}',
    );
    expect(archive.database.reads, isNotEmpty, reason: archive.database.unmatched.join('\n'));
    // This section consumes completed Fetch bodies synchronously, before answer.
    expect(archive.database.reads.where((row) => row['phase'] == 'fetch-1').length, 1);
  });

  test('cancellation during a later fetch is read again after the await', () async {
    final archive = _Archive();
    addTearDown(archive.store.close);
    final task = archive.create();
    final arrived = Completer<void>();
    final release = Completer<void>();
    final paths = <String>[];
    final running = archive.run(task, (request) async {
      paths.add(request.url.path);
      if (request.url.toString() == companionLookupSearchEndpoint) return _json(_search());
      expect(request.url.toString(), companionLookupFetchEndpoint);
      final url = (jsonDecode(request.body) as Map)['url'] as String;
      final index = int.parse(url.substring(url.length - 1));
      if (index == 1) {
        arrived.complete();
        await release.future;
      }
      return _json({'title': '馆方公告 $index', 'content': _bodies[index]});
    });
    await arrived.future;
    final source = archive.say('取消这次查询');
    final cancelled = archive.store.cancelLookup(
      taskId: task['task_id']! as String,
      expectedTaskRev: 1,
      messageId: source['id']! as String,
      expectedSourceRev: 1,
      itemNo: 0,
    );
    await archive.lookups.stop(cancelled, executorId: 'original-phone');
    release.complete();
    final result = await running;
    expect(result['task_rev'], 2);
    expect(result['state'], 'cancelled');
    expect(result['result'], isNull);
    expect(paths, ['/v1/tools/search', '/v1/tools/fetch', '/v1/tools/fetch']);
    final attempts = archive.store.lookupAttempts(task['task_id']! as String);
    expect(attempts, hasLength(3));
    expect(
      attempts.every((row) => row['task_rev'] == 1 && row['finished_at_ms'] != null && row['bodyRetained'] == false),
      isTrue,
    );
    print(
      'LOOKUP_CANCEL_CONTROL ${jsonEncode({'case': 'cancelled-after-fetch-await', 'requests': paths.length, 'taskRev': result['task_rev'], 'attempts': attempts.length, 'retainedBodies': 0})}',
    );
  });
}
