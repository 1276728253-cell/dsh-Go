import 'dart:async';

import 'package:dsh_app/state/chat_state.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/usage/usage_stats.dart';
import 'package:dsh_app/usage/usage_v4_ledger.dart' show UsageV4Tokens;
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../remote/support/ready_mux.dart';

// Only the event transport and statistics persistence are replaced. The parser,
// ChatController, local/remote ownership and token classification stay real.
class _Client extends DshClient {
  _Client() : super(DshConnection(Uri.parse('http://127.0.0.1:9')));
  final _ready = ReadyMux();
  final events = StreamController<DshEvent>.broadcast();

  @override
  DshMux get mux => _ready;

  @override
  Stream<DshEvent> watch(String sessionId, {WatchOptions options = const WatchOptions()}) => events.stream;
}

class _Usage extends UsageStatsController {
  final calls = UsageV4Tokens();
  final sources = <UsageTokenSource>[];
  final legacy = <(int, int)>[];

  @override
  UsageStatsState build() => const UsageStatsState(loaded: true);

  @override
  bool get observesChatLogUsage => true;

  @override
  void tokenUsage(UsageTokenSource source, Map<String, Object?>? rawUsage, {bool partial = false}) {
    sources.add(source);
    calls.record(rawUsage, partial: partial);
  }

  @override
  void tokens(int input, int output) => legacy.add((input, output));
}

ProviderContainer _start(_Client client, _Usage usage, {bool local = false}) {
  final container = ProviderContainer(
    overrides: [
      activeConnectionProvider.overrideWithValue(
        AsyncData(HostConnection(client: client, label: 'synthetic host', isLocal: local)),
      ),
      usageStatsProvider.overrideWith(() => usage),
    ],
  );
  container.listen(chatProvider('S'), (_, _) {});
  addTearDown(() async {
    container.dispose();
    await client.events.close();
    await client.close();
  });
  return container;
}

SessionLogEvent _event(int seq, String type, Map<String, Object?> data) => SessionLogEvent.fromJson({
  'seq': seq,
  'time': 1800000000000 + seq,
  'type': type,
  'data': {'turn': 1, 'step': seq, ...data},
});

SessionLogEvent _message(int seq, String id, {Map<String, Object?>? usage}) =>
    _event(seq, 'assistant/message', {
      'message': {
        'id': id,
        'role': 'assistant',
        'content': [
          {'type': 'text', 'text': 'Visible reply'},
        ],
        'source': {'kind': 'model', 'provider': 'fixture', 'model': 'fixture'},
      },
      'stream': <Object?>[],
      if (usage != null) 'usage': usage,
    });

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('remote screen mirrors remain visible without adding model settlements', (tester) async {
    final client = _Client();
    final usage = _Usage();
    final container = _start(client, usage);
    final mirrors = [
      _message(0, 'screen:S:00000000-0000-4000-8000-000000000001'),
      _message(1, 'screen::00000000-0000-4000-8000-000000000002'),
    ];
    for (final event in mirrors) {
      client.events.add(event);
    }
    await tester.pump();
    expect(usage.calls.counts[0], 0);
    expect(usage.legacy, isEmpty);
    final chat = container.read(chatProvider('S').notifier);
    expect(chat.events.whereType<AssistantMessageEvent>().map((e) => e.message.id), [
      for (final event in mirrors) (event as AssistantMessageEvent).message.id,
    ]);

    // Missing usage is still a real settlement for an ordinary model reply.
    final missing = _message(2, 'ordinary-missing');
    client.events.add(missing);
    client.events.add(missing);
    client.events.add(
      _message(
        3,
        'ordinary-reported',
        usage: {
          'inputTokens': 5,
          'outputTokens': 3,
          'reported': {'inputTokens': 5, 'outputTokens': 3},
        },
      ),
    );
    await tester.pump();
    expect(usage.calls.counts[0], 2, reason: 'new calls count once; a repeated seq does not');
    expect(usage.calls.counts.sublist(1, 6), [1, 0, 0, 1, 0]);
    expect(usage.calls.counts.sublist(6, 11), [1, 0, 0, 1, 0]);
    expect(usage.calls.values.sublist(0, 2), [5, 3]);
    expect(usage.sources, [UsageTokenSource.chatLog, UsageTokenSource.chatLog]);
    expect(usage.legacy, [(5, 3)]);
  });

  testWidgets('ordinary attempts and explicit zero retain their usage classification', (tester) async {
    final client = _Client();
    final usage = _Usage();
    _start(client, usage);
    client.events.add(
      _event(0, 'assistant/attempt', {
        'stream': [
          {
            'type': 'chunk',
            'time': 1800000000000,
            'chunk': {
              'type': 'usage',
              'usage': {'inputTokens': 7, 'outputTokens': 2},
            },
          },
        ],
      }),
    );
    client.events.add(
      _message(
        1,
        'ordinary-zero',
        usage: {
          'inputTokens': 0,
          'outputTokens': 0,
          'reported': {'inputTokens': 0, 'outputTokens': 0},
        },
      ),
    );
    await tester.pump();
    expect(usage.calls.counts[0], 2);
    expect(usage.calls.counts.sublist(1, 6), [0, 1, 1, 0, 0]);
    expect(usage.calls.counts.sublist(6, 11), [0, 1, 1, 0, 0]);
    expect(usage.calls.values.sublist(8), [7, 2]);
    expect(usage.legacy, [(0, 0)]);
  });

  testWidgets('local chat log still leaves v4 model settlements to the bridge', (tester) async {
    final client = _Client();
    final usage = _Usage();
    _start(client, usage, local: true);
    client.events.add(_message(0, 'screen:S:00000000-0000-4000-8000-000000000001'));
    client.events.add(
      _message(
        1,
        'ordinary',
        usage: {
          'inputTokens': 5,
          'outputTokens': 3,
          'reported': {'inputTokens': 5, 'outputTokens': 3},
        },
      ),
    );
    await tester.pump();
    expect(usage.calls.counts[0], 0);
    expect(usage.legacy, [(5, 3)]);
  });
}
