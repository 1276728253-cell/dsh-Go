import 'dart:async';
import 'dart:collection';
import 'dart:convert';

import 'package:dsh_app/plugins/native/native_model.dart';
import 'package:dsh_app/plugins/native/native_state.dart';
import 'package:dsh_app/plugins/native/native_surface.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_app/state/plugins_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

const _package = 'dsh-go-example-usage';
const _key = NativeSurfaceKey(package: _package, surface: NativeSurface.panel, id: 'usage');

class _Inbox<T> {
  final _items = Queue<T>();
  final _waiting = Queue<Completer<T>>();

  void add(T value) {
    if (_waiting.isEmpty) {
      _items.add(value);
    } else {
      _waiting.removeFirst().complete(value);
    }
  }

  Future<T> next() {
    if (_items.isNotEmpty) return Future.value(_items.removeFirst());
    final waiting = Completer<T>();
    _waiting.add(waiting);
    return waiting.future;
  }
}

class _Socket implements DshGoSocket {
  final _incoming = StreamController<Object?>();
  final subscriptions = _Inbox<Map<String, Object?>>();
  final pongs = _Inbox<Map<String, Object?>>();
  final sent = <Map<String, Object?>>[];

  @override
  Stream<Object?> get messages => _incoming.stream;

  @override
  void send(String text) {
    final message = jsonDecode(text) as Map<String, Object?>;
    sent.add(message);
    switch (message['t']) {
      case 'hello':
        push({'t': 'welcome', 'v': 1, 'bridge': '0.3.0', 'conn': 'native-test'});
      case 'sub':
        subscriptions.add(message);
      case 'pong':
        pongs.add(message);
    }
  }

  void push(Map<String, Object?> frame) => _incoming.add(jsonEncode(frame));

  @override
  Future<void> close([int? code]) => _incoming.close();

  Future<void> sync(Map<String, Object?> sub) async {
    push({'t': 'sync', 'sub': sub['sub'], 'rev': sub['rev']});
    // The SDK has processed sync once it answers the following FIFO ping.
    push({'t': 'ping', 'at': 42});
    expect((await pongs.next())['at'], 42);
  }
}

class _Read {
  final reply = Completer<DshGoView>();

  Future<void> answer(DshGoView view) {
    // Registered after the controller's await, not a provider.future from
    // an earlier build: the read continuation has run when this completes.
    final consumed = reply.future.then<void>((_) {});
    reply.complete(view);
    return consumed;
  }
}

class _Bridge implements NativeBridge {
  final reads = _Inbox<_Read>();
  final sockets = _Inbox<_Socket>();
  int viewReads = 0;
  late final stream = DshGoStream(
    () async {
      final socket = _Socket();
      sockets.add(socket);
      return socket;
    },
    locale: 'en',
    backoff: (_) => const Duration(minutes: 1),
  );

  @override
  Future<DshGoContributions?> contributions(DshGoCaps caps, {DshGoContributions? previous}) async =>
      DshGoContributions.fromJson({
        'v': 1,
        'bridge': '0.3.0',
        'rev': 'same-contributions',
        'plugins': [
          {
            'pkg': _package,
            'title': 'Usage',
            'state': 'ok',
            'native': true,
            'contributes': {
              'panels': [
                {
                  'id': 'usage',
                  'title': 'Usage',
                  'placement': ['features'],
                  'ready': true,
                  'live': true,
                },
              ],
            },
          },
        ],
      });

  @override
  Future<DshGoView> view(String pkg, String id, {DshGoScope scope = DshGoScope.none, required DshGoCaps caps}) {
    expect((pkg, id, scope, caps.locale), (_package, 'usage', DshGoScope.none, 'en'));
    viewReads++;
    final read = _Read();
    reads.add(read);
    return read.reply.future;
  }

