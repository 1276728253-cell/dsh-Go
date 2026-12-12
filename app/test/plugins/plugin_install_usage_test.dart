import 'package:dsh_app/state/android_features.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_app/state/plugins_state.dart';
import 'package:dsh_app/usage/usage_ledger.dart' show UsageBuild;
import 'package:dsh_app/usage/usage_stats.dart';
import 'package:dsh_app/usage/usage_v4_ledger.dart' show UsageV4Ledger, usageV4Day;
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../usage/support.dart' show FakeUsageHttp, usageOverrides;
import 'support/fake_plugin_host.dart';

class _NoLocalUsageConnection extends LocalConnectionController {
  @override
  Future<HostConnection?> build() async => null;
}

void main() {
  for (final missingResult in [true, false]) {
    testWidgets(
      missingResult
          ? 'a lost install result is counted as unknown'
          : 'an explicit failure with an unknown diagnostic stays failed',
      (tester) async {
        final wasActive = UsageBuild.active;
        UsageBuild.active = true;
        SharedPreferences.setMockInitialValues({});
        final now = DateTime.utc(2026, 11, 20, 8);
        final carrier = FakePluginCarrier();
        carrier.handlers['pluginManager/listBundles'] = (_) => <Object?>[];
        if (missingResult) {
          carrier.handlers['pluginManager/installBundle'] = (_) => throw const DshTransportException('socket closed');
          carrier.handlers['pluginManager/waitForInstall'] = (_) => null;
        } else {
          carrier.handlers['pluginManager/installBundle'] = (_) => installResult(
            application: 'failed',
            error: {'code': 'operation-error', 'diagnostic': 'Installation failed.'},
          );
        }
        final client = DshClient.withCarrier(carrier);
        final container = ProviderContainer(
          overrides: [
            ...pluginOverrides(fakeHost(client, kind: HostKind.ssh)),
            ...usageOverrides(clock: () => now, http: FakeUsageHttp(), onResumes: (_) {}),
            operatingSystemProvider.overrideWithValue('android'),
            localConnectionProvider.overrideWith(_NoLocalUsageConnection.new),
          ],
        );
        try {
          await client.mux.ready(timeout: const Duration(seconds: 2));
          container.read(usageStatsProvider);
          await tester.pump();
          await tester.pump();
          expect(container.read(usageStatsProvider).collecting, isTrue);
          expect(container.read(usageStatsProvider.notifier).observesChatLogUsage, isTrue);
          container.listen(pluginInstallsProvider, (_, _) {});

          final job = await container
              .read(pluginInstallsProvider.notifier)
              .install(const PluginInstallRequest(name: 'novel-writer', spec: 'novel-writer@1.0.2'));
          expect(job.phase, PluginInstallPhase.failed);
          expect(job.failure!.kind, missingResult ? PluginFailureKind.resultUnknown : PluginFailureKind.unknown);
          expect(carrier.argsOf('pluginManager/installBundle'), hasLength(1));
          expect(carrier.argsOf('pluginManager/waitForInstall'), missingResult ? hasLength(1) : isEmpty);
          if (missingResult) {
            expect(carrier.argsOf('pluginManager/waitForInstall').single['requestId'], job.requestId);
          }

          // Read the real controller's persisted ledger after its debounce.
          await tester.pump(UsageStatsController.saveDebounce);
          await tester.pump();
          final prefs = await SharedPreferences.getInstance();
          final saved = prefs.getString(UsageStatsController.v4LedgerKey);
          expect(saved, isNotNull);
          final ledger = UsageV4Ledger.decode(saved);
          final bins = ledger.days[usageV4Day(now)]!.operations[UsageOperation.pluginInstall]!;
          expect(bins.take(5), missingResult ? [1, 0, 0, 0, 1] : [1, 0, 1, 0, 0]);
          expect(bins.skip(5), everyElement(0));
        } finally {
          container.dispose();
          await client.close();
          UsageBuild.active = wasActive;
        }
      },
    );
  }
}
