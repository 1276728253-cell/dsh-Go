import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:dsh_remote/src/carrier/tunnel_carrier.dart';
import 'package:dsh_remote/src/channel/rpc_client.dart';
import 'package:dsh_remote/src/channel/secure_channel.dart';
import 'package:test/test.dart';

const _endpoint = 'subagents/selectModelByUser';
const _child = 'child-session';
const _args = {
  'request': {'childSessionId': _child, 'provider': 'provider', 'model': 'model', 'reasoningEffort': 'high'},
};

DshClient _client(_Rpc peer) {
  final carrier = RemoteTunnelCarrier(
    hostId: 'fixture-host',
    open: (_) async =>
        RemoteHostSession(rpc: peer, capabilities: ['harness.remote.transfer.v1'], harnessVersion: '0.3.0-rc.1'),
  );
  final client = DshClient.withCarrier(carrier);
  client.routeSubagent(
    const SubagentAddress(parentSessionId: 'parent-session', childSessionId: _child, mode: SubagentMode.continuable),
  );
  addTearDown(client.close);
  return client;
}

Future<ModelSelectionResult> _select(DshClient client) =>
    client.setModelResult(_child, provider: 'provider', model: 'model', reasoningEffort: 'high');

void _expectOneSelection(_Rpc peer) {
  expect(peer.executions, 1);
  expect(peer.calls, hasLength(1));
  expect(peer.calls.single.$1, 'harness.remote.call');
  expect(peer.calls.single.$2, {
    'endpoint': _endpoint,
    'payload': {'args': _args},
  });
}

void main() {
  test('a routed child model choice reaches the Remote peer with its original arguments', () async {
    final peer = _Rpc(
      response: const {
        'ok': true,
        'value': {
          'selected': {'provider': 'provider', 'model': 'accepted', 'reasoningEffort': 'medium'},
        },
      },
    );

    final result = await _select(_client(peer));

    expect(result.selected.toJson(), {'provider': 'provider', 'model': 'accepted', 'reasoningEffort': 'medium'});
    expect(result.defaultSave, isNull);
    _expectOneSelection(peer);
  });

  test('an unconfirmed child selection keeps its error without a second operation', () async {
    final peer = _Rpc(
      response: const {
        'ok': false,
        'error': {
          'code': 'subagent/model-selection-unconfirmed',
          'message': 'selection persistence is unconfirmed',
          'details': {'childSessionId': _child},
        },
      },
    );

    await expectLater(
      _select(_client(peer)),
      throwsA(
        isA<DshRemoteException>()
            .having((error) => error.code, 'code', 'subagent/model-selection-unconfirmed')
            .having((error) => error.message, 'message', 'selection persistence is unconfirmed')
            .having((error) => error.details, 'details', {'childSessionId': _child}),
      ),
    );

    _expectOneSelection(peer);
  });

  test('a large response report never transfers and replays a model selection', () async {
    final peer = _Rpc(
      failure: const RemoteRpcException('RESPONSE_TOO_LARGE', 'selection receipt exceeds the peer response limit'),
    );

    await expectLater(
      _select(_client(peer)),
      throwsA(isA<DshRemoteException>().having((error) => error.code, 'code', 'RESPONSE_TOO_LARGE')),
    );

    _expectOneSelection(peer);
  });
}

/// The real carrier starts at its already-authenticated session boundary.
/// This peer only records ordinary unary calls; no channel or socket is created.
class _Rpc implements RemoteRpcClient {
  _Rpc({this.response, this.failure});

  final Object? response;
  final RemoteRpcException? failure;
  final calls = <(String, Map<String, Object?>)>[];
  final _done = Completer<SecureChannelClosed>();
  final _events = StreamController<RemoteEvent>.broadcast();
  var executions = 0;

  @override
  Future<SecureChannelClosed> get done => _done.future;
  @override
  Stream<RemoteEvent> get events => _events.stream;
  @override
  bool get isClosed => _done.isCompleted;

  @override
  Future<Object?> call(String method, Object? params, {Duration? timeout}) async {
    final request = params! as Map<String, Object?>;
    calls.add((method, request));
    expect(method, 'harness.remote.call');
    executions++;
    if (failure case final error?) throw error;
    return response;
  }

  @override
  Future<void> close() async {
    if (isClosed) return;
    _done.complete(const SecureChannelClosed('CLIENT_CLOSED', 'test finished', retryable: false));
    await _events.close();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
