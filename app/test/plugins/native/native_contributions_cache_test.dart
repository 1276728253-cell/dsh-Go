import 'dart:async';

import 'package:dsh_app/plugins/native/native_state.dart';
import 'package:dsh_app/state/plugins_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

class _FixedBundles extends InstalledPluginsController {
  @override
  Future<List<PluginBundle>?> build() async => const [PluginBundle(name: 'sample', enabled: true, installed: true)];
}

class _Read {
  _Read(this.previous);

  final DshGoContributions? previous;
  final reply = Completer<DshGoContributions?>();

  Future<void> answer(DshGoContributions? value) {
    // Registered after the provider's await: its continuation has run when
    // this finishes, even if Riverpod has retired that provider build.
    final consumed = reply.future.then<void>((_) {});
    reply.complete(value);
    return consumed;
  }
}

class _Bridge implements NativeBridge {
  final reads = <_Read>[];

  @override
  Future<DshGoContributions?> contributions(DshGoCaps caps, {DshGoContributions? previous}) {
    final read = _Read(previous);
    reads.add(read);
    return read.reply.future;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

DshGoContributions _contributions(String rev) => DshGoContributions.fromJson({
  'v': 1,
  'bridge': '0.3.0',
  'rev': rev,
  'plugins': [
    {
      'pkg': 'sample',
      'version': '1.0.0',
      'title': 'Sample',
      'state': 'ok',
      'native': true,
      'contributes': {
        'composer.actions': [
          {'id': 'action', 'label': rev, 'ready': true},
        ],
      },
    },
  ],
})!;

Future<ProviderContainer> _container(_Bridge bridge) async {
  final container = ProviderContainer(
    overrides: [
      nativeBridgeProvider.overrideWithValue(bridge),
      nativeCapsProvider.overrideWithValue(const DshGoCaps(app: '1.9.0', locale: 'en')),
      installedPluginsProvider.overrideWith(_FixedBundles.new),
    ],
  );
  addTearDown(container.dispose);
  // The inventory's initial completion must not invalidate a pending read.
  await container.read(installedPluginsProvider.future);
  return container;
}

String _actionLabel(ProviderContainer container) =>
    container.read(nativeContributionsProvider).plugins.single.composerActions.single.label;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a retired read cannot replace the last good contributions on a later failure', () async {
    final bridge = _Bridge();
    final container = await _container(bridge);
    final old = _contributions('old');
    final current = _contributions('new');

    container.read(nativeRawContributionsProvider);
    final oldRead = bridge.reads.single;
    container.invalidate(nativeRawContributionsProvider);
    final refreshed = container.read(nativeRawContributionsProvider.future);
    expect(bridge.reads, hasLength(2));
    await bridge.reads.last.answer(current);
    expect(await refreshed, same(current));
    expect(_actionLabel(container), 'new');

    await oldRead.answer(old);
    expect(container.read(nativeRawContributionsProvider).value, same(current));
    expect(_actionLabel(container), 'new');

    container.invalidate(nativeRawContributionsProvider);
    final retried = container.read(nativeRawContributionsProvider.future);
    expect(bridge.reads, hasLength(3));
    final retry = bridge.reads.last;
    retry.reply.completeError(const DshTransportException('refresh failed'));
    final fallback = await retried;
    expect([retry.previous?.rev, fallback?.rev, _actionLabel(container)], ['new', 'new', 'new']);
  });

  test('a current read still supplies the unchanged response and error fallback', () async {
    final bridge = _Bridge();
    final container = await _container(bridge);
    final current = _contributions('kept');

    final initial = container.read(nativeRawContributionsProvider.future);
    expect(bridge.reads.single.previous, isNull);
    await bridge.reads.single.answer(current);
    expect(await initial, same(current));

    container.invalidate(nativeRawContributionsProvider);
    final unchanged = container.read(nativeRawContributionsProvider.future);
    final cached = bridge.reads.last;
    expect(cached.previous, same(current));
    await cached.answer(cached.previous);
    expect(await unchanged, same(current));

    container.invalidate(nativeRawContributionsProvider);
    final failed = container.read(nativeRawContributionsProvider.future);
    final retry = bridge.reads.last;
    expect(retry.previous, same(current));
    retry.reply.completeError(const DshTransportException('refresh failed'));
    expect(await failed, same(current));
    expect(_actionLabel(container), 'kept');
    expect(bridge.reads, hasLength(3));
  });
}
