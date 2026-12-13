import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:test/test.dart';

import 'support/fake_dsh.dart';

// Hold the first mutation before HTTP hand-off. Independent HTTP requests may
// arrive in another order; the Host's credential queue only orders arrivals.
class _HeldWriteConnection extends DshConnection {
  _HeldWriteConnection(super.baseUri);

  final firstHeld = Completer<void>();
  final releaseFirst = Completer<void>();
  int mutations = 0;

  @override
  Future<DshHttpResponse> postJson(String path, Object? body, {Duration? timeout}) async {
    if ((path == '/api/credentials/set' || path == '/api/credentials/unset') && ++mutations == 1) {
      firstHeld.complete();
      await releaseFirst.future;
    }
    return super.postJson(path, body, timeout: timeout);
  }

  void release() {
    if (!releaseFirst.isCompleted) releaseFirst.complete();
  }
}

void main() {
  late FakeDsh host;
  late Map<String, String> stored;

  setUp(() async {
    host = await FakeDsh.start();
    stored = {};
    host.handlers['credentials/set'] = (args) {
      stored[args['ref']! as String] = args['value']! as String;
      return {'ok': true};
    };
    host.handlers['credentials/unset'] = (args) {
      stored.remove(args['ref']);
      return {'ok': true};
    };
  });
  tearDown(() => host.close());

  Future<(DshClient, _HeldWriteConnection)> connect() async {
    final connection = _HeldWriteConnection(host.baseUri);
    final client = DshClient(connection);
    addTearDown(() async {
      connection.release();
      await client.close();
    });
    // This is the isolated loopback fixture, using only its synthetic token.
    await connection.login(FakeDsh.token);
    return (client, connection);
  }

  for (final scenario in ['replace', 'clear', 'set after clear']) {
    test('later $scenario wins when an earlier credential request is delayed', () async {
      final (client, connection) = await connect();
      const ref = 'DEEPSEEK_API_KEY';
      stored[ref] = 'synthetic-stored';
      final first = scenario == 'set after clear'
          ? client.clearProviderKey()
          : client.setProviderKey('synthetic-first');
      await connection.firstHeld.future;
      final later = scenario == 'clear' ? client.clearProviderKey() : client.setProviderKey('synthetic-latest');
      // Let microtask-only dispatch reach the transport before choosing the
      // ingress order; merely deferring a call must not satisfy this test.
      await Future<void>(() {});

      // If the later call was handed to the transport, let that ordinary HTTP
      // request finish first. A serialized caller has no such request to wait
      // for, so releasing the first one lets its successor proceed normally.
      try {
        if (connection.mutations > 1) await later;
      } finally {
        connection.release();
      }
      await first;
      await later;
      expect(stored[ref], scenario == 'clear' ? isNull : 'synthetic-latest');
    });
  }

  test('a delayed credential does not block another reference', () async {
    final (client, connection) = await connect();
    final first = client.setProviderKey('synthetic-first', ref: 'FIRST_KEY');
    await connection.firstHeld.future;
    try {
      await client.setProviderKey('synthetic-other', ref: 'OTHER_KEY');
      expect(stored['OTHER_KEY'], 'synthetic-other');
      expect(stored.containsKey('FIRST_KEY'), isFalse);
    } finally {
      connection.release();
    }
    await first;
  }, timeout: const Timeout(Duration(seconds: 5)));

  test('a rejected write does not discard the following write', () async {
    final (client, connection) = await connect();
    host.handlers['credentials/set'] = (args) {
      if (args['value'] == 'synthetic-rejected') {
        return {
          'ok': false,
          'error': {'code': 'credential/rejected', 'message': 'fixture refusal', 'details': {}},
        };
      }
      stored[args['ref']! as String] = args['value']! as String;
      return {'ok': true};
    };
    final first = expectLater(
      client.setProviderKey('synthetic-rejected'),
      throwsA(isA<DshRemoteException>().having((error) => error.code, 'code', 'credential/rejected')),
    );
    await connection.firstHeld.future;
    final later = client.setProviderKey('synthetic-latest');
    connection.release();
    await first;
    await later;
    expect(stored['DEEPSEEK_API_KEY'], 'synthetic-latest');
  });
}
