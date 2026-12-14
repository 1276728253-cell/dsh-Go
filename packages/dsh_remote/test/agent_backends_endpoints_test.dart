import 'dart:async';

import 'package:dsh_remote/dsh_remote.dart';
import 'package:test/test.dart';

const _call = 'agentBackends/call';
const _watch = 'agentBackends/watch';
const _key = 'codex/live';

void main() {
  test('existing client API lists, opens, receives events and submits through the Remote carrier', () async {
    final f = _Fixture();
    expect(f.client.canReachAgentBackends, isTrue);
    expect((await f.client.agentBackends()).backends.single.id, 'codex');
    expect((await f.client.agentBackendSessions('codex')).single.id, 'saved');
    final pushes = <AgentChannelPush>[];
    final sub = f.channel.pushes.listen(pushes.add);
    addTearDown(sub.cancel);
    f.host.afterOpen = () => f.host.log.add({'type': 'notice', 'text': 'between open and watch'});
    final opened = await f.channel.create('codex', cwd: '/work');
    expect(opened.session.key, _key);
    expect(opened.events.last['text'], 'between open and watch');
    expect(f.host.opens, 1);
    final receipt = await f.channel.submit(_key, 'once', clientMessageId: 'input-1');
    expect(receipt.accepted, isTrue);
    await _turn();
    expect(pushes.whereType<AgentEventsPush>().single.events.single['id'], 'input-1');
    expect(f.host.submissions, 1);
    expect(f.rpcs.single.requests.where((request) => request.$1 == 'harness.remote.call')
        .map((request) => ((request.$2['payload'] as Map)['args'] as Map)['request'])
        .whereType<Map>().map((request) => request['op']), ['list', 'sessions', 'open', 'submit']);
    await f.channel.detach(_key);
    expect(f.rpcs.single.closedStreams, hasLength(1));
    expect(f.host.closes, 0);
  });

  test('a lost link is followed by explicit attach of the same session, without reopening or resubmitting', () async {
    final f = _Fixture();
    await f.channel.create('codex', cwd: '/work');
    await f.channel.submit(_key, 'once', clientMessageId: 'input-1');
    final down = f.channel.pushes.firstWhere((push) => push is AgentChannelDown);
    final next = f.client.mux.generations.firstWhere((generation) => generation.number > 1);
    await f.rpcs.single.drop();
    await down.timeout(const Duration(seconds: 2));
    await next.timeout(const Duration(seconds: 2));
    final again = await f.channel.attach(_key);
    expect(again.events.where((event) => event['type'] == 'user.message').single['id'], 'input-1');
    expect(f.host.opens, 1);
    expect(f.host.submissions, 1);
    expect(f.rpcs, hasLength(2));
    expect(f.rpcs.last.requests.where((request) => request.$1 == 'harness.remote.call'), isEmpty);
    expect(f.rpcs.last.watches.values.single, _key);
  });

  test('disposing one channel only detaches its watches, and another channel keeps receiving', () async {
    final f = _Fixture();
    final other = f.client.openAgentChannel();
    addTearDown(other.dispose);
    await f.channel.create('codex', cwd: '/work');
    await other.attach(_key);
    final seen = other.pushes.where((push) => push is AgentEventsPush).first;
    await f.channel.dispose();
    await other.submit(_key, 'other observer', clientMessageId: 'other');
    expect((await seen as AgentEventsPush).events.single['id'], 'other');
    expect(f.host.closes, 0);
    expect(f.rpcs.single.watches, hasLength(1));
  });

  test('an external Host allowlist refusal is preserved with no alternate endpoint', () async {
    final f = _Fixture(allowed: false);
    await expectLater(f.client.agentBackends(), throwsA(isA<DshRemoteException>()
        .having((error) => error.code, 'code', 'METHOD_NOT_ALLOWED')));
    expect(f.host.calls, isEmpty);
    expect(f.rpcs.single.requests.map((request) => request.$1), ['harness.remote.call']);
    expect(f.rpcs.single.requests.single.$2['endpoint'], _call);
  });

  for (final transfer in [false, true]) {
    test('a submit response over the limit never repeats dispatch: transfer=$transfer', () async {
      final f = _Fixture(transfer: transfer);
      await f.channel.create('codex', cwd: '/work');
      f.host.failure = const RemoteRpcException('RESPONSE_TOO_LARGE', 'result exceeded the Host limit after dispatch');
      await expectLater(f.channel.submit(_key, 'once', clientMessageId: 'input-1'), throwsA(isA<DshRemoteException>()
          .having((error) => error.code, 'code', 'RESPONSE_TOO_LARGE')));
      expect(f.host.submissions, 1);
      expect(f.rpcs.single.requests.any((request) => request.$1.startsWith('harness.remote.transfer.')), isFalse);
    });
  }

  for (final code in ['RPC_TIMEOUT', 'TRANSPORT_CLOSED']) {
    test('a local $code leaves submit unknown and dispatches only once', () async {
      final f = _Fixture();
      await f.channel.create('codex', cwd: '/work');
      f.host.failure = RemoteRpcException(code, 'outcome unknown', isLocal: true);
      await expectLater(f.channel.submit(_key, 'once', clientMessageId: 'input-1'), throwsA(isA<DshTransportException>()));
      expect(f.host.submissions, 1);
      expect(f.host.calls.where((request) => request['op'] == 'submit'), hasLength(1));
    });
  }

  test('watch is stream-only and call cannot be opened as a stream', () async {
    final f = _Fixture();
    final result = await f.client.rpc.callResult(_watch, const {'request': {'key': _key}});
    expect(result, isA<RpcError>().having((result) => result.error.code, 'code', 'METHOD_NOT_ALLOWED'));
    expect(f.rpcs, isEmpty);
    await expectLater(f.client.mux.open(_call, const {'request': {'op': 'list'}}).items.drain<void>(),
        throwsA(isA<DshRemoteException>().having((error) => error.code, 'code', 'METHOD_NOT_ALLOWED')));
    expect(f.rpcs.single.requests.where((request) => request.$2['endpoint'] == _call), isEmpty);
  });

  test('malformed initial watch data cannot be mistaken for an attached snapshot', () async {
    final f = _Fixture();
    f.host.badSnapshot = true;
    await expectLater(f.channel.attach(_key), throwsA(isA<DshProtocolException>()));
    expect(f.rpcs.single.watches, isEmpty);
    expect(f.host.opens, 0);
    expect(f.host.submissions, 0);
  });
}

