import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:dsh_app/state/engine_settings_state.dart';
import 'package:dsh_app/state/media_generation.dart';
import 'package:dsh_app/state/plugins_state.dart';

// A ready connection selection is the boundary here. The App controllers and
// Host picker are source-reviewed separately; Riverpod, the media providers,
// catalogue parsing and generation parameters below are the actual modules.
class _SelectedHost extends Notifier<String> {
  @override
  String build() => 'A';

  void choose(String host) => state = host;
}

final _hostProvider = NotifierProvider<_SelectedHost, String>(_SelectedHost.new);
final _rpcProvider = Provider<_RpcGates>((ref) => throw StateError('test RPC gates required'));

class _RpcGates {
  final settings = <String, List<Completer<EngineSettings?>>>{};
  final bundles = <String, List<Completer<List<PluginBundle>?>>>{};

  Future<EngineSettings?> describe(String host) {
    final call = Completer<EngineSettings?>();
    settings.putIfAbsent(host, () => []).add(call);
    return call.future;
  }

  Future<List<PluginBundle>?> list(String host) {
    final call = Completer<List<PluginBundle>?>();
    bundles.putIfAbsent(host, () => []).add(call);
    return call.future;
  }
}

class _Settings extends EngineSettingsController {
  @override
  Future<EngineSettings?> build() async {
    final host = ref.watch(_hostProvider);
    return await ref.read(_rpcProvider).describe(host);
  }
}

class _Plugins extends InstalledPluginsController {
  @override
  Future<List<PluginBundle>?> build() async {
    final host = ref.watch(_hostProvider);
    return await ref.read(_rpcProvider).list(host);
  }
}

// The production catalogue is published on Config.services metadata. Only the
// two ordinary Host service selections and their configured-status flags are
// controlled here; no provider request or credential operation is performed.
EngineSettings _settings(String service) {
  final catalog = jsonDecode(File('../runtime/media/dsh-media/data/models.json').readAsStringSync());
  final view = SettingsNamespaceView.fromJson({
    'ns': 'dsh-media',
    'revision': 1,
    'schema': {
      'type': 'object',
      'dict': {
        'services': {
          'type': 'array',
          'inner': {'type': 'object'},
          'meta': {
            'extra': {'dsh-go/media/catalog': catalog},
          },
        },
      },
    },
    'value': {
      'services': [
        {
          'id': service,
          'label': service,
          'enabled': true,
          'provider': 'openai',
          'profile': 'openai-gpt-image',
          'baseUrl': 'https://api.openai.com/v1',
          'keyRef': 'DSH_MEDIA_SLOT_1_API_KEY',
          'models': 'gpt-image-2',
        },
      ],
      'defaults': {'imageServiceId': service, 'imageModelId': 'gpt-image-2'},
    },
  });
  return EngineSettings(
    namespaces: {view.ns: view},
    credentials: const {'DSH_MEDIA_SLOT_1_API_KEY': CredentialStatus(configured: true, writable: true)},
  );
}

const _aBundles = [PluginBundle(name: 'dsh-media', installed: true, enabled: true)];

class _Fixture {
  _Fixture() {
    container = ProviderContainer(
      retry: (_, _) => null,
      overrides: [
        _rpcProvider.overrideWithValue(rpc),
        engineSettingsProvider.overrideWith(_Settings.new),
        installedPluginsProvider.overrideWith(_Plugins.new),
        mediaMarketEntryProvider.overrideWithValue(null),
        pluginHostProvider.overrideWithValue(null),
      ],
    );
    addTearDown(container.dispose);
    container.listen(mediaCatalogProvider, (_, _) {});
    container.listen(mediaPluginProvider, (_, _) {});
  }

  final rpc = _RpcGates();
  final a = _settings('host_a');
  late final ProviderContainer container;

  Future<void> start() async {
    final settings = container.read(engineSettingsProvider.future);
    final bundles = container.read(installedPluginsProvider.future);
    rpc.settings['A']!.last.complete(a);
    rpc.bundles['A']!.last.complete(_aBundles);
    await Future.wait([settings, bundles]);
    await container.pump();
  }

  Future<void> selectB() async {
    container.read(_hostProvider.notifier).choose('B');
    await container.pump();
  }

  Map<String, Object?> view() {
    final catalog = container.read(mediaCatalogProvider);
    final params = const GenerateParams().startOn(catalog);
    return {
      'catalog': catalog.status.name,
      'plugin': container.read(mediaPluginProvider).name,
      'services': [for (final entry in catalog.entries) entry.service.id],
      'freshService': params.model?.service,
      'headerCode': params.tryMessage('画一只猫').code,
    };
  }
}

