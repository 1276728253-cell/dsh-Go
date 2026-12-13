import 'dart:async';

import 'package:dsh_app/share_code/share_code_state.dart';
import 'package:dsh_app/share_code/share_import.dart';
import 'package:dsh_app/share_code/share_models.dart';
import 'package:dsh_app/state/plugins_state.dart';
import 'package:dsh_app/usage/usage_stats.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../plugins/plugin_install_result_owner_test.dart' show flush;
import '../plugins/support/fake_plugin_host.dart';
import 'support/fake_engine.dart' show FakeShareNet;

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({UsageStatsController.enabledKey: false}));

  for (final wantedVersion in ['1.0.0', '2.0.0']) {
    test('queued import only accepts its requested specification: $wantedVersion', () async {
      const name = 'shared-version-plugin';
      final firstShare = PluginShare(
        SharedPlugin.fromInstalledSource(name: name, source: '$name@1.0.0', version: '1.0.0')!,
      );
      final nextShare = PluginShare(
        SharedPlugin.fromInstalledSource(name: name, source: '$name@$wantedVersion', version: wantedVersion)!,
      );
      final carrier = FakePluginCarrier();
      final client = DshClient.withCarrier(carrier);
      addTearDown(client.close);
      final host = fakeHost(client);
      final c = ProviderContainer(overrides: pluginOverrides(host));
      addTearDown(c.dispose);
      c.listen(pluginInstallsProvider, (_, _) {});
      final target = ImportTarget(host, isActive: true);
      final net = FakeShareNet();
      final reply = Completer<Object?>();
      final installed = {...installResult(target: name), 'version': '1.0.0'};
      final imports = <Future<ImportResult>>[];
      addTearDown(() async {
        // Release the controlled request even when an earlier assertion fails.
        if (!reply.isCompleted) reply.complete(installed);
        await Future.wait(imports).timeout(const Duration(seconds: 2));
      });
      carrier.handlers['pluginManager/listBundles'] = (_) => <Object?>[];
      carrier.handlers['pluginManager/installBundle'] = (_) => reply.future;

      final firstPlan = await planImport(firstShare, target, net: net);
      expect(firstPlan.changes.single.kind, ChangeKind.install);
      final firstRunner = c.read(pluginRunnerFactoryProvider)(c, target);
      expect(firstRunner, isA<QueuedPluginRunner>());
      final first = applyImport(firstPlan, firstPlan.defaultSelection, runner: firstRunner);
      imports.add(first);
      await flush(c);
      expect(carrier.argsOf('pluginManager/installBundle').single['spec'], '$name@1.0.0');
      final running = c.read(pluginInstallsProvider)[name]!;
      expect(running.isActive, isTrue);
      expect(running.request.spec, '$name@1.0.0');

      // A second share is planned independently while the first install waits.
      final nextPlan = await planImport(nextShare, target, net: net);
      expect(nextPlan.changes.single.kind, ChangeKind.install);
      expect(nextPlan.changes.single.installSpec, '$name@$wantedVersion');
      final nextRunner = c.read(pluginRunnerFactoryProvider)(c, target);
      expect(nextRunner, isA<QueuedPluginRunner>());
      var nextFinished = false;
      final next = applyImport(nextPlan, nextPlan.defaultSelection, runner: nextRunner).then((result) {
        nextFinished = true;
        return result;
      });
      imports.add(next);
      await flush(c);
      expect(nextFinished, isFalse, reason: 'the name-based queue reuses the unresolved job');
      expect(carrier.argsOf('pluginManager/installBundle'), hasLength(1));
      expect(c.read(pluginInstallsProvider)[name]!.requestId, running.requestId);

      reply.complete(installed);
      final results = await Future.wait(imports).timeout(const Duration(seconds: 2));
      expect(results.first.statuses['plugin:$name']!.state, ImportStepState.done);
      expect(results.first.done, 1);
      expect(results.first.failed, 0);
      if (wantedVersion == '1.0.0') {
        expect(results.last.statuses['plugin:$name']!.state, ImportStepState.done);
        expect(results.last.done, 1);
        expect(results.last.failed, 0);
      } else {
        expect(results.last.statuses['plugin:$name']!.state, ImportStepState.failed);
        expect(results.last.done, 0);
        expect(results.last.failed, 1);
      }
      expect(carrier.argsOf('pluginManager/installBundle').map((args) => args['spec']), ['$name@1.0.0']);
      expect(carrier.argsOf('pluginManager/removeBundle'), isEmpty);
    });
  }
}
