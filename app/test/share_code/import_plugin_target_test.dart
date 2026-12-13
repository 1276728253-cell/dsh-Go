import 'dart:async';

import 'package:dsh_app/share_code/share_code_state.dart';
import 'package:dsh_app/share_code/share_import.dart';
import 'package:dsh_app/share_code/share_models.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_app/state/plugins_state.dart';
import 'package:dsh_app/state/read_list_identity.dart';
import 'package:dsh_app/usage/usage_stats.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../plugins/plugin_install_result_owner_test.dart' show flush;
import '../plugins/support/fake_plugin_host.dart';
import '../state/read_list_refresh_test.dart' show FixedHost, SwitchConnection, switchConnectionProvider;
import 'support/fake_engine.dart' show FakeShareNet;

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({UsageStatsController.enabledKey: false}));

  const share = ProfileShare(
    plugins: [
      SharedPlugin(name: 'first-plugin', source: PluginSourceKind.npm, version: '1.0.0', spec: 'first-plugin@1.0.0'),
      SharedPlugin(name: 'next-plugin', source: PluginSourceKind.npm, version: '2.0.0', spec: 'next-plugin@2.0.0'),
    ],
  );

  for (final switchHost in [false, true]) {
    test('import plugin writes keep their target: switch=$switchHost', () async {
      final a = FakePluginCarrier();
      final b = FakePluginCarrier();
      final ac = DshClient.withCarrier(a);
      final bc = DshClient.withCarrier(b);
      addTearDown(ac.close);
      addTearDown(bc.close);
      final ah = fakeHost(ac, label: 'A');
      final bh = fakeHost(bc, kind: HostKind.ssh, label: 'B');
      final firstReply = Completer<Object?>();
      for (final carrier in [a, b]) {
        carrier.handlers['pluginManager/listBundles'] = (_) => [bundleJson('next-plugin', version: '1.0.0')];
        carrier.handlers['agentPresets/list'] = (_) => {'presets': <Object?>[]};
        carrier.handlers['settings/describe'] = (_) => {'writable': true, 'namespaces': <Object?>[]};
        carrier.handlers['pluginManager/removeBundle'] = (args) => installResult(target: args['name'] as String);
        carrier.handlers['pluginManager/installBundle'] = (args) =>
            installResult(target: (args['spec'] as String).split('@').first);
      }
      a.handlers['pluginManager/installBundle'] = (args) =>
          args['spec'] == 'first-plugin@1.0.0' ? firstReply.future : installResult(target: 'next-plugin');
      final c = ProviderContainer(
        overrides: [
          activeHostProvider.overrideWith(FixedHost.new),
          switchConnectionProvider.overrideWith(() => SwitchConnection(ah)),
          activeConnectionProvider.overrideWith((ref) => ref.watch(switchConnectionProvider)),
          readListIdentityProvider.overrideWithValue(null),
          localSafeModeProvider.overrideWithValue(false),
        ],
      );
      addTearDown(c.dispose);
      c.listen(pluginInstallsProvider, (_, _) {});
      final controller = c.read(pluginInstallsProvider.notifier);
      final target = ImportTarget(ah, isActive: true);
      final plan = await planImport(share, target, net: FakeShareNet());
      expect(plan.changes.map((step) => step.kind), [ChangeKind.install, ChangeKind.upgrade]);
      final runner = c.read(pluginRunnerFactoryProvider)(c, target);
      expect(runner, isA<QueuedPluginRunner>());
      final pending = applyImport(plan, plan.defaultSelection, runner: runner);
      await flush(c);
      expect(a.argsOf('pluginManager/installBundle').map((args) => args['spec']), ['first-plugin@1.0.0']);
      expect(a.argsOf('pluginManager/removeBundle'), isEmpty);
      expect(b.argsOf('pluginManager/installBundle'), isEmpty);

      if (switchHost) {
        // Keep the first request in flight while the visible queue follows B.
        c.read(activeHostProvider.notifier).select(const HostRef.ssh('fake-host'));
        c.read(switchConnectionProvider.notifier).set(bh);
        await flush(c);
        expect(c.read(pluginHostProvider)!.client, same(bc));
        expect(c.read(pluginInstallsProvider.notifier), same(controller));
      }

      firstReply.complete(installResult(target: 'first-plugin'));
      final result = await pending.timeout(const Duration(seconds: 2));
      await flush(c);
      expect(result.statuses['plugin:first-plugin']!.state, ImportStepState.done);
      expect(b.argsOf('pluginManager/removeBundle'), isEmpty, reason: 'the import selected A, including its upgrades');
      expect(b.argsOf('pluginManager/installBundle'), isEmpty, reason: 'later import steps must not follow active B');

      if (switchHost) {
        expect(a.argsOf('pluginManager/installBundle').map((args) => args['spec']), ['first-plugin@1.0.0']);
        expect(a.argsOf('pluginManager/removeBundle'), isEmpty);
        expect(result.statuses['plugin:next-plugin']!.state, ImportStepState.failed);
        expect(result.done, 1);
        expect(result.failed, 1);
      } else {
        expect(a.argsOf('pluginManager/installBundle').map((args) => args['spec']), [
          'first-plugin@1.0.0',
          'next-plugin@2.0.0',
        ]);
        expect(a.argsOf('pluginManager/removeBundle').single['name'], 'next-plugin');
        expect(result.statuses['plugin:next-plugin']!.state, ImportStepState.done);
        expect(result.done, 2);
        expect(result.failed, 0);
      }
    });
  }

  test('import runner rejects a changed host before a queued rebuild', () async {
    final a = FakePluginCarrier();
    final b = FakePluginCarrier();
    final ac = DshClient.withCarrier(a);
    final bc = DshClient.withCarrier(b);
    addTearDown(ac.close);
    addTearDown(bc.close);
    for (final carrier in [a, b]) {
      carrier.handlers['pluginManager/listBundles'] = (_) => <Object?>[];
      carrier.handlers['pluginManager/removeBundle'] = (args) => installResult(target: args['name'] as String);
      carrier.handlers['pluginManager/installBundle'] = (_) => installResult(target: 'next-plugin');
    }
    final ah = fakeHost(ac, label: 'A');
    final c = ProviderContainer(
      overrides: [
        activeHostProvider.overrideWith(FixedHost.new),
        switchConnectionProvider.overrideWith(() => SwitchConnection(ah)),
        activeConnectionProvider.overrideWith((ref) => ref.watch(switchConnectionProvider)),
        readListIdentityProvider.overrideWithValue(null),
        localSafeModeProvider.overrideWithValue(false),
      ],
    );
    addTearDown(c.dispose);
    c.listen(pluginInstallsProvider, (_, _) {});
    final runner = c.read(pluginRunnerFactoryProvider)(c, ImportTarget(ah, isActive: true));
    expect(runner, isA<QueuedPluginRunner>());

    c.read(activeHostProvider.notifier).select(const HostRef.ssh('fake-host'));
    c.read(switchConnectionProvider.notifier).set(fakeHost(bc, kind: HostKind.ssh, label: 'B'));
    // No pump or queue read: enqueue must observe the changed owner itself.
    final outcome = await runner
        .install(const PluginInstallRequest(name: 'next-plugin', spec: 'next-plugin@2.0.0', replaceInstalled: true))
        .timeout(const Duration(seconds: 2));
    expect(outcome.ok, isFalse);
    for (final carrier in [a, b]) {
      expect(carrier.argsOf('pluginManager/removeBundle'), isEmpty);
      expect(carrier.argsOf('pluginManager/installBundle'), isEmpty);
    }
  });
}
