// Real REST, WebSockets, Noise and RemoteRpcClient. Only the Host's
// stream-open reply is held; the production RPC deadline remains unchanged.
import 'dart:async';

import 'package:dsh_remote/dsh_remote.dart';
import 'package:test/test.dart';

import 'support/fake_remote.dart';

const _watchdog = Duration(seconds: 5);
const _deadlineWatchdog = Duration(seconds: 22);
const _fastMux = MuxOptions(
  readyTimeout: Duration(seconds: 3),
  retryCaps: [Duration(milliseconds: 30)],
);

class _OpenGate {
  final entered = Completer<FakeHostStream>();
  final reply = Completer<void>();

  Future<void> hold(FakeHostStream stream) {
    entered.complete(stream);
    return reply.future;
  }

  void release() {
    if (!reply.isCompleted) reply.complete();
  }
}

void main() {
  late FakeRemoteServer server;
  late FakeRemoteHost host;
  late RemoteAccount account;
  late DshClient client;
  final gates = <_OpenGate>[];
  final subscriptions = <StreamSubscription<DshEvent>>[];
  final blockers = <MuxStream>[];
  final traces = <DshTraceEntry>[];

  setUp(() async {
    gates.clear();
    subscriptions.clear();
    blockers.clear();
    traces.clear();
    server = await FakeRemoteServer.start();
    host = await FakeRemoteHost.start(server);
    host.handlers['session/list'] = (_) => {
      'ok': true,
      'value': {'items': <Object?>[]},
    };
    account = RemoteAccount(secrets: MemorySecretStore(), serverUrl: server.url);
    await account.loginWithPassword(FakeRemoteServer.account, FakeRemoteServer.password);
    client = await account.connectHost(
      (await account.listHosts()).single,
      muxOptions: _fastMux,
      healthInterval: const Duration(minutes: 1),
      tracer: traces.add,
    );
    expect(client.remoteCarrier!.streamControlTimeout, const Duration(seconds: 15));
  });

  tearDown(() async {
    for (final gate in gates) {
      gate.release();
    }
    try {
      for (final sub in subscriptions) {
        await sub.cancel().timeout(_watchdog);
      }
      for (final blocker in blockers) {
        await blocker.cancel().timeout(_watchdog);
      }
      // Drain the live ordered connection before inspecting protocol errors.
      await client.listSessions().timeout(_watchdog);
    } finally {
      await account.close();
      await host.close();
      await server.close();
    }
    expect(server.protocolErrors, isEmpty);
  });

  _OpenGate newGate() {
    final gate = _OpenGate();
    gates.add(gate);
    return gate;
  }

  List<Map<String, Object?>> followOpens() => [
    for (final params in host.openedStreamParams)
      if (params['endpoint'] == 'session/follow') params,
  ];

  void expectSameConnection(
    RemoteHostSession? session,
    FakeHostConnection connection,
    MuxGeneration? generation,
  ) {
    expect(client.remoteCarrier!.session, same(session));
    expect(host.connections.values.single, same(connection));
    expect(client.mux.generation, same(generation));
    expect(client.mux.state, DshConnectionState.connected);
    expect(host.handshakes, hasLength(1));
    expect(host.calls.where((call) => call.$1 == 'session/prompt'), isEmpty);
  }

  test('follow reopens after its real open deadline and ignores a late old reply', () async {
    final session = client.remoteCarrier!.session;
    final connection = host.connections.values.single;
    final generation = client.mux.generation;
    final gate = newGate();
    final lateReplySent = Completer<void>();
    FakeHostStream? delayed;
    host.beforeStreamOpenResponse = (stream) async {
      if (stream.endpoint == 'session/follow' && delayed == null) {
        delayed = stream;
        await gate.hold(stream);
      }
    };
    host.onOpen = (stream) {
      if (identical(stream, delayed)) {
        // The fixture invokes onOpen only after queuing the encrypted ack.
        if (!lateReplySent.isCompleted) lateReplySent.complete();
        return;
      }
      stream.push(followSnapshot('session-1'));
    };

    final events = <DshEvent>[];
    final errors = <Object>[];
    final firstSnapshot = Completer<SessionSnapshotEvent>();
    final liveRecord = Completer<SessionLogEvent>();
    firstSnapshot.future.ignore();
    liveRecord.future.ignore();
    final sub = client.watch('session-1', options: const WatchOptions(includeSyncEvents: true)).listen(
      (event) {
        events.add(event);
        if (event is SessionSnapshotEvent && !firstSnapshot.isCompleted) firstSnapshot.complete(event);
        if (event is SessionLogEvent && !liveRecord.isCompleted) liveRecord.complete(event);
      },
      onError: (Object error, StackTrace stack) {
        errors.add(error);
        if (!firstSnapshot.isCompleted) firstSnapshot.completeError(error, stack);
      },
      onDone: () {
        if (!firstSnapshot.isCompleted) firstSnapshot.completeError(StateError('watch ended before a snapshot'));
      },
    );
    subscriptions.add(sub);
    final first = await gate.entered.future.timeout(_watchdog);
    expect(first.closed, isFalse);

    // No fake clock or fabricated exception: RemoteRpcClient's 15-second
    // Timer must retire this open. The old mapping ends the watch here.
    await firstSnapshot.future.timeout(_deadlineWatchdog);
    final opens = followOpens();
    expect(opens, hasLength(2));
    expect(opens.first['streamId'], first.streamId);
    expect(opens.last['streamId'], isNot(first.streamId));
    final live = connection.streams.values.singleWhere((stream) => stream.endpoint == 'session/follow');
    expect(live.streamId, opens.last['streamId']);
    expect(first.closed, isTrue);
    expect(connection.streams.containsKey(first.streamId), isFalse);
    expect(host.rpcMethods.where((method) => method == 'harness.remote.stream.close'), hasLength(1));

    final failure = traces.singleWhere((entry) {
      final data = entry.data;
      return entry.direction == 'in' &&
          entry.channel == 'mux' &&
          data is Map &&
          data['type'] == 'error' &&
          data['streamId'] == first.streamId;
    });
    final error = (failure.data! as Map)['error']! as Map;
    expect(error['code'], 'RPC_TIMEOUT');
    expect((error['details']! as Map)['retryable'], isTrue);
    expectSameConnection(session, connection, generation);

    gate.release();
    await lateReplySent.future.timeout(_watchdog);
    // A queued old frame is sent over the same real Noise/WebSocket channel.
    // FakeHostStream.push would suppress a closed stream before reaching it.
    connection.event('harness.remote.frame', {
      'streamId': first.streamId,
      'hasValue': true,
      'value': followSnapshot('session-1', cursor: 7),
    });
    // onOpen ran after the old ack was queued; this later real reply is the
    // receive barrier, not merely the completion of the gate's Future.
    await client.listSessions().timeout(_watchdog);
    expect(events.whereType<SessionSnapshotEvent>(), hasLength(1));
    expect(first.closed, isTrue);
    expect(connection.streams.containsKey(first.streamId), isFalse);
    expect(followOpens(), hasLength(2));

    live.push(logRecord(0, 'turn/start', {'turn': 1}));
    expect((await liveRecord.future.timeout(_watchdog)).seq, 0);
    expect(errors, isEmpty);
    expectSameConnection(session, connection, generation);
  }, timeout: const Timeout(Duration(seconds: 40)));

  test('cancelling a pending open ignores its later ack without another follow', () async {
    final session = client.remoteCarrier!.session;
    final connection = host.connections.values.single;
    final generation = client.mux.generation;
    final gate = newGate();
    final lateReplySent = Completer<void>();
    host.beforeStreamOpenResponse = (stream) async {
      if (stream.endpoint == 'session/follow') await gate.hold(stream);
    };
    host.onOpen = (_) {
      if (!lateReplySent.isCompleted) lateReplySent.complete();
    };
    final events = <DshEvent>[];
    final errors = <Object>[];
    final sub = client.watch('cancelled').listen(events.add, onError: errors.add);
    subscriptions.add(sub);
    final first = await gate.entered.future.timeout(_watchdog);

    await sub.cancel().timeout(_watchdog);
    await client.listSessions().timeout(_watchdog);
    expect(first.closed, isTrue);
    expect(connection.streams.containsKey(first.streamId), isFalse);

    // Late relative to explicit cancellation, not a second deadline test.
    gate.release();
    await lateReplySent.future.timeout(_watchdog);
    connection.event('harness.remote.frame', {
      'streamId': first.streamId,
      'hasValue': true,
      'value': followSnapshot('cancelled'),
    });
    await client.listSessions().timeout(_watchdog);
    expect(followOpens(), hasLength(1));
    expect(events, isEmpty);
    expect(errors, isEmpty);
    expectSameConnection(session, connection, generation);
  });

  test('a Host open refusal with retryable false ends the watch once', () async {
    final session = client.remoteCarrier!.session;
    final connection = host.connections.values.single;
    final generation = client.mux.generation;
    final occupied = Completer<void>();
    var accepted = 0;
    host.onOpen = (stream) {
      if (stream.endpoint == 'terminal/follow' && ++accepted == 15) occupied.complete();
    };
    // Use the fixture's existing 16-slot policy ($events plus 15 streams)
    // to produce a real rpc.error; do not inject DshRemoteException.
    for (var index = 0; index < 15; index++) {
      blockers.add(client.mux.open('terminal/follow', {
        'request': {'terminalId': 'occupied-$index'},
      }));
    }
    await occupied.future.timeout(_watchdog);
    expect(connection.streams, hasLength(16));

    await expectLater(
      client.watch('refused').drain<void>().timeout(_watchdog),
      throwsA(isA<DshRemoteException>()
          .having((error) => error.code, 'code', 'RATE_LIMITED')
          .having((error) => error.details['retryable'], 'retryable', isNot(true))),
    );
    await client.listSessions().timeout(_watchdog);
    expect(followOpens(), hasLength(1));
    expect(connection.streams, hasLength(16));
    expectSameConnection(session, connection, generation);
  });
}