Future<void> _turn() => Future<void>.delayed(Duration.zero);

class _Fixture {
  _Fixture({bool allowed = true, bool transfer = false}) {
    final carrier = RemoteTunnelCarrier(hostId: 'one-host', open: (_) async {
      final rpc = _Rpc(host, allowed: allowed);
      rpcs.add(rpc);
      return RemoteHostSession(rpc: rpc, capabilities: [if (transfer) 'harness.remote.transfer.v1'],
          harnessVersion: '0.3.0-rc.1');
    });
    client = DshClient.withCarrier(carrier, muxOptions: const MuxOptions(
        readyTimeout: Duration(seconds: 2), retryCaps: [Duration(milliseconds: 1)]));
    channel = client.openAgentChannel();
    addTearDown(() async { await channel.dispose(); await client.close(); });
  }

  final host = _Host();
  final rpcs = <_Rpc>[];
  late final DshClient client;
  late final AgentChannel channel;
}

// A protocol-level Host sink. Real Gateway integration is in the Node engine
// fixture; this measures the actual Dart carrier and public AgentChannel.
class _Host {
  final calls = <Map<String, Object?>>[];
  final log = <Map<String, Object?>>[{'type': 'session.ready', 'sessionId': 'live'}];
  var opens = 0;
  var submissions = 0;
  var closes = 0;
  var badSnapshot = false;
  void Function()? afterOpen;
  RemoteRpcException? failure;

