import 'dart:convert';

import 'package:dsh_client/dsh_client.dart';
import 'package:test/test.dart';

typedef Event = Map<String, Object?>;

Event user(int seq, String text, {String id = 'c1', String source = 'user'}) => {
  'type': 'user.message',
  'id': id,
  'anchor': id,
  'seq': seq,
  'time': 1,
  'source': source,
  'text': text,
  'blocks': [],
};

Event call(int seq, String callId, String name, Object args, {Object? presentation, String? parent}) => {
  'type': 'tool.call',
  'seq': seq,
  'turn': 1,
  'step': 1,
  'callId': callId,
  'name': name,
  'argsJson': jsonEncode(args),
  'presentation': ?presentation,
  'parentCallId': ?parent,
  'time': 2,
};

Event result(int seq, String callId, {String text = '', bool error = false, Object? presentation}) => {
  'type': 'tool.result',
  'seq': seq,
  'turn': 1,
  'step': 1,
  'callId': callId,
  'isError': error,
  'time': 3,
  'content': [],
  'text': text,
  'errorText': ?(error ? text : null),
  'presentation': ?presentation,
};

Event turnStart([int turn = 1]) => {'type': 'turn.start', 'turn': turn, 'origin': 'user', 'time': 1};

Event turnEnd(String kind, [int turn = 1]) => {
  'type': 'turn.end',
  'turn': turn,
  'time': 9,
  'reason': {'kind': kind},
};

T only<T>(AgentTranscript transcript) => transcript.items.whereType<T>().single;

