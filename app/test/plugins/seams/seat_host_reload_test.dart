import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dsh_app/plugins/native/native_state.dart';
import 'package:dsh_app/plugins/seams/seat_models.dart';
import 'package:dsh_app/plugins/seams/seat_planner.dart';
import 'package:dsh_app/plugins/seams/seat_state.dart';
import 'package:dsh_app/plugins/seams/slot_catalog.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/engine_settings_state.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_app/state/plugins_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

const _overlay = 'dsh-go-example-overlay';
const _remote = HostRef.ssh('seat-source-a');
const _request = SeatRequest(slot: Slots.settingsSection, placement: SeatPlacement.row);

class _Host extends ActiveHostController {
  @override
  HostRef build() => _remote;

  void move(HostRef host) => state = host;
}

// Only the App's upstream controllers and the transport boundary are scripted.
// The seam providers, SDK parsing/combine, inventory and planner run unchanged.
class _Peer extends DshConnection {
  _Peer(this.id) : super(Uri.parse('http://127.0.0.1:9'));

  final String id;
  late final client = DshClient(this);
  final bundles = Completer<List<PluginBundle>?>();
  final settings = Completer<EngineSettings?>();
  final native = Completer<DshGoContributions?>();
  var boot = Completer<DshHttpResponse>();
  var bridge = Completer<DshHttpResponse>();
  final reads = <String>[];

  @override
  Future<DshHttpResponse> get(
    String path, {
    Map<String, String>? query,
    Map<String, String>? headers,
    Duration? timeout,
    bool followRedirects = true,
    int? maxResponseBytes,
  }) {
    reads.add(path);
    return switch (path) {
      '/' => boot.future,
      '/dsh-go/v1/inventory' => bridge.future,
      _ => throw StateError('Unexpected request: $path'),
    };
  }

  void finishPages() {
    boot.complete(
      _response(
        '<script>globalThis["__DSH_BOOT__"] = ${jsonEncode({
          'rev': id,
          'entries': [
            {'id': _overlay, 'rev': id},
          ],
        })}</script>',
        html: true,
      ),
    );
    bridge.complete(
      _response(
        jsonEncode({
          'bootRev': id,
          'routeGuard': true,
          'slots': {
            Slots.settingsSection: [
              {'package': _overlay, 'cell': '$_overlay:settings', 'label': 'Overlay sample settings'},
            ],
          },
        }),
      ),
    );
  }

  void finishInitial() {
    bundles.complete([
      PluginBundle.fromJson({'name': _overlay, 'enabled': true, 'installed': true}),
    ]);
    settings.complete(const EngineSettings(namespaces: {}));
    native.complete(
      const DshGoContributions(
        plugins: [
          DshGoPlugin(
            pkg: _overlay,
            panels: [DshGoPanel(id: 'example', title: 'Example panel')],
          ),
        ],
      ),
    );
    finishPages();
  }
}

DshHttpResponse _response(String text, {bool html = false}) =>
    DshHttpResponse(200, html ? 'text/html' : 'application/json', Uint8List.fromList(utf8.encode(text)));

final _peersProvider = Provider<Map<HostRef, _Peer>>((ref) => throw UnimplementedError());
final _peerProvider = Provider<_Peer>((ref) => ref.watch(_peersProvider)[ref.watch(activeHostProvider)]!);

class _Installed extends InstalledPluginsController {
  @override
  Future<List<PluginBundle>?> build() => ref.watch(_peerProvider).bundles.future;
}

class _Settings extends EngineSettingsController {
  @override
  Future<EngineSettings?> build() => ref.watch(_peerProvider).settings.future;
}

class _Harness {
  _Harness() {
    a.finishInitial();
    container = ProviderContainer(
      retry: (_, _) => null,
      overrides: [
        _peersProvider.overrideWithValue({_remote: a, HostRef.local: b}),
        activeHostProvider.overrideWith(_Host.new),
        activeConnectionProvider.overrideWith((ref) {
          final peer = ref.watch(_peerProvider);
          final host = ref.watch(activeHostProvider);
          return AsyncData(
            HostConnection(client: peer.client, isLocal: host.isLocal, kind: host.kind, hostId: host.id),
          );
        }),
        installedPluginsProvider.overrideWith(_Installed.new),
        engineSettingsProvider.overrideWith(_Settings.new),
        nativeRawContributionsProvider.overrideWith((ref) => ref.watch(_peerProvider).native.future),
        nativeSurfaceOnProvider.overrideWith((ref, key) => true),
        slotAdapterRegistryProvider.overrideWithValue(SlotAdapterRegistry()),
        islandBudgetProvider.overrideWithValue(const NoIslandBudget()),
        seatOverridesProvider.overrideWithValue(SeatOverrides.none),
      ],
    );
    container.listen(seatPlanProvider(_request), (_, _) {});
    container.listen(seatRouteGuardReportProvider(HostRef.local), (_, _) {});
    // Chat's overlay is a persistent inventory subscriber during HostSheet picks.
    container.listen(seatInventoryProvider, (_, _) {});
  }

