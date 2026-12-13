import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_app/speech/deepseek_speech.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/read_list_epoch.dart';
import 'package:dsh_app/state/settings_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';

class _Settings extends SettingsController {
  _Settings(this.key);
  final String key;

  @override
  AppSettings build() => AppSettings(apiKey: key, loaded: true);
}

// The real SDK and resolver read the bridge route; no speech or account service
// is contacted. Delaying one response preserves the actual HTTP completion order.
class _SpeechHost {
  _SpeechHost(this.server, this.client, this.credential) {
    _subscription = server.listen((request) async {
      expect(request.method, 'GET');
      expect(request.uri.path, '/dsh-go/v1/speech');
      final number = ++probes;
      _seen.add(number);
      final route = await credential(number);
      request.response.headers.contentType = ContentType.json;
      request.response.write(jsonEncode({'credential': route}));
      await request.response.close();
    });
  }

  final HttpServer server;
  final DshClient client;
  final FutureOr<String?> Function(int) credential;
  final _seen = StreamController<int>.broadcast(sync: true);
  late final StreamSubscription<HttpRequest> _subscription;
  int probes = 0;

  static Future<_SpeechHost> open(
    FutureOr<String?> Function(int) credential,
  ) async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final uri = Uri.parse('http://127.0.0.1:${server.port}');
    final client = DshClient(
      DshConnection(
        uri,
        cookie: DshCookie(
          name: 'fixture',
          value: '1',
          authority: uri.authority,
        ),
      ),
    );
    final host = _SpeechHost(server, client, credential);
    addTearDown(host.close);
    return host;
  }

  Future<void> seen(int number) async {
    if (probes >= number) return;
    await _seen.stream
        .firstWhere((value) => value >= number)
        .timeout(const Duration(seconds: 3));
  }

  Future<void> close() async {
    await client.close();
    await _subscription.cancel();
    await server.close(force: true);
    await _seen.close();
  }
}

ProviderContainer _scope(_SpeechHost host, {String key = ''}) {
  final container = ProviderContainer(
    overrides: [
      activeConnectionProvider.overrideWithValue(
        AsyncData(HostConnection(client: host.client, isLocal: true)),
      ),
      settingsProvider.overrideWith(() => _Settings(key)),
      deepSeekSpeechHttpProvider.overrideWithValue(
        () => MockClient(
          (_) async => throw StateError('This test only probes the bridge'),
        ),
      ),
    ],
  );
  addTearDown(container.dispose);
  return container;
}

Future<DeepSeekSpeechRoute?> _route(DeepSeekSpeechResolver resolve) async {
  final speech = await resolve();
  try {
    return speech?.route;
  } finally {
    speech?.close();
  }
}

void main() {
  setUp(() {
    invalidateDeepSeekSpeech();
    resetDeepSeekAccountRefusal();
  });

  for (final (before, after) in <(String?, String?)>[
    (null, 'account'),
    ('account', null),
  ]) {
    test(
      'credential change refreshes cached $before to $after on the same connection',
      () async {
        var credential = before;
        final host = await _SpeechHost.open((_) => credential);
        final container = _scope(host);
        final resolve = container.read(deepSeekSpeechProvider);
        expect(
          await _route(resolve),
          before == null ? null : DeepSeekSpeechRoute.account,
        );
        expect(host.probes, 1);

        credential = after;
        container.read(readListCredentialEpochProvider.notifier).advance();
        expect(
          await _route(resolve),
          after == null ? null : DeepSeekSpeechRoute.account,
        );
        expect(host.probes, 2);
        expect(container.read(deepSeekSpeechProvider), same(resolve));
      },
    );
  }

  test(
    'a new account takes priority over the phone key after a cached host key',
    () async {
      var credential = 'api-key';
      final host = await _SpeechHost.open((_) => credential);
      final container = _scope(host, key: 'fixture-phone-key');
      final resolve = container.read(deepSeekSpeechProvider);
      expect(await _route(resolve), DeepSeekSpeechRoute.apiKey);

      credential = 'account';
      container.read(readListCredentialEpochProvider.notifier).advance();
      expect(await _route(resolve), DeepSeekSpeechRoute.account);
      expect(host.probes, 2);
    },
  );

  test('unchanged credentials reuse the bridge probe', () async {
    final host = await _SpeechHost.open((_) => 'api-key');
    final container = _scope(host);
    final resolve = container.read(deepSeekSpeechProvider);
    expect(await _route(resolve), DeepSeekSpeechRoute.hostKey);
    expect(await _route(resolve), DeepSeekSpeechRoute.hostKey);
    expect(host.probes, 1);
  });

  test('a late old probe cannot become the current credential cache', () async {
    final oldReply = Completer<String?>();
    final host = await _SpeechHost.open(
      (number) => number == 1 ? oldReply.future : 'account',
    );
    final container = _scope(host);
    final resolve = container.read(deepSeekSpeechProvider);
    final old = _route(resolve);
    try {
      await host.seen(1);
      container.read(readListCredentialEpochProvider.notifier).advance();
      expect(await _route(resolve), DeepSeekSpeechRoute.account);
      oldReply.complete(null);
      expect(await old, isNull);

      expect(await _route(resolve), DeepSeekSpeechRoute.account);
      expect(host.probes, 3);
    } finally {
      if (!oldReply.isCompleted) oldReply.complete(null);
      await old;
    }
  });
}
