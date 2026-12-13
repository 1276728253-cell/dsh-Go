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
const _threads = FieldRef(_ns, ['threads']);

PluginConfigForm _form(String language, int threads, int revision) =>
    PluginConfigForm(
      SettingsNamespaceView.fromJson({
        'ns': _ns,
        'schema': {
          'uid': 1,
          'refs': {
            '1': {
              'type': 'object',
              'dict': {'targetLanguage': 2, 'threads': 3},
            },
            '2': {
              'type': 'string',
              'meta': {'default': 'initial', 'volatile': true},
            },
            '3': {
              'type': 'number',
              'meta': {'default': 1},
            },
          },
        },
        'value': {'targetLanguage': language, 'threads': threads},
        'user': {'targetLanguage': language, 'threads': threads},
        'base': {'targetLanguage': 'initial', 'threads': 1},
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
  PluginConfigForm current = _form('initial', 1, 1);
  final _held = Queue<_Read>();
  final applied = Completer<void>();
  Completer<void>? acknowledgement;
  int writes = 0;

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
    final snapshot = current;
    if (_held.isEmpty) return snapshot;
    final request = _held.removeFirst()..snapshot = snapshot;
    request.entered.complete();
    return request.result.future;
  }

  @override
  Future<Map<String, CredentialStatus>> describeCredentials(
    Set<String> refs,
  ) async {
    expect(refs, isEmpty);
    return {};
  }

  @override
  Stream<PluginConfigEvent> apply(
    String ns,
    List<SettingsOp> ops, {
    Object? revision,
  }) async* {
    expect(ns, _ns);
    writes++;
    if (revision != current.revision) {
      throw const PluginConfigFailure(
        PluginConfigFailureKind.conflict,
        'entry changed',
      );
    }
    yield const PluginConfigProgress(PluginConfigStep.saving);
    var language = lookupPath(current.view.value, _language.path).$2 as String;
    var threads = lookupPath(current.view.value, _threads.path).$2 as int;
    for (final op in ops) {
      expect(op.op, 'set');
      if (op.path.single == 'targetLanguage') {
        language = op.value as String;
      } else {
        expect(op.path, ['threads']);
        threads = op.value as int;
      }
    }
    final next = current = _form(language, threads, current.view.revision + 1);
    if (!applied.isCompleted) applied.complete();
    await acknowledgement?.future;
    yield PluginConfigApplied(next);
  }

  @override
  Future<void> setCredential(String ref, String value) =>
      throw UnsupportedError('credential outside probe');
  @override
  Future<void> clearCredential(String ref) =>
      throw UnsupportedError('credential outside probe');
}

void main() {
  late _Api api;
  late ProviderContainer container;
  late PluginConfigController controller;
  PluginConfigState state() => container.read(pluginConfigProvider).value!;

  Future<void> revisionIs(String revision) async {
    final confirmed = Completer<void>();
    final listener = container.listen(pluginConfigProvider, (_, next) {
      if (next.value?[_ns]?.revision == revision && !confirmed.isCompleted)
        confirmed.complete();
    }, fireImmediately: true);
    try {
      await confirmed.future;
    } finally {
      listener.close();
    }
  }

  setUp(() async {
    api = _Api();
    final scope = PluginConfigScope.of([
      PluginBundle.fromJson({
        'name': '@acme/translator',
        'enabled': true,
        'installed': true,
        'source': '@acme/translator',
        'rows': [
          {
            'rowId': _ns,
            'moduleName': '@acme/translator',
            'entryId': 'include:translator',
          },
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
  });

  test(
    'a refresh begun before a live acknowledgement cannot undo it',
    () async {
      final oldRead = api.hold();
      final refresh = controller.refresh();
      await oldRead.entered.future;
      expect(await controller.set(_language, 'saved'), isTrue);
      expect(state()[_ns]!.revision, 'r2');
      expect(state().pending, isEmpty);

      api.current = _form('saved', 4, 3);
      final followup = api.hold();
      oldRead.finish();
      await refresh;
      expect(state().settingsFor(_ns).valueOf(_language), 'saved');
      expect(state()[_ns]!.revision, 'r2');

      // A superseded read still leads to an ordinary refresh of other fields.
      await followup.entered.future;
      followup.finish();
      await revisionIs('r3');
      expect(state().settingsFor(_ns).valueOf(_threads), 4);
      expect(api.writes, 1);
    },
  );

  test(
    'a refresh begun before a held save cannot undo its applied form',
    () async {
      expect(await controller.set(_threads, 4), isTrue);
      final oldRead = api.hold();
      final refresh = controller.refresh();
      await oldRead.entered.future;
      expect(await controller.save(_ns), isTrue);
      expect(state().hasDraft(_ns), isFalse);
      expect(state().jobOf(_ns)!.done, isTrue);
      oldRead.finish();
      await refresh;
      expect(state().settingsFor(_ns).valueOf(_threads), 4);
      expect(state()[_ns]!.revision, 'r2');
      expect(state().hasDraft(_ns), isFalse);
    },
  );

  test(
    'a late refresh cannot undo the form confirmed by a conflict read',
    () async {
      final oldRead = api.hold();
      final refresh = controller.refresh();
      await oldRead.entered.future;
      api.current = _form('external', 1, 2);
      expect(await controller.set(_language, 'mine'), isFalse);
      expect(state().settingsFor(_ns).valueOf(_language), 'external');
      expect(state().errors[_language.key], 'entry changed');
      oldRead.finish();
      await refresh;
      expect(state().settingsFor(_ns).valueOf(_language), 'external');
      expect(state()[_ns]!.revision, 'r2');
      expect(state().errors[_language.key], 'entry changed');
      expect(api.writes, 1);
    },
  );

  test(
    'a current refresh may publish while a live acknowledgement is pending',
    () async {
      api.acknowledgement = Completer<void>();
      final writing = controller.set(_language, 'saved');
      await api.applied.future;
      await controller.refresh();
      expect(state()[_ns]!.revision, 'r2');
      expect(state().settingsFor(_ns).valueOf(_language), 'saved');
      expect(state().pending, isNotEmpty);
      api.acknowledgement!.complete();
      expect(await writing, isTrue);
      expect(state()[_ns]!.revision, 'r2');
      expect(state().pending, isEmpty);
      expect(state().errors, isEmpty);
    },
  );
}
