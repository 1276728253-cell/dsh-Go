import 'package:dsh_client/dsh_client.dart';
import 'package:test/test.dart';

void main() {
  const s = 'acp:agy';

  List<Map<String, Object?>> turn() => [
    {'type': 'session.ready', 'sessionId': s, 'cwd': '/w', 'model': 'gemini-4-pro', 'contextWindow': 1000000},
    {'type': 'turn.start', 'turn': 1, 'time': 1},
    {
      'type': 'user.message',
      'id': 'c1',
      'anchor': 'c1',
      'seq': 1,
      'time': 1,
      'source': 'user',
      'text': 'write a file',
      'blocks': [],
    },
    {'type': 'assistant.attempt.start', 'attemptId': 'a1', 'turn': 1, 'step': 1, 'time': 2},
    {
      'type': 'assistant.delta',
      'attemptId': 'a1',
      'index': 0,
      'time': 2,
      'delta': {'kind': 'text', 'text': 'On '},
    },
    {
      'type': 'assistant.delta',
      'attemptId': 'a1',
      'index': 0,
      'time': 2,
      'delta': {'kind': 'text', 'text': 'it.'},
    },
  ];

  test('streams a draft and settles it with the durable message', () {
    final transcript = AgentTranscript()..reset(turn());
    expect(transcript.running, isTrue);
    expect(transcript.contextMax, 1000000);
    final draft = transcript.items.last as AssistantChatItem;
    expect((draft.text, draft.streaming), ('On it.', true));

    transcript.apply([
      {
        'type': 'assistant.message',
        'seq': 2,
        'anchor': 'm',
        'attemptId': 'a1',
        'time': 3,
        'canonical': true,
        'blocks': [
          {'type': 'text', 'text': 'On it.'},
        ],
      },
      {'type': 'assistant.attempt.end', 'attemptId': 'a1', 'outcome': 'committed'},
      {
        'type': 'turn.end',
        'turn': 1,
        'time': 4,
        'reason': {'kind': 'completed'},
      },
      {'type': 'session.status', 'status': 'idle'},
    ]);
    expect(transcript.items.map((i) => i.runtimeType), [UserChatItem, AssistantChatItem]);
    expect((transcript.items.last as AssistantChatItem).streaming, isFalse);
    expect(transcript.running, isFalse);
    expect(transcript.hasUserMessage('c1'), isTrue);
  });

  test('a tool waits on a permission, then is denied', () {
    final transcript = AgentTranscript()
      ..reset([
        ...turn(),
        {
          'type': 'tool.call',
          'seq': 3,
          'turn': 1,
          'step': 1,
          'callId': 't1',
          'name': 'write',
          'argsJson': '{"path":"a.txt"}',
          'time': 3,
        },
        {
          'type': 'permission.request',
          'request': {
            'requestId': 'p1',
            'toolName': 'write',
            'callId': 't1',
            'title': 'Write a.txt',
            'options': [
              {'id': 'ok', 'kind': 'allow-once', 'label': 'Allow'},
              {'id': 'no', 'kind': 'reject', 'label': 'Reject'},
            ],
          },
        },
      ]);
    expect(transcript.permissions.single.options.map((o) => o.kind), ['allow-once', 'reject']);
    expect((transcript.items.last as ToolChatItem).status, ToolStatus.awaitingApproval);

    transcript.apply([
      {'type': 'permission.settled', 'requestId': 'p1', 'outcome': 'rejected'},
      {
        'type': 'tool.result',
        'seq': 4,
        'turn': 1,
        'step': 1,
        'callId': 't1',
        'isError': true,
        'time': 4,
        'content': [],
        'text': '',
        'errorText': 'denied',
      },
    ]);
    expect(transcript.permissions, isEmpty);
    final tool = transcript.items.last as ToolChatItem;
    expect((tool.status, tool.resultText), (ToolStatus.denied, 'denied'));
  });

  test('a cancelled turn closes the draft and leaves one notice', () {
    final transcript = AgentTranscript()
      ..reset(turn())
      ..apply([
        {
          'type': 'turn.end',
          'turn': 1,
          'time': 4,
          'reason': {'kind': 'interrupted'},
        },
      ]);
    final draft = transcript.items[1] as AssistantChatItem;
    expect((draft.streaming, draft.interrupted), (false, true));
    expect((transcript.items.last as NoticeChatItem).kind, 'interrupted');
    expect(transcript.items.map((i) => i.key).toSet(), hasLength(transcript.items.length));
  });
}
