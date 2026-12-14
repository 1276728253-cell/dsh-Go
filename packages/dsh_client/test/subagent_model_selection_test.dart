import 'dart:convert';
import 'dart:typed_data';

import 'package:dsh_client/dsh_client.dart';
import 'package:test/test.dart';

// Both unary RPC and capability discovery are answered in memory. No socket,
// Host, stream, or model request is opened by these fixtures.
class _CapabilityConnection extends DshConnection {
  _CapabilityConnection() : super(Uri.parse('http://127.0.0.1'));

  int reads = 0;

  @override
  Future<DshHttpResponse> get(
    String path, {
    Map<String, String>? query,
    Map<String, String>? headers,
    Duration? timeout,
    bool followRedirects = true,
    int? maxResponseBytes,
  }) async {
    expect(path, '/dsh-go/v1/companion/auxiliary');
    reads++;
    return DshHttpResponse(
      200,
      'application/json',
      Uint8List.fromList(
        utf8.encode(
          jsonEncode({
            'v': 1,
            'supported': true,
            'instanceId': 'fixture',
            'provider': 'provider',
            'model': 'model-$reads',
            'capability': {
              'noTools': true,
              'physicalDispatch': 'unknown',
              'rawUsage': 'unavailable',
              'maxPhysicalRequests': null,
            },
          }),
        ),
      ),
    );
  }
}

class _ModelCarrier extends DshHttpCarrier {
  _ModelCarrier(this.result) : super(_CapabilityConnection());

  final RpcResult result;
  final List<(String, Map<String, Object?>)> calls = [];
  int get capabilityReads => (connection as _CapabilityConnection).reads;

  @override
  String get kind => 'memory';

  @override
  DshTracer? get tracer => null;

  @override
  Future<RpcResult> call(String endpoint, Map<String, Object?> args, {Duration? timeout}) async {
    calls.add((endpoint, args));
    return result;
  }

  @override
  Future<DshMuxLink> openLink(MuxOptions options) => throw UnsupportedError('unary only');
}

void main() {
  const childId = 'child';
  const parentId = 'parent';

  DshClient childClient(_ModelCarrier carrier, {SubagentMode mode = SubagentMode.continuable}) {
    final client = DshClient.withCarrier(carrier);
    client.routeSubagent(SubagentAddress(parentSessionId: parentId, childSessionId: childId, mode: mode));
    addTearDown(client.close);
    return client;
  }

  test('a routed child selects through the user endpoint with its own identity', () async {
    final carrier = _ModelCarrier(
      const RpcOk({
        'selected': {'provider': 'accepted-provider', 'model': 'normalized', 'reasoningEffort': 'medium'},
      }),
    );
    final client = childClient(carrier);
    final scope = Object();
    final before = await client.readCompanionAuxiliaryCapability(childId, cacheScope: scope);
    expect(await client.readCompanionAuxiliaryCapability(childId, cacheScope: scope), same(before));
    expect(carrier.capabilityReads, 1);

    final result = await client.setModelResult(childId, provider: 'provider', model: 'model', reasoningEffort: 'high');
    final after = await client.readCompanionAuxiliaryCapability(childId, cacheScope: scope);

    expect(carrier.calls, hasLength(1));
    expect(carrier.calls.single.$1, 'subagents/selectModelByUser');
    expect(carrier.calls.single.$2, {
      'request': {'childSessionId': childId, 'provider': 'provider', 'model': 'model', 'reasoningEffort': 'high'},
    });
    expect(result.selected.toJson(), {
      'provider': 'accepted-provider',
      'model': 'normalized',
      'reasoningEffort': 'medium',
    });
    // Child selection does not save the default for ordinary new sessions.
    expect(result.defaultSave, isNull);
    expect(after, isNot(same(before)));
    expect(carrier.capabilityReads, 2);
  });

  test('ordinary selection keeps its request, default receipt, and capability invalidation', () async {
    final carrier = _ModelCarrier(
      const RpcOk({
        'selected': {'provider': 'provider', 'model': 'accepted', 'reasoningEffort': 'high'},
        'defaultSave': {'status': 'saved'},
      }),
    );
    final client = DshClient.withCarrier(carrier);
    addTearDown(client.close);
    final scope = Object();
    final before = await client.readCompanionAuxiliaryCapability('ordinary', cacheScope: scope);
    expect(await client.readCompanionAuxiliaryCapability('ordinary', cacheScope: scope), same(before));
    expect(carrier.capabilityReads, 1);

    final result = await client.setModelResult(
      'ordinary',
      provider: 'provider',
      model: 'model',
      reasoningEffort: 'high',
    );
    final after = await client.readCompanionAuxiliaryCapability('ordinary', cacheScope: scope);

    expect(carrier.calls, hasLength(1));
    expect(carrier.calls.single.$1, 'session/selectModel');
    expect(carrier.calls.single.$2, {
      'request': {'sessionId': 'ordinary', 'provider': 'provider', 'model': 'model', 'reasoningEffort': 'high'},
    });
    expect(result.selected.model, 'accepted');
    expect(result.defaultSave!.status, ModelDefaultSaveStatus.saved);
    expect(after, isNot(same(before)));
    expect(carrier.capabilityReads, 2);
  });

  test('a known child route needs no mode read and omits an unspecified effort', () async {
    final carrier = _ModelCarrier(
      const RpcOk({
        'selected': {'provider': 'provider', 'model': 'model'},
      }),
    );
    final client = childClient(carrier, mode: SubagentMode.unknown);

    await client.setModelResult(childId, provider: 'provider', model: 'model');

    expect(carrier.calls, hasLength(1));
    expect(carrier.calls.single.$1, 'subagents/selectModelByUser');
    expect(carrier.calls.single.$2, {
      'request': {'childSessionId': childId, 'provider': 'provider', 'model': 'model'},
    });
  });

  test('the selection-only API also uses the child endpoint', () async {
    final carrier = _ModelCarrier(
      const RpcOk({
        'selected': {'provider': 'provider', 'model': 'accepted'},
      }),
    );
    final client = childClient(carrier);

    final selected = await client.setModel(childId, provider: 'provider', model: 'model');

    expect(carrier.calls, hasLength(1));
    expect(carrier.calls.single.$1, 'subagents/selectModelByUser');
    expect(selected.model, 'accepted');
  });

  for (final code in ['subagent/model-selection-unconfirmed', 'gateway/invocation-unavailable']) {
    test('a child $code result is preserved without an ordinary-session retry', () async {
      final failure = DshRemoteException(code, 'selection did not produce a confirmed receipt');
      final carrier = _ModelCarrier(RpcError(failure));
      final client = childClient(carrier);

      await expectLater(client.setModelResult(childId, provider: 'provider', model: 'model'), throwsA(same(failure)));

      expect(carrier.calls, hasLength(1));
      expect(carrier.calls.single.$1, 'subagents/selectModelByUser');
    });
  }
}
