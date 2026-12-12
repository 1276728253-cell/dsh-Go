import 'package:dsh_app/l10n/l10n.dart';
import 'package:dsh_app/plugins/seams/seams.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_app/state/locale_state.dart';
import 'package:dsh_app/state/plugin_config/plugin_config_state.dart';
import 'package:dsh_app/ui/common/list_page_row.dart';
import 'package:dsh_app/ui/plugins/config/plugin_config_page.dart';
import 'package:dsh_app/ui/theme/theme.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../support/test_fonts.dart' show withTestFonts;
import '../seats/support.dart';
import '../support/fake_plugin_host.dart' show bundleJson;

const _first = 'native-a';
const _second = 'native-b';
const _titles = {
  _first: {'zh': '第一项', 'en': 'First entry'},
  _second: {'zh': '第二项', 'en': 'Second entry'},
};

class _Config extends PluginConfigController {
  _Config(this.config);
  final PluginConfigState config;

  @override
  Future<PluginConfigState?> build() async => config;
}

Future<ProviderContainer> _pump(WidgetTester tester, List<String> namespaces) async {
  final bundle = PluginBundle.fromJson({
    ...bundleJson(probe, title: {'zh': '插件设置', 'en': 'Plugin settings'}),
    'rows': [
      for (final ns in namespaces)
        {
          'rowId': ns,
          'moduleName': probe,
          'entryId': 'include:$ns',
          'meta': {'title': _titles[ns]},
        },
    ],
  });
  final views = {
    for (final ns in namespaces)
      ns: SettingsNamespaceView.fromJson({
        'ns': ns,
        'schema': {
          'type': 'object',
          'dict': {
            'enabled': {'type': 'boolean'},
          },
        },
        'value': {'enabled': true},
        'revision': 1,
      }),
  };
  // Older hosts have no occupancy report; keep the real inventory inference
  // and standard adapter registry on the path from PluginSeat to the page.
  final inventory = SeatInventory.from(
    ClientInventory.combine(
      bundles: [bundle],
      boot: const WebBootGraph(
        rev: 'legacy-boot',
        entries: [WebBootEntry(id: probe)],
      ),
    ),
    namespaces: views,
    webReachable: true,
  );
  final config = PluginConfigState(
    forms: {for (final entry in views.entries) entry.key: PluginConfigForm(entry.value, allLive: true)},
    scope: PluginConfigScope.of([bundle]),
  );
  final container = ProviderContainer(
    overrides: [
      ...seatOverrides(inventory: inventory, host: const HostRef.ssh('locale-test'), bundles: [bundle]),
      activeConnectionProvider.overrideWithValue(const AsyncData(null)),
      seatOverridesProvider.overrideWithValue(SeatOverrides.none),
      pluginConfigProvider.overrideWith(() => _Config(config)),
    ],
  );
  addTearDown(container.dispose);
  await container.read(appLanguageProvider.notifier).set(AppLanguage.en);
  await tester.pumpWidget(
    UncontrolledProviderScope(
      container: container,
      child: Consumer(
        builder: (context, ref, child) {
          final locale = ref.watch(appLanguageProvider).locale!;
          AppLocale.use(locale);
          return MaterialApp(
            theme: withTestFonts(buildLightTheme()),
            locale: locale,
            supportedLocales: AppLocale.supported,
            localizationsDelegates: L10n.localizationsDelegates,
            home: const Scaffold(
              body: PluginSeat(slot: Slots.bundleConfig, placement: SeatPlacement.row, package: probe),
            ),
          );
        },
      ),
    ),
  );
  await tester.pumpAndSettle();
  expect(find.byType(SchemaConfigSeat), findsOneWidget);
  return container;
}

Finder _rows() => find.descendant(of: find.byType(SchemaConfigSeat), matching: find.byType(ListPageRow));

Future<void> _expectPage(WidgetTester tester, String ns, String title) async {
  await tester.pumpAndSettle();
  final page = tester.widget<PluginConfigPage>(find.byType(PluginConfigPage));
  expect((page.ns, page.title), (ns, title));
  expect(find.text(title), findsWidgets);
  await tester.pageBack();
  await tester.pumpAndSettle();
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  tearDown(() => AppLocale.use(AppLocale.zhCN));

  testWidgets('single namespace opens the bundle title in the current app language', (tester) async {
    final container = await _pump(tester, [_first]);
    for (final (language, title) in [(AppLanguage.en, 'Plugin settings'), (AppLanguage.zh, '插件设置')]) {
      await container.read(appLanguageProvider.notifier).set(language);
      await tester.pumpAndSettle();
      expect(_rows(), findsOneWidget);
      await tester.tap(_rows());
      await _expectPage(tester, _first, title);
    }
    expect(tester.takeException(), isNull);
  });

  testWidgets('multiple namespaces show and open row titles in the current app language', (tester) async {
    final container = await _pump(tester, [_first, _second]);
    for (final (language, titles) in [
      (AppLanguage.en, ['First entry', 'Second entry']),
      (AppLanguage.zh, ['第一项', '第二项']),
    ]) {
      await container.read(appLanguageProvider.notifier).set(language);
      await tester.pumpAndSettle();
      expect(tester.widgetList<ListPageRow>(_rows()).map((row) => row.title), titles);
      await tester.tap(_rows().last);
      await _expectPage(tester, _second, titles.last);
    }
    expect(tester.takeException(), isNull);
  });
}
