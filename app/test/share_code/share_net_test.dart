import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_app/l10n/l10n.dart';
import 'package:dsh_app/share_code/share_codec.dart';
import 'package:dsh_app/share_code/share_models.dart';
import 'package:dsh_app/share_code/share_net.dart';
import 'package:flutter_test/flutter_test.dart';

const _profile = ProfileShare(
  name: 'reader',
  skills: [
    SharedSkill(name: 'outline', files: {'SKILL.md': 'Outline first.'}),
  ],
);

void main() {
  testWidgets('Gist creation times out while its successful response body is unfinished', (tester) async {
    final response = _Response(HttpStatus.created);
    final client = _Client(response);
    addTearDown(response.dispose);
    Object? result;
    final pending = HttpShareNet(client: () => client)
        .createGist(token: 'test-token', fileName: 'profile.dshgo', content: encodeShareFile(_profile))
        .then<void>(
          (value) {
            result = value;
          },
          onError: (Object error) {
            result = error;
          },
        );
    await tester.pump();
    response.add('{"id":"');
    await tester.pump();
    expect(response.listens, 1);
    await tester.pump(const Duration(seconds: 29));
    expect(result, isNull);
    expect(client.closes, isEmpty);
    await tester.pump(const Duration(seconds: 1));
    expect(result, isA<GistException>().having((error) => error.message, 'message', appL10n.pluginsGitHubTimeout));
    expect(client.closes, [true]);
    await pending;
  });

  testWidgets('Gist creation rejects error statuses without waiting for their bodies', (tester) async {
    for (final status in [HttpStatus.unauthorized, HttpStatus.forbidden, HttpStatus.serviceUnavailable]) {
      final response = _Response(status);
      final client = _Client(response);
      addTearDown(response.dispose);
      Object? result;
      final pending = HttpShareNet(client: () => client)
          .createGist(token: 'test-token', fileName: 'profile.dshgo', content: encodeShareFile(_profile))
          .then<void>(
            (value) {
              result = value;
            },
            onError: (Object error) {
              result = error;
            },
          );
      await tester.pump();
      final unauthorized = status == HttpStatus.unauthorized || status == HttpStatus.forbidden;
      expect(
        result,
        isA<GistException>()
            .having((error) => error.unauthorized, 'unauthorized', unauthorized)
            .having(
              (error) => error.message,
              'message',
              unauthorized ? appL10n.pluginsGistTokenInvalid : appL10n.pluginsGistCreateHttpFailed(status),
            ),
      );
      expect(response.listens, 0);
      expect(client.closes, [true]);
      await pending;
    }
  });

  testWidgets('a missing Gist is reported before its error body finishes', (tester) async {
    final response = _Response(HttpStatus.notFound);
    final client = _Client(response);
    addTearDown(response.dispose);
    Object? result;
    final pending = HttpShareNet(client: () => client)
        .fetchGist('aa5a315d61ae9438b18d')
        .then<void>(
          (value) {
            result = value;
          },
          onError: (Object error) {
            result = error;
          },
        );
    await tester.pump();
    expect(result, isA<GistException>().having((error) => error.message, 'message', appL10n.pluginsGistNotFound));
    expect(client.method, 'GET');
    expect(client.url, Uri.parse('https://api.github.com/gists/aa5a315d61ae9438b18d'));
    expect(response.listens, 0);
    expect(client.closes, [true]);
    await pending;
  });

  testWidgets('a complete Gist creation keeps the request and returned id', (tester) async {
    final response = _Response(HttpStatus.created);
    final client = _Client(response);
    addTearDown(response.dispose);
    final content = encodeShareFile(_profile);
    Object? result;
    final pending = HttpShareNet(client: () => client)
        .createGist(token: ' test-token ', fileName: 'profile.dshgo', content: content)
        .then<void>(
          (value) {
            result = value;
          },
          onError: (Object error) {
            result = error;
          },
        );
    await tester.pump();
    response.add('{"id":"aa5a315d61ae9438b18d"}');
    unawaited(response.dispose());
    await tester.pump();
    expect(result, 'aa5a315d61ae9438b18d');
    expect(client.method, 'POST');
    expect(client.url, Uri.parse('https://api.github.com/gists'));
    expect(client.request.headers.values[HttpHeaders.authorizationHeader], 'Bearer test-token');
    expect(jsonDecode(utf8.decode(client.request.body)), {
      'description': appL10n.pluginsProfileTitle,
      'public': false,
      'files': {
        'profile.dshgo': {'content': content},
      },
    });
    expect(client.closes, [true]);
    await pending;
  });
}

// Exercise the network methods with controlled bodies and the widget test clock.
class _Response extends Stream<List<int>> implements HttpClientResponse {
  _Response(this.statusCode);

  @override
  final int statusCode;
  final _body = StreamController<List<int>>.broadcast();
  int listens = 0;

  void add(String text) => _body.add(utf8.encode(text));
  Future<void> dispose() => _body.close();

  @override
  StreamSubscription<List<int>> listen(
    void Function(List<int>)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) {
    listens++;
    return _body.stream.listen(onData, onError: onError, onDone: onDone, cancelOnError: cancelOnError);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnsupportedError('${invocation.memberName}');
}

class _Headers implements HttpHeaders {
  final values = <String, Object>{};

  @override
  void set(String name, Object value, {bool preserveHeaderCase = false}) => values[name.toLowerCase()] = value;

  @override
  set contentType(ContentType? value) => values[HttpHeaders.contentTypeHeader] = value.toString();

  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnsupportedError('${invocation.memberName}');
}

class _Request implements HttpClientRequest {
  _Request(this.response);

  final _Response response;
  final body = <int>[];

  @override
  final headers = _Headers();

  @override
  void add(List<int> data) => body.addAll(data);

  @override
  Future<HttpClientResponse> close() async => response;

  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnsupportedError('${invocation.memberName}');
}

class _Client implements HttpClient {
  _Client(this.response) : request = _Request(response);

  final _Response response;
  final _Request request;
  final closes = <bool>[];
  String? method;
  Uri? url;

  @override
  Duration? connectionTimeout;
  @override
  String? userAgent;

  @override
  Future<HttpClientRequest> getUrl(Uri url) async {
    method = 'GET';
    this.url = url;
    return request;
  }

  @override
  Future<HttpClientRequest> postUrl(Uri url) async {
    method = 'POST';
    this.url = url;
    return request;
  }

  @override
  void close({bool force = false}) {
    closes.add(force);
    unawaited(response.dispose());
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnsupportedError('${invocation.memberName}');
}
