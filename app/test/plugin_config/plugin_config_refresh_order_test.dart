import 'dart:async';
import 'dart:collection';

import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/engine_settings_state.dart';
import 'package:dsh_app/state/plugin_config/plugin_config_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

const _ns = 'translator';
const _language = FieldRef(_ns, ['targetLanguage']);

PluginConfigForm _form(String value, int revision) => PluginConfigForm(
  SettingsNamespaceView.fromJson({
    'ns': _ns,
    'schema': {
      'uid': 1,
      'refs': {
        '1': {
          'type': 'object',
          'dict': {'targetLanguage': 2},
        },
        '2': {
          'type': 'string',
          'meta': {'default': 'initial'},
        },
      },
    },
    'value': {'targetLanguage': value},
    'user': {'targetLanguage': value},
    'base': {'targetLanguage': 'initial'},
    'revision': revision,
  }),
  revision: 'r$revision',
);

class _Read {
  final entered = Completer<void>();
  final result = Completer<PluginConfigForm?>();
  late PluginConfigForm snapshot;

  void finish() => result.complete(snapshot);
}

class _Api implements PluginConfigApi {
  PluginConfigForm current = _form('initial', 1);
  final _held = Queue<_Read>();
  int reads = 0;

  _Read hold() {
    final request = _Read();
    _held.add(request);
    return request;
  }

  @override
  Stream<void> get changes => const Stream.empty();

  @override
  Future<PluginConfigCatalog> describe() async => PluginConfigCatalog(
    forms: const {},
    lazy: true,
    complete: true,
    entries: const {
      _ns: PluginConfigEntry(
        _ns,
        package: '@acme/translator',
        bundle: '@acme/translator',
        owner: 'installed',
        kind: 'plugin',
      ),
    },
  );

  @override
  Future<PluginConfigForm?> read(String ns) async {
    expect(ns, _ns);
    reads++;
    final snapshot = current;
    if (_held.isEmpty) return snapshot;
    final request = _held.removeFirst()..snapshot = snapshot;
    request.entered.complete();
    return request.result.future;
  }

  @override
  Future<Map<String, CredentialStatus>> describeCredentials(Set<String> refs) async {
    expect(refs, isEmpty);
    return {};
  }

  @override
  Stream<PluginConfigEvent> apply(String ns, List<SettingsOp> ops, {Object? revision}) =>
      throw UnsupportedError('write outside this read-order probe');
  @override
  Future<void> setCredential(String ref, String value) => throw UnsupportedError('credential outside probe');
  @override
  Future<void> clearCredential(String ref) => throw UnsupportedError('credential outside probe');
}

void main() {
  late _Api api;
  late ProviderContainer container;
  late PluginConfigController controller;
  PluginConfigState state() => container.read(pluginConfigProvider).value!;

  setUp(() async {
    api = _Api();
    final scope = PluginConfigScope.of([
      PluginBundle.fromJson({
        'name': '@acme/translator',
        'enabled': true,
        'installed': true,
        'source': '@acme/translator',
        'rows': [
          {'rowId': _ns, 'moduleName': '@acme/translator', 'entryId': 'include:translator'},
        ],
      }),
    ]);
    container = ProviderContainer(
      overrides: [
        pluginConfigApiProvider.overrideWithValue(api),
        pluginConfigScopeProvider.overrideWithValue(scope),
        activeConnectionProvider.overrideWithValue(const AsyncData(null)),
      ],
    );
    addTearDown(container.dispose);
    final listener = container.listen(pluginConfigProvider, (_, _) {});
    addTearDown(listener.close);
    await container.read(pluginConfigProvider.future);
    controller = container.read(pluginConfigProvider.notifier);
    await controller.load(_ns);
    expect(state().settingsFor(_ns).valueOf(_language), 'initial');
  });

  test('a late refresh cannot replace a newer confirmed form', () async {
    final oldRead = api.hold();
    final oldRefresh = controller.refresh();
    await oldRead.entered.future;

    api.current = _form('latest', 2);
    final newRead = api.hold();
    final newRefresh = controller.refresh();
    await newRead.entered.future;
    newRead.finish();
    await newRefresh;
    expect(state().settingsFor(_ns).valueOf(_language), 'latest');
    expect(state()[_ns]!.revision, 'r2');

    oldRead.finish();
    await oldRefresh;
    expect(state().settingsFor(_ns).valueOf(_language), 'latest');
    expect(state()[_ns]!.revision, 'r2');
    expect(api.reads, 3);
  });

  test('ordinary sequential refreshes still publish and preserve held edits', () async {
    expect(await controller.set(_language, 'held'), isTrue);
    expect(state().hasDraft(_ns), isTrue);
    api.current = _form('current', 2);
    await controller.refresh();
    expect(state()[_ns]!.revision, 'r2');
    expect(state().settingsFor(_ns).valueOf(_language), 'held');
    expect(state().hasDraft(_ns), isTrue);
    controller.discard(_ns);
    expect(state().settingsFor(_ns).valueOf(_language), 'current');
    api.current = _form('later', 3);
    await controller.refresh();
    expect(state()[_ns]!.revision, 'r3');
    expect(state().settingsFor(_ns).valueOf(_language), 'later');
    expect(api.reads, 3);
  });
}