void main() {
  test('a reply streams as a draft and settles into the durable message', () {
    final transcript = AgentTranscript()
      ..reset([
        turnStart(),
        user(1, 'hi'),
        {'type': 'assistant.attempt.start', 'attemptId': 'a1', 'turn': 1, 'step': 1, 'time': 2},
        {
          'type': 'assistant.delta',
          'attemptId': 'a1',
          'index': 0,
          'time': 2,
          'delta': {'kind': 'text', 'text': 'On it.'},
        },
      ]);
    expect(transcript.running, isTrue);
    final draft = only<AssistantChatItem>(transcript);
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
          {'type': 'reasoning', 'text': ''},
          {'type': 'text', 'text': 'Done.'},
        ],
        'usage': {'input': 10, 'output': 4},
      },
      turnEnd('completed'),
    ]);
    final reply = only<AssistantChatItem>(transcript);
    expect((reply.text, reply.streaming), ('Done.', false));
    final turn = transcript.turns.single;
    expect(turn.endReason?.isCompleted, isTrue);
    expect(turn.usage.output, 4);
    // The opening prompt sits before the turn, not inside it as a steer.
    expect(only<UserChatItem>(transcript).seq, lessThan(turn.startSeq));
    expect(reply.seq, inInclusiveRange(turn.startSeq, turn.endSeq!));
    expect(reply.key, draft.key);
  });

  test('a call keeps its row from streamed arguments to its result', () {
    final transcript = AgentTranscript()
      ..reset([
        turnStart(),
        {'type': 'assistant.attempt.start', 'attemptId': 'a1', 'turn': 1, 'step': 1, 'time': 2},
        {
          'type': 'assistant.delta',
          'attemptId': 'a1',
          'time': 2,
          'delta': {'kind': 'tool-args', 'callId': 't', 'name': 'Bash', 'partialJson': '{"command": "l'},
        },
      ]);
    final key = only<ToolChatItem>(transcript).key;
    transcript.apply([
      call(2, 't', 'Bash', {'command': 'ls'}),
    ]);
    expect(only<ToolChatItem>(transcript).key, key);
    transcript.apply([result(3, 't', text: 'a')]);
    expect(only<ToolChatItem>(transcript).key, key);
  });

  group('tools use DSH names and arguments', () {
    ToolChatItem fold(List<Event> events) => only<ToolChatItem>(AgentTranscript()..reset([turnStart(), ...events]));

    test('Claude Bash is a command with its output', () {
      final tool = fold([
        call(2, 't', 'Bash', {'command': 'ls', 'description': 'List'}),
        result(3, 't', text: 'a\nb', presentation: {'card': 'terminal', 'output': 'a\nb', 'exitCode': 0}),
      ]);
      expect((tool.name, jsonDecode(tool.arguments)['command'], tool.resultText), ('bash', 'ls', 'a\nb'));
    });

    test('Codex shell takes its command from the card title; a failing exit is kept', () {
      final tool = fold([
        call(
          2,
          't',
          'shell',
          {
            'command': ['bash', '-lc', 'make'],
          },
          presentation: {'card': 'terminal', 'title': 'make', 'cwd': '/w'},
        ),
        result(3, 't', presentation: {'card': 'terminal', 'output': 'boom', 'exitCode': 2}),
      ]);
      expect((tool.name, jsonDecode(tool.arguments)['command']), ('bash', 'make'));
      expect(tool.resultText, 'boom\n[exit 2]');
    });

    test('a Codex patch becomes old/new blocks per hunk', () {
      final tool = fold([
        call(
          2,
          't',
          'apply_patch',
          {},
          presentation: {
            'card': 'diff',
            'title': 'a.dart',
            'diffs': [
              {'path': 'a.dart', 'patch': '@@ -1,2 +1,2 @@\n keep\n-old\n+new\n', 'change': 'update'},
            ],
          },
        ),
      ]);
      expect(tool.name, 'edit');
      expect(jsonDecode(tool.arguments)['file_path'], 'a.dart');
      expect((tool.meta! as Map)['diffs'], [
        {'oldText': 'keep\nold', 'newText': 'keep\nnew'},
      ]);
    });

    test('a Claude Read result becomes the numbered read window', () {
      final tool = fold([
        call(2, 't', 'Read', {'file_path': '/w/a.txt'}),
        result(
          3,
          't',
          presentation: {
            'card': 'read',
            'path': '/w/a.txt',
            'content': [
              {'type': 'text', 'text': '     1→first\n     2→second'},
            ],
          },
        ),
      ]);
      expect(tool.name, 'read');
      expect((tool.meta! as Map)['lines'], [
        {'number': 1, 'text': 'first'},
        {'number': 2, 'text': 'second'},
      ]);
    });

    test('ACP diffs ride in structured', () {
      final tool = fold([
        call(2, 't', 'Write file', {}),
        {
          ...result(3, 't'),
          'structured': {
            'diffs': [
              {'path': 'n.txt', 'oldText': null, 'newText': 'hello'},
            ],
          },
        },
      ]);
      expect((tool.meta! as Map)['diffs'], [
        {'newText': 'hello'},
      ]);
    });

    test("Claude's task list is the dock's, not a row", () {
      final transcript = AgentTranscript()
        ..reset([
          turnStart(),
          call(2, 't', 'TaskCreate', {'subject': 'x'}),
          {
            'type': 'todo.write',
            'items': [
              {'content': 'x', 'status': 'pending'},
            ],
          },
        ]);
      expect(transcript.items, isEmpty);
      expect(transcript.todos.single.content, 'x');
    });
  });

  test('a permission waits on its tool row and is declined', () {
    final transcript = AgentTranscript()
      ..reset([
        turnStart(),
        call(2, 't', 'Bash', {'command': 'rm -rf build'}),
        {
          'type': 'permission.request',
          'request': {
            'requestId': 'p1',
            'toolName': 'Bash',
            'callId': 't',
            'options': [
              {'id': 'y', 'kind': 'allow-once'},
              {'id': 'n', 'kind': 'reject'},
            ],
          },
        },
      ]);
    final waiting = only<ToolChatItem>(transcript);
    expect(waiting.status, ToolStatus.awaitingApproval);
    expect(waiting.pendingApproval?.eventId, 'p1');

    transcript.apply([
      {'type': 'permission.settled', 'requestId': 'p1', 'outcome': 'rejected'},
      result(3, 't', text: 'denied', error: true),
    ]);
    final settled = only<ToolChatItem>(transcript);
    expect((settled.status, settled.pendingApproval), (ToolStatus.denied, null));
    expect(transcript.approvals, isEmpty);
  });

  test('a plan review keeps its intent and detail', () {
    final transcript = AgentTranscript()
      ..reset([
        {
          'type': 'question.request',
          'request': {
            'requestId': 'q',
            'questions': [
              {
                'question': 'Ready to code?',
                'detail': '# Plan',
                'options': [
                  {'label': 'Yes'},
                  {'label': 'Keep planning'},
                ],
                'intent': {'kind': 'plan-review', 'approve': 'Yes', 'decline': 'Keep planning'},
              },
            ],
          },
        },
      ]);
    final question = transcript.questions.single.questions.single;
    expect((question.id, question.detail, question.intent?['kind']), ('q0', '# Plan', 'plan-review'));
  });

  test("a subagent's events fill its lane, not the main list", () {
    final transcript = AgentTranscript()
      ..reset([
        turnStart(),
        call(2, 'call1', 'Agent', {'description': 'Explore', 'prompt': 'look'}),
        // Claude names the lane by its call, then reports a separate task id.
        {
          'type': 'subagent.start',
          'agentId': 'task9',
          'parentCallId': 'call1',
          'description': 'Explore',
          'model': 'haiku',
          'background': false,
          'time': 2,
        },
        call(3, 'inner', 'Grep', {'pattern': 'TODO'}, parent: 'call1'),
        {'type': 'subagent.progress', 'agentId': 'task9', 'parentCallId': 'call1', 'lastTool': 'Grep', 'time': 3},
        {
          'type': 'subagent.end',
          'agentId': 'task9',
          'parentCallId': 'call1',
          'status': 'completed',
          'summary': 'found 3',
          'time': 4,
        },
      ]);
    final row = only<ToolChatItem>(transcript);
    expect((row.name, (row.meta! as Map)['subagentId']), ('subagent', 'call1'));
    final lane = transcript.lanes['call1']!;
    expect(
      (lane.agentId, lane.model, lane.lastTool, lane.status, lane.summary),
      ('task9', 'haiku', 'Grep', 'completed', 'found 3'),
    );
    expect(lane.transcript.items.whereType<ToolChatItem>().single.name, 'grep');
  });

  test('a live session names its running turn for a cancel', () {
    final running = AgentLiveSession.fromJson({
      'key': 'codex/s1',
      'instanceId': 'i1',
      'activeTurn': {'turn': 3, 'turnToken': 7},
    });
    expect(running.turn, (instanceId: 'i1', turnToken: 7));
    expect(AgentLiveSession.fromJson({'key': 'codex/s1', 'instanceId': 'i1', 'activeTurn': null}).turn, isNull);
  });

  test('an input the backend claims without a user message is recorded', () {
    final transcript = AgentTranscript()
      ..reset([
        {
          'type': 'pending.changed',
          'items': [],
          'claimed': ['m1'],
        },
      ]);
    expect((transcript.recorded('m1'), transcript.recorded('m2')), (true, false));
  });

  test('a full reset leaves nothing of the previous session', () {
    final transcript = AgentTranscript()
      ..reset([
        {
          'type': 'goal.change',
          'goal': {'objective': 'ship it', 'phase': 'active'},
        },
        {'type': 'context.usage', 'used': 10, 'max': 100},
        {
          'type': 'todo.write',
          'items': [
            {'content': 'a', 'status': 'pending'},
          ],
        },
      ]);
    expect(transcript.contextUsed, 10);
    transcript.reset(const []);
    expect((transcript.goal, transcript.contextUsed, transcript.contextMax, transcript.cost), (null, null, null, null));
    expect(transcript.todos, isEmpty);
  });

  test('compaction, command output and background tasks are kept aside', () {
    final transcript = AgentTranscript()
      ..reset([
        {'type': 'compaction.start', 'trigger': 'manual', 'cancellable': false, 'time': 1},
        {'type': 'compaction.end', 'ok': true, 'preTokens': 9000, 'postTokens': 1200, 'time': 2},
        user(3, 'Summary of the work so far', id: 'k', source: 'compaction'),
        user(4, 'diff --git', id: 'o', source: 'command-output'),
        {
          'type': 'task.start',
          'taskId': 'job',
          'kind': 'shell',
          'description': 'dev server',
          'background': true,
          'time': 5,
        },
        {'type': 'task.output', 'taskId': 'job', 'text': 'listening', 'time': 6},
      ]);
    expect(transcript.items, isEmpty);
    final compaction = transcript.compactions.single;
    expect((compaction.done, compaction.summary, transcript.contextUsed), (true, 'Summary of the work so far', 1200));
    expect(transcript.outputs.single.text, 'diff --git');
    final task = transcript.tasks.single;
    expect((task.live, task.output), (true, 'listening'));
  });

  test('a cancelled turn closes the draft and leaves one notice; keyed notices replace', () {
    final transcript = AgentTranscript()
      ..reset([
        turnStart(),
        {'type': 'assistant.attempt.start', 'attemptId': 'a1', 'turn': 1, 'step': 1, 'time': 2},
        {'type': 'notice', 'level': 'warning', 'text': 'retry 1', 'key': 'retry'},
        {'type': 'notice', 'level': 'warning', 'text': 'retry 2', 'key': 'retry'},
        turnEnd('interrupted'),
      ]);
    final draft = only<AssistantChatItem>(transcript);
    expect((draft.streaming, draft.interrupted), (false, true));
    final notices = transcript.items.whereType<NoticeChatItem>().toList();
    expect(notices.map((n) => (n.kind, n.text)), [('warning', 'retry 2'), ('interrupted', '')]);
    expect(transcript.items.map((i) => i.key).toSet(), hasLength(transcript.items.length));
  });
}