Map<String, Object?> _view(String status, String plugin, [String? service]) => {
  'catalog': status,
  'plugin': plugin,
  'services': [if (service != null) service],
  'freshService': service,
  'headerCode': null,
};

void main() {
  test('ready Host B waits for its catalogue and then offers its own service', () async {
    final f = _Fixture();
    await f.start();
    final views = [f.view()];
    await f.selectB();
    final settings = f.container.read(engineSettingsProvider);
    final bundles = f.container.read(installedPluginsProvider);
    final retained = [
      settings.isReloading,
      identical(settings.value, f.a),
      bundles.isReloading,
      identical(bundles.value, _aBundles),
    ];
    views.add(f.view());

    final listed = f.container.read(installedPluginsProvider.future);
    f.rpc.bundles['B']!.last.complete(const []);
    await listed;
    await f.container.pump();
    views.add(f.view()); // B's empty list cannot revive A through settings.

    final described = f.container.read(engineSettingsProvider.future);
    f.rpc.settings['B']!.last.complete(_settings('host_b'));
    await described;
    await f.container.pump();
    views.add(f.view()); // A current described catalogue can supply readiness.
    final observed = {'retained': retained, 'views': views};
    print(jsonEncode({'case': 'pending-to-success', ...observed}));
    expect(observed, {
      'retained': [true, true, true, true],
      'views': [
        _view('ready', 'ready', 'host_a'),
        _view('loading', 'absent'),
        _view('loading', 'absent'),
        _view('ready', 'ready', 'host_b'),
      ],
    });
  });

  test('Host B read errors do not advertise previous media data', () async {
    final f = _Fixture();
    await f.start();
    await f.selectB();
    final views = [f.view()];
    final failures = <String>[];
    final listed = f.container.read(installedPluginsProvider.future).then<void>(
      (_) {},
      onError: (Object error) => failures.add(error.runtimeType.toString()),
    );
    f.rpc.bundles['B']!.last.completeError(const DshTransportException('pluginManager/listBundles failed'));
    await listed;
    await f.container.pump();
    views.add(f.view());

    final described = f.container.read(engineSettingsProvider.future).then<void>(
      (_) {},
      onError: (Object error) => failures.add(error.runtimeType.toString()),
    );
    f.rpc.settings['B']!.last.completeError(const DshTransportException('settings/describe failed'));
    await described;
    await f.container.pump();
    views.add(f.view());
    final settings = f.container.read(engineSettingsProvider);
    final bundles = f.container.read(installedPluginsProvider);
    final observed = {
      'errorsRetainA': [
        settings is AsyncError<EngineSettings?>,
        identical(settings.value, f.a),
        bundles is AsyncError<List<PluginBundle>?>,
        identical(bundles.value, _aBundles),
      ],
      'failures': failures,
      'views': views,
    };
    print(jsonEncode({'case': 'read-errors', ...observed}));
    expect(observed, {
      'errorsRetainA': [true, true, true, true],
      'failures': ['DshTransportException', 'DshTransportException'],
      'views': [_view('loading', 'absent'), _view('loading', 'absent'), _view('missing', 'absent')],
    });
  });

  test('same Host manual refresh keeps successful data until the replacement arrives', () async {
    final f = _Fixture();
    await f.start();
    final views = [f.view()];
    f.container.invalidate(engineSettingsProvider);
    f.container.invalidate(installedPluginsProvider);
    await f.container.pump();
    final settings = f.container.read(engineSettingsProvider);
    final bundles = f.container.read(installedPluginsProvider);
    final refreshing = [
      settings.isRefreshing,
      settings.asData != null,
      bundles.isRefreshing,
      bundles.asData != null,
    ];
    views.add(f.view());
    final described = f.container.read(engineSettingsProvider.future);
    final listed = f.container.read(installedPluginsProvider.future);
    f.rpc.settings['A']!.last.complete(_settings('host_a_refresh'));
    f.rpc.bundles['A']!.last.complete(_aBundles);
    await Future.wait([described, listed]);
    await f.container.pump();
    views.add(f.view());
    final observed = {'refreshing': refreshing, 'views': views};
    print(jsonEncode({'case': 'same-host-refresh', ...observed}));
    expect(observed, {
      'refreshing': [true, true, true, true],
      'views': [
        _view('ready', 'ready', 'host_a'),
        _view('ready', 'ready', 'host_a'),
        _view('ready', 'ready', 'host_a_refresh'),
      ],
    });
  });
}
