import 'dart:async';

import 'package:dsh_app/share_code/share_code_state.dart';
import 'package:dsh_app/share_code/share_import.dart';
import 'package:dsh_app/share_code/share_models.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_app/state/plugins_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../plugins/support/fake_plugin_host.dart';
import 'support/fake_engine.dart' show FakeShareNet;

void main() {
  testWidgets('queued import reports an in-flight uninstall and continues later steps', (tester) async {
    SharedPreferences.setMockInitialValues({});
    const first = 'dsh-approval-gate';
    const next = 'novel-writer';
    final carrier = FakePluginCarrier();
    final client = DshClient.withCarrier(carrier);
    final host = fakeHost(client, kind: HostKind.ssh);
    final container = ProviderContainer(overrides: pluginOverrides(host));
    final removalResponse = Completer<Object?>();
    var inventory = <Object?>[bundleJson(first, version: '0.3.0')];
    Future<void>? importing;

    void finishRemoval() {
      if (removalResponse.isCompleted) return;
      inventory = inventory.where((b) => (b as Map)['name'] != first).toList();
      removalResponse.complete({'stage': 'remove', 'target': first, 'changed': true, 'application': 'applied'});
    }

    carrier.handlers['pluginManager/listBundles'] = (_) => inventory;
    carrier.handlers['pluginManager/removeBundle'] = (_) => removalResponse.future;
    carrier.handlers['agentPresets/list'] = (_) => {'presets': <Object?>[]};
    carrier.handlers['settings/describe'] = (_) => {'writable': true, 'namespaces': <Object?>[]};

    try {
      container.read(installedPluginsProvider);
      await tester.pump();
      expect(container.read(installedPluginsProvider).hasValue, isTrue);
      final installed = container.read(installedPluginsProvider).value!.single;
      final removal = container.read(installedPluginsProvider.notifier).scheduleRemoval(installed);
      final plan = await planImport(
        const ProfileShare(
          plugins: [
            SharedPlugin(name: first, source: PluginSourceKind.npm, spec: 'dsh-approval-gate@0.4.0', version: '0.4.0'),
            SharedPlugin(name: next, source: PluginSourceKind.npm, spec: 'novel-writer@1.0.2', version: '1.0.2'),
          ],
        ),
        ImportTarget(host, isActive: true),
        net: FakeShareNet(),
      );
      expect(plan.changes.map((c) => c.kind), [ChangeKind.upgrade, ChangeKind.install]);
      expect(plan.defaultSelection, {'plugin:$first', 'plugin:$next'});

      await tester.pump(InstalledPluginsController.removalUndoWindow);
      expect(carrier.argsOf('pluginManager/removeBundle').single['name'], first);
      expect(removal.canUndo, isFalse);
      expect(removalResponse.isCompleted, isFalse);

      carrier.handlers['pluginManager/installBundle'] = (_) async {
        // A later write can wait behind the Host's removal lock.
        await removal.done;
        inventory.add(bundleJson(next, version: '1.0.2'));
        return installResult(target: next);
      };
      final runner = container.read(pluginRunnerFactoryProvider)(container, plan.target!);
      expect(runner, isA<QueuedPluginRunner>());
      final transitions = <String, List<ImportStepState>>{};
      ImportResult? result;
      Object? applyError;
      importing =
          applyImport(
            plan,
            plan.defaultSelection,
            runner: runner,
            onStep: (id, status) => (transitions[id] ??= []).add(status.state),
          ).then<void>(
            (value) {
              result = value;
            },
            onError: (Object error, StackTrace stack) {
              applyError = error;
            },
          );
      await tester.pump();
      final beforeRemovalFinished = List<ImportStepState>.of(transitions['plugin:$first'] ?? []);
      finishRemoval();
      await tester.pump();
      await importing;

      expect(applyError, isNull);
      expect(beforeRemovalFinished, [ImportStepState.running, ImportStepState.failed]);
      final completed = result!;
      expect(completed.statuses['plugin:$first']!.state, ImportStepState.failed);
      expect(completed.statuses['plugin:$first']!.message, isNotEmpty);
      expect(completed.statuses['plugin:$next']!.state, ImportStepState.done);
      expect(transitions['plugin:$next'], [ImportStepState.running, ImportStepState.done]);
      expect(completed.failed, 1);
      expect(completed.done, 1);
      expect(completed.needsRestart, isFalse);
      expect(carrier.argsOf('pluginManager/removeBundle'), hasLength(1));
      expect(carrier.argsOf('pluginManager/installBundle').map((a) => a['spec']), ['novel-writer@1.0.2']);
      expect(container.read(pluginInstallsProvider).containsKey(first), isFalse);
    } finally {
      finishRemoval();
      await tester.pump();
      final pending = importing;
      if (pending != null) await pending;
      container.dispose();
      await client.close();
    }
  });
}