  Map<String, Object?> snapshot() => {
    'key': _key, 'backendId': 'codex', 'sessionId': 'live', 'cwd': '/work', 'status': 'idle',
    'capabilities': <String, Object?>{}, 'events': List<Map<String, Object?>>.of(log),
  };
}

class _Rpc implements RemoteRpcClient {
  _Rpc(this.host, {required this.allowed});
  final _Host host;
  final bool allowed;
  final requests = <(String, Map<String, Object?>)>[];
  final watches = <String, String>{};
  final closedStreams = <String>[];
  final _done = Completer<SecureChannelClosed>();
  final _events = StreamController<RemoteEvent>.broadcast(sync: true);
  @override Future<SecureChannelClosed> get done => _done.future;
  @override Stream<RemoteEvent> get events => _events.stream;
  @override bool get isClosed => _done.isCompleted;

  void _item(String id, Object? value) => _events.add(RemoteEvent('harness.remote.frame',
      {'streamId': id, 'hasValue': true, 'value': value}));

  @override
  Future<Object?> call(String method, Object? params, {Duration? timeout}) async {
    final p = (params! as Map).cast<String, Object?>();
    requests.add((method, p));
    if (method == 'harness.remote.stream.close') {
      final id = p['streamId']! as String;
      closedStreams.add(id); watches.remove(id); return null;
    }
    if (method == 'harness.remote.stream.open') {
      final id = p['streamId']! as String;
      if (p['endpoint'] == r'$events') {
        _item(id, {'type': 'ready', 'clientId': 'client', 'host': {'home': '/home/host'}});
      } else {
        expect(p['endpoint'], _watch);
        final request = (((p['payload'] as Map)['args'] as Map)['request'] as Map);
        watches[id] = request['key']! as String;
        _item(id, host.badSnapshot ? {'op': 'events', 'key': _key, 'events': []} : {'op': 'attached', ...host.snapshot()});
      }
      return null;
    }
    expect(method, 'harness.remote.call');
    expect(p['endpoint'], _call);
    if (!allowed) throw const RemoteRpcException('METHOD_NOT_ALLOWED', 'This Host does not expose the endpoint.');
    final request = (((p['payload'] as Map)['args'] as Map)['request'] as Map).cast<String, Object?>();
    host.calls.add(request);
    final Object? result;
    switch (request['op']) {
      case 'list':
        result = {'backends': [{'id': 'codex', 'label': 'Codex', 'installed': true}], 'live': []};
      case 'sessions':
        result = {'sessions': [{'id': 'saved', 'title': 'Saved', 'cwd': '/work'}]};
      case 'open':
        host.opens++; result = host.snapshot(); host.afterOpen?.call();
      case 'submit':
        host.submissions++;
        final input = request['input']! as Map;
        final event = <String, Object?>{'type': 'user.message', 'id': input['clientMessageId'], 'text': input['text'], 'source': 'user'};
        host.log.add(event);
        for (final id in watches.keys.toList()) { _item(id, {'op': 'events', 'key': _key, 'events': [event]}); }
        result = {'accepted': true};
      case 'close':
        host.closes++; result = <String, Object?>{};
      default:
        throw StateError('unexpected command ${request['op']}');
    }
    if (host.failure case final failure?) throw failure;
    return {'ok': true, 'value': {'ok': true, 'result': result}};
  }

  Future<void> drop() async {
    if (isClosed) return;
    _done.complete(const SecureChannelClosed('TRANSPORT_CLOSED', 'test link lost', retryable: true));
    await _events.close();
  }
  @override Future<void> close() async {
    if (isClosed) return;
    _done.complete(const SecureChannelClosed('CLIENT_CLOSED', 'test finished', retryable: false));
    await _events.close();
  }
  @override dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
