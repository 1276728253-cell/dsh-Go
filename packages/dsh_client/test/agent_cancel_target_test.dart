// Explicit observed cancellation targets; no agent process or network.
// dart test test/agent_cancel_target_test.dart
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_client/dsh_client.dart';
import 'package:test/test.dart';

class _Socket extends StreamView<dynamic> implements WebSocket {
  _Socket() : this._(StreamController<dynamic>(sync: true));
  _Socket._(this.incoming) : super(incoming.stream);

  final StreamController<dynamic> incoming;
  final sent = <Map<String, Object?>>[];
  void Function(Map<String, Object?>)? onRequest;
  Future<void>? _closing;

  @override
  void add(dynamic data) {
    final request = jsonDecode(data as String) as Map<String, Object?>;
    sent.add(request);
    onRequest?.call(request);
  }

  void push(Map<String, Object?> message) => incoming.add(jsonEncode(message));

  void reply(Map<String, Object?> request, Object? result) => push({'id': request['id'], 'ok': true, 'result': result});

  @override
  Future<void> close([int? code, String? reason]) => _closing ??= incoming.close();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Map<String, Object?> observation(String instance, int token) => {
  'key': 'codex/s1',
  'backendId': 'codex',
  'sessionId': 's1',
  'cwd': '/w',
  'status': 'running',
  'instanceId': instance,
  'activeTurn': {'turn': 1, 'turnToken': token},
};

Map<String, Object?> targetJson(AgentTurnTarget target) => {
  'instanceId': target.instanceId,
  'turnToken': target.turnToken,
};

Map<String, Object?> receipt(AgentTurnTarget target, String outcome) => {
  'cancelId': 'cancel-1',
  'target': targetJson(target),
  'outcome': outcome,
};

void main() {
  test('a target comes from one complete observation, never the display turn number', () {
    final attachment = AgentAttachment.fromJson(observation('instance-a', 7));
    final target = attachment.session.turn!;
    expect(attachment.session.turn!.instanceId, 'instance-a');
    expect(targetJson(target), {'instanceId': 'instance-a', 'turnToken': 7});
    expect(AgentBackendsSnapshot.fromJson({'live': [observation('instance-a', 7)]}).live.single.turn, target);
    final nextInstance = AgentLiveSession.fromJson(observation('instance-b', 7));
    expect(nextInstance.turn, isNot(target));
    final nextTurn = AgentLiveSession.fromJson(observation('instance-a', 8));
    expect(nextTurn.turn, isNot(target));
    final idle = AgentLiveSession.fromJson({...observation('instance-a', 7), 'activeTurn': null});
    expect(idle.turn, isNull);
  });

  test('missing or invalid observation fields never manufacture a cancellation target', () {
    for (final value in <Object?>[null, 0, -1, 1.5, 9007199254740992, '1']) {
      final view = AgentLiveSession.fromJson({
        ...observation('instance-a', 1),
        'activeTurn': {'turn': 1, 'turnToken': value},
      });
      expect(view.turn, isNull, reason: 'turnToken=$value');
    }
    for (final instance in <Object?>[null, '', List.filled(129, 'x').join(), 1]) {
      expect(AgentLiveSession.fromJson({...observation('instance-a', 1), 'instanceId': instance}).turn, isNull);
    }
    expect(AgentLiveSession.fromJson({'key': 'codex/s1', 'status': 'running'}).turn, isNull);
  });

  test('cancel without a turn fails locally without opening a connection', () async {
    var connects = 0;
    final channel = AgentChannel(() {
      connects++;
      return Future.error(StateError('must not connect'));
    });
    addTearDown(channel.dispose);
    // Keep the existing App callback's Future<void> signature valid.
    final Future<void> Function() oldCaller = () => channel.cancel('codex/s1');
    await expectLater(oldCaller(), throwsA(isA<DshRemoteException>().having((e) => e.code, 'code', 'agent-backends/cancel-target-required')));
    expect(connects, 0);
  });

  test('new event envelopes retain their target but cannot replace an explicit older intent', () async {
    final socket = _Socket();
    final channel = AgentChannel(() async => socket);
    addTearDown(channel.dispose);
    final pushes = <AgentChannelPush>[];
    final newer = Completer<AgentEventsPush>();
    final subscription = channel.pushes.listen((event) {
      pushes.add(event);
      if (event is AgentEventsPush && !newer.isCompleted) newer.complete(event);
    });
    addTearDown(subscription.cancel);
    socket.onRequest = (request) {
      if (request['op'] == 'attach') socket.reply(request, observation('instance-a', 7));
      if (request['op'] == 'cancel') socket.reply(request, receipt((instanceId: 'instance-a', turnToken: 7), 'confirmed'));
    };
    final original = (await channel.attach('codex/s1')).session.turn!;
    socket.push({'op': 'events', ...observation('instance-b', 8), 'events': [{'type': 'turn.start', 'turn': 1}]});
    final current = await newer.future;
    expect(current.turn!.instanceId, 'instance-b');
    expect(current.turn!.turnToken, 8);
    expect(targetJson(current.turn!), {'instanceId': 'instance-b', 'turnToken': 8});
    final result = await channel.cancelTarget('codex/s1', turn: original);
    expect(socket.sent.last['target'], targetJson(original));
    expect(socket.sent.where((frame) => frame['op'] == 'cancel'), hasLength(1));
    expect(result.target, original);
    expect(result.outcome, 'confirmed');
    expect(pushes.whereType<AgentEventsPush>().expand((push) => push.events).where((event) => event['type'] == 'turn.end'), isEmpty);
  });

  test('receipt outcomes preserve queue uncertainty and explicit target identity', () {
    final target = (instanceId: 'instance-a', turnToken: 1);
    for (final outcome in ['confirmed', 'skipped', 'unknown', 'failed']) {
      final result = AgentCancelReceipt.fromJson(receipt(target, outcome));
      expect(result.outcome, outcome);
      expect(result.target, target);
      expect(result.stillQueued, isNull);
    }
    expect(AgentCancelReceipt.fromJson({...receipt(target, 'confirmed'), 'stillQueued': <String>[]}).stillQueued, isEmpty);
    final unknown = AgentCancelReceipt.fromJson({
      ...receipt(target, 'unknown'),
      'error': {'code': 'cancel-result-unknown', 'message': 'no receipt'},
    });
    expect(unknown.error?['code'], 'cancel-result-unknown');
  });

  for (final outcome in ['unknown', 'failed']) {
    test('the void wrapper reports $outcome with the original receipt', () async {
      final socket = _Socket();
      final channel = AgentChannel(() async => socket);
      addTearDown(channel.dispose);
      final target = (instanceId: 'instance-a', turnToken: 1);
      socket.onRequest = (request) => socket.reply(request, {
        ...receipt(target, outcome), 'stillQueued': ['covered-input'],
      });
      await expectLater(
        channel.cancel('codex/s1', turn: target),
        throwsA(isA<DshRemoteException>()
            .having((e) => e.code, 'code', outcome == 'unknown'
                ? 'agent-backends/cancel-result-unknown' : 'agent-backends/cancel-failed')
            .having((e) => e.details['outcome'], 'outcome', outcome)
            .having((e) => e.details['stillQueued'], 'queue', ['covered-input'])),
      );
      expect(socket.sent, hasLength(1));
    });
  }

  test('connecting later cannot change the captured target when its source JSON changes', () async {
    final socket = _Socket();
    final connected = Completer<WebSocket>();
    final channel = AgentChannel(() => connected.future);
    addTearDown(channel.dispose);
    final raw = observation('instance-a', 7);
    final target = AgentLiveSession.fromJson(raw).turn!;
    socket.onRequest = (request) => socket.reply(request, receipt(target, 'confirmed'));
    final result = channel.cancelTarget('codex/s1', turn: target);
    raw['instanceId'] = 'instance-b';
    (raw['activeTurn'] as Map<String, Object?>)['turnToken'] = 8;
    expect(socket.sent, isEmpty);
    connected.complete(socket);
    expect((await result).target, target);
    expect(socket.sent.single['target'], {'instanceId': 'instance-a', 'turnToken': 7});
  });

  test('a receipt for another target is a protocol failure, never a retargeted success', () async {
    final socket = _Socket();
    final channel = AgentChannel(() async => socket);
    addTearDown(channel.dispose);
    socket.onRequest = (request) => socket.reply(request, receipt((instanceId: 'instance-b', turnToken: 1), 'confirmed'));
    await expectLater(
      channel.cancelTarget('codex/s1', turn: (instanceId: 'instance-a', turnToken: 1)),
      throwsA(isA<DshProtocolException>()),
    );
    expect(socket.sent, hasLength(1));
  });

  test('a lost cancellation is not resent by the next attach', () async {
    final first = _Socket(), second = _Socket();
    var connects = 0;
    final channel = AgentChannel(() async => connects++ == 0 ? first : second);
    addTearDown(channel.dispose);
    first.onRequest = (_) => scheduleMicrotask(() => unawaited(first.close()));
    second.onRequest = (request) => second.reply(request, observation('instance-b', 1));
    await expectLater(
      channel.cancelTarget('codex/s1', turn: (instanceId: 'instance-a', turnToken: 1)),
      throwsA(isA<DshTransportException>()),
    );
    await channel.attach('codex/s1');
    expect(first.sent.map((frame) => frame['op']), ['cancel']);
    expect(second.sent.map((frame) => frame['op']), ['attach']);
  });

  test('invalid explicit turn records and causes fail before a connection opens', () async {
    var connects = 0;
    final channel = AgentChannel(() {
      connects++;
      return Future.error(StateError('must not connect'));
    });
    addTearDown(channel.dispose);
    for (final turn in <AgentTurnTarget>[
      (instanceId: '', turnToken: 1),
      (instanceId: 'instance-a', turnToken: 0),
      (instanceId: 'instance-a', turnToken: 9007199254740992),
    ]) {
      await expectLater(channel.cancelTarget('codex/s1', turn: turn), throwsArgumentError);
    }
    await expectLater(
      channel.cancelTarget('codex/s1', turn: (instanceId: 'instance-a', turnToken: 1), cause: 'other'),
      throwsArgumentError,
    );
    expect(connects, 0);
  });

  test('malformed receipts never become a successful cancellation result', () {
    final valid = receipt((instanceId: 'instance-a', turnToken: 1), 'confirmed');
    for (final invalid in <Map<String, Object?>>[
      {...valid, 'cancelId': ''},
      {...valid, 'outcome': 'ended'},
      {...valid, 'target': {'instanceId': 'instance-a', 'turnToken': 0}},
      {...valid, 'stillQueued': [1]},
    ]) {
      expect(() => AgentCancelReceipt.fromJson(invalid), throwsA(isA<DshProtocolException>()));
    }
  });
}