  @override
  DshGoStream openStream({String? locale}) {
    expect(locale, 'en');
    return stream;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _LocalHost extends ActiveHostController {
  @override
  HostRef build() => HostRef.local;
}

class _Bundles extends InstalledPluginsController {
  @override
  Future<List<PluginBundle>?> build() async => const [PluginBundle(name: _package, enabled: true, installed: true)];
}

// The usage example binds data.today.total; the surrounding ledger fields
// are not involved in choosing between a GET snapshot and a live snapshot.
Object _data(String total) => {
  'today': {'total': total},
};

DshGoView _view(String total, String rev, {String title = 'Initial view', int bytes = 10}) => DshGoView(
  pkg: _package,
  id: 'usage',
  title: title,
  view: {
    'type': 'metric',
    'label': title,
    'value': {r'$': 'data.today.total'},
  },
  data: _data(total),
  rev: rev,
  live: true,
  bytes: bytes,
);

class _Harness {
  _Harness(this.bridge, this.container, this.socket, this.sub);

  final _Bridge bridge;
  final ProviderContainer container;
  _Socket socket;
  Map<String, Object?> sub;

  NativeSurfaceController get controller => container.read(nativeSurfaceProvider(_key).notifier);
  NativeSurfaceState get state => container.read(nativeSurfaceProvider(_key));

  static Future<_Harness> open() async {
    final bridge = _Bridge();
    final container = ProviderContainer(
      overrides: [
        nativeBridgeProvider.overrideWithValue(bridge),
        nativeLocaleProvider.overrideWithValue('en'),
        nativeCapsProvider.overrideWithValue(const DshGoCaps(app: '1.9.0', locale: 'en')),
        activeHostProvider.overrideWith(_LocalHost.new),
        installedPluginsProvider.overrideWith(_Bundles.new),
      ],
    );
    addTearDown(() async {
      container.dispose();
      await bridge.stream.close();
    });
    await container.read(installedPluginsProvider.future);
    await container.read(nativeRawContributionsProvider.future);
    container.listen(nativeSurfaceProvider(_key), (_, _) {});
    await (await bridge.reads.next()).answer(_view('0', 'r0'));
    final socket = await bridge.sockets.next();
    final sub = await socket.subscriptions.next();
    expect(sub['rev'], 'r0');
    return _Harness(bridge, container, socket, sub);
  }

  Future<void> nextState(bool Function(NativeSurfaceState) accept, void Function() send) async {
    final delivered = Completer<void>();
    final listener = container.listen(nativeSurfaceProvider(_key), (_, next) {
      if (!delivered.isCompleted && accept(next)) delivered.complete();
    });
    try {
      send();
      await delivered.future;
    } finally {
      listener.close();
    }
  }

  Future<void> drop() async {
    await nextState((s) => s.offline, () => unawaited(socket.close()));
  }

  Future<Map<String, Object?>> reconnect() async {
    bridge.stream.foreground();
    socket = await bridge.sockets.next();
    sub = await socket.subscriptions.next();
    return sub;
  }

  Future<void> deliver(Object? data, String rev) => nextState(
    (state) => equals(data).matches(state.data, {}),
    () => socket.push({'t': 'data', 'sub': sub['sub'], 'rev': rev, 'data': data}),
  );

  Future<_Read> refresh() async {
    controller.refresh();
    return bridge.reads.next();
  }

  void expectFreshView() {
    expect(state.title, 'Refreshed view');
    expect((state.view as Map)['label'], 'Refreshed view');
    expect(container.read(nativeDiagnosticsProvider.notifier).of(_package).lastViewBytes, 29);
    expect((state.loading, state.offline, state.failure), (false, false, null));
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a view read with no intervening data still accepts its GET snapshot', () async {
    final h = await _Harness.open();
    await (await h.refresh()).answer(_view('2', 'r2', title: 'Refreshed view', bytes: 29));
    expect(h.state.data, _data('2'));
    h.expectFreshView();
    expect(h.bridge.viewReads, 2);
    expect(h.bridge.stream.subscriptionCount, 1);
    expect(h.socket.sent.where((m) => m['t'] == 'sub'), hasLength(1));
  });

  for (final latest in [_data('1'), null]) {
    test('a late GET keeps the newer ${latest == null ? 'null' : 'live'} snapshot and applies its new view', () async {
      final h = await _Harness.open();
      // The real panel exposes Retry while its native socket is in backoff.
      await h.drop();
      final read = await h.refresh();
      final generation = h.controller.generation;
      expect((await h.reconnect())['rev'], 'r0');
      await h.deliver(latest, 'r1');
      await read.answer(_view('0', 'r0', title: 'Refreshed view', bytes: 29));
      final dataAfterGet = h.state.data;
      h.expectFreshView();
      expect(h.controller.generation, generation, reason: 'data changes do not retire the view/invoke generation');
      expect(h.bridge.stream.subscriptionCount, 1);

      // Reconnect uses the SDK subscription's r1; sync emits no replacement
      // data. A split between the surface and SDK would survive foreground.
      await h.drop();
      final resumed = await h.reconnect();
      expect(resumed['rev'], 'r1');
      await h.socket.sync(resumed);
      final dataAfterSync = h.state.data;

      // A later GET with no intervening data remains allowed to advance it.
      await (await h.refresh()).answer(_view('2', 'r2'));
      expect(h.state.data, _data('2'));
      expect(h.bridge.viewReads, 3);
      expect(h.bridge.stream.subscriptionCount, 1);
      expect(
        [dataAfterGet, dataAfterSync],
        [latest, latest],
        reason: 'neither the late GET nor a later sync may revive the older data',
      );
    });
  }

  test('a valid patch accepted during a view read is retained with the new view', () async {
    final h = await _Harness.open();
    final read = await h.refresh();
    final generation = h.controller.generation;
    // A tap started after refresh captures this generation and may legally
    // return a patch while its view GET remains pending.
    h.controller.patch(_data('patched'));
    await read.answer(_view('0', 'r0', title: 'Refreshed view', bytes: 29));
    expect(h.state.data, _data('patched'));
    h.expectFreshView();
    expect(h.controller.generation, generation);
    expect(h.bridge.stream.subscriptionCount, 1);
  });
}