  final a = _Peer('boot-a');
  final b = _Peer('boot-b');
  late final ProviderContainer container;

  Future<void> settle() async {
    for (var i = 0; i < 4; i++) {
      await Future<void>.delayed(Duration.zero);
      await container.pump();
    }
  }

  SeatPlan get plan => container.read(seatPlanProvider(_request));

  void toB() => (container.read(activeHostProvider.notifier) as _Host).move(HostRef.local);

  Future<void> dispose() async {
    container.dispose();
    await a.client.close();
    await b.client.close();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('ready Host switch never assigns retained web or native entries to the next host', () async {
    final h = _Harness();
    addTearDown(h.dispose);
    await h.settle();
    expect(h.plan.visible.single.occupant.label, 'Overlay sample settings');
    expect(h.plan.seat.host, _remote);
    expect(h.container.read(seatInventoryProvider)!.nativePanels, hasLength(1));

    // Leave a real FutureProvider read from A outstanding before selecting ready B.
    h.a.boot = Completer<DshHttpResponse>();
    h.a.bridge = Completer<DshHttpResponse>();
    h.container.invalidate(webBootProvider);
    h.container.invalidate(bridgeInventoryProvider);
    await h.settle();
    h.toB();
    await h.settle();
    final pending = h.plan.visible.length;
    final pendingGuard = h.container.read(seatRouteGuardReportProvider(HostRef.local));
    expect(h.plan.seat.host, HostRef.local);

    h.b.bundles.complete(const []);
    await h.settle();
    final listReady = h.plan.visible.length;
    final retainedPanels = h.container.read(seatInventoryProvider)!.nativePanels.length;
    expect(h.b.reads, containsAll(['/', '/dsh-go/v1/inventory']));

    h.b.settings.complete(const EngineSettings(namespaces: {}));
    h.b.native.complete(const DshGoContributions());
    h.b.finishPages();
    await h.settle();
    expect(h.plan.visible.single.occupant.label, 'Overlay sample settings');
    expect(h.plan.visible.single.mode, SeatMode.webLink);
    expect(h.plan.seat.host, HostRef.local);
    expect(h.container.read(seatInventoryProvider)!.bootRev, 'boot-b');
    expect(h.container.read(seatRouteGuardReportProvider(HostRef.local)), isTrue);

    h.a.finishPages();
    await h.settle();
    expect(h.container.read(seatInventoryProvider)!.bootRev, 'boot-b');
    print('SEAT_RELOAD_CONTROL pending=$pending listReady=$listReady native=$retainedPanels guard=$pendingGuard');
    expect([pending, listReady, retainedPanels, pendingGuard], [0, 0, 0, null]);
  });

  test('a failed new-host bundle read cannot restore the previous host entries', () async {
    final h = _Harness();
    addTearDown(h.dispose);
    await h.settle();
    expect(h.plan.visible, hasLength(1));
    h.toB();
    await h.settle();
    final result = expectLater(h.container.read(installedPluginsProvider.future), throwsA(isA<DshRemoteException>()));
    h.b.bundles.completeError(const DshRemoteException('unavailable', 'Host B list failed'));
    await result;
    await h.settle();
    final state = h.container.read(installedPluginsProvider);
    expect(state.hasError, isTrue);
    expect(state.hasValue, isTrue); // Riverpod keeps A as previous even after the error.
    expect(h.plan.seat.host, HostRef.local);
    expect(h.plan.visible, isEmpty);
    expect(h.container.read(seatRouteGuardReportProvider(HostRef.local)), isNull);
  });

  test('manual refresh on the same host keeps its last good AsyncData until completion', () async {
    final h = _Harness();
    addTearDown(h.dispose);
    await h.settle();
    final previous = h.plan.visible.single;
    h.a.boot = Completer<DshHttpResponse>();
    h.a.bridge = Completer<DshHttpResponse>();
    h.container.invalidate(webBootProvider);
    h.container.invalidate(bridgeInventoryProvider);
    await h.settle();
    expect(h.container.read(webBootProvider).isRefreshing, isTrue);
    expect(h.container.read(webBootProvider).asData, isNotNull);
    expect(h.plan.visible, [previous]);
    h.a.finishPages();
    await h.settle();
    expect(h.plan.visible, [previous]);
  });
}
