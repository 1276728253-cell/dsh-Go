// Custom MCP servers on 连接器与 MCP: the Connectors bundle is switched on by
// the first change, the form sends the whole draft with the revision it was
// made on, a stored secret stays a reference, rows switch and delete by id,
// and the import sends each pick's id and digest.

import 'dart:async';

import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/web_target.dart';
import 'package:dsh_app/ui/plugins/connectors_page.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../chat/support/harness.dart';
import 'support/fake_plugin_host.dart';

class _Host extends FakePluginCarrier {
  final streams = _Streams();

  /// Whether the Connectors bundle (and its service) is on.
  bool enabled = true;
  String revision = 'r1';
  List<Object?> rows = [];
  List<Object?> running = [];

  @override
  Future<DshMuxLink> openLink(MuxOptions options) async => streams..host = this;
}

class _Streams extends FakeMuxLink {
  late _Host host;
  late DshMuxFrameHandler _frame;

  @override
  void start({required DshMuxFrameHandler onFrame, required DshMuxLossHandler onLost}) {
    _frame = onFrame;
    super.start(onFrame: onFrame, onLost: onLost);
  }

  @override
  void open(String streamId, String endpoint, Map<String, Object?> payload) {
    super.open(streamId, endpoint, payload);
    scheduleMicrotask(() {
      switch (endpoint) {
        case 'connectors/watchServers' when !host.enabled:
          _frame({
            'type': 'error',
            'streamId': streamId,
            'error': {
              'code': 'gateway/invocation-unavailable',
              'message': 'absent',
              'details': {'endpoint': endpoint},
            },
          });
        case 'connectors/watchServers':
          _item(streamId, {'available': true, 'revision': host.revision, 'servers': host.rows});
        case 'mcpManager/watch':
          _item(streamId, host.running);
        case 'connectorAccounts/watch':
          _item(streamId, {'accounts': []});
      }
    });
  }

  void _item(String id, Object? value) => _frame({'type': 'item', 'streamId': id, 'value': value});
}

const _docs = {
  'id': 'mcp-server-docs',
  'name': 'docs',
  'inherited': false,
  'state': 'on',
  'raw': {
    'serverName': 'docs',
    'transport': 'streamable-http',
    'url': 'https://mcp.example.com/v1',
    'headers': {'Authorization': r'Bearer ${credential:MCP_DOCS_TOKEN}'},
  },
};

void main() {
  setUpAll(loadTestFonts);
  late _Host host;
  late DshClient client;

  setUp(() {
    host = _Host();
    client = DshClient.withCarrier(host);
    host.handlers['pluginManager/listBundles'] = (_) => [
      {'name': connectorsBundle, 'installed': true, 'enabled': host.enabled},
    ];
    host.handlers['pluginManager/setBundleEnabled'] = (args) {
      host.enabled = args['enabled'] == true;
      return {'application': 'applied', 'changed': true};
    };
    host.handlers['connectors/saveServer'] = (_) => null;
    host.handlers['connectors/setServerEnabled'] = (_) => null;
    host.handlers['connectors/removeServer'] = (_) => null;
  });
  tearDown(() => client.close());

  Future<void> show(WidgetTester tester) async {
    usePhoneView(tester);
    await client.mux.ready();
    await tester.pumpWidget(
      testApp(
        const ConnectorsPage(),
        overrides: [activeConnectionProvider.overrideWithValue(AsyncData(fakeHost(client)))],
      ),
    );
    await pumpFrames(tester);
  }

  Future<void> tapShown(WidgetTester tester, Finder finder) async {
    await tester.ensureVisible(finder);
    await pumpFrames(tester, 2);
    await tester.tap(finder);
    await pumpFrames(tester);
  }

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox.shrink());
    await pumpFrames(tester, 2);
  }

  testWidgets('adding a local command switches the bundle on, then saves the whole draft', (tester) async {
    host.enabled = false;
    await show(tester);
    expect(find.text('在网页版管理官方连接器'), findsOneWidget);
    await tester.tap(find.text('添加 MCP 服务器'));
    await pumpFrames(tester);
    expect(host.argsOf('pluginManager/setBundleEnabled').single, {'name': connectorsBundle, 'enabled': true});
    expect(find.text('名称保存后不能改'), findsNothing);

    await tester.enterText(find.byKey(const ValueKey('mcp-name')), 'docs');
    await tester.tap(find.text('本地命令'));
    await pumpFrames(tester);
    expect(find.text('命令以你的权限在主机上运行，不在沙箱里'), findsOneWidget);
    await tester.enterText(find.byKey(const ValueKey('mcp-command')), 'npx');
    for (final (index, arg) in ['-y', '@acme/docs-mcp'].indexed) {
      await tapShown(tester, find.text('添加参数'));
      await tester.enterText(find.byKey(ValueKey('mcp-arg-$index')), arg);
    }
    await tapShown(tester, find.text('添加环境变量'));
    await tester.enterText(find.byKey(const ValueKey('mcp-env-key-0')), 'API_KEY');
    await tester.enterText(find.byKey(const ValueKey('mcp-env-value-0')), 'fixture-key');
    await tapShown(tester, find.text('添加环境变量'));
    await tester.enterText(find.byKey(const ValueKey('mcp-env-key-1')), 'REGION');
    await tester.enterText(find.byKey(const ValueKey('mcp-env-value-1')), 'cn');
    await pumpFrames(tester);
    await tester.tap(find.text('保存'));
    await pumpFrames(tester);

    expect(host.argsOf('connectors/saveServer').single, {
      'draft': {
        'name': 'docs',
        'transport': 'stdio',
        'url': '',
        'headers': [],
        'command': 'npx',
        'args': ['-y', '@acme/docs-mcp'],
        // A secret-looking name starts out a secret; the rest stay plain.
        'env': [
          {'key': 'API_KEY', 'value': 'fixture-key', 'secret': true},
          {'key': 'REGION', 'value': 'cn', 'secret': false},
        ],
        'cwd': '',
        'auth': 'none',
        'token': '',
        'clientId': '',
        'scope': '',
      },
      'revision': 'r1',
    });
    expect(find.text('添加 MCP 服务器'), findsOneWidget);
    await close(tester);
  });

  testWidgets('rows switch by id; an edit keeps the stored token by reference; a conflict says so', (tester) async {
    host.rows = [
      _docs,
      {'id': 'odd', 'name': 'odd', 'inherited': true, 'state': 'off'},
    ];
    host.running = [
      {
        'name': 'docs',
        'configured': true,
        'status': {'state': 'connected', 'toolCount': 2},
      },
      {
        'name': 'feishu',
        'configured': true,
        'status': {'state': 'connected'},
      },
    ];
    var saves = 0;
    host.handlers['connectors/saveServer'] = (_) {
      if (saves++ == 0) throw const DshRemoteException('connectors/conflict', 'changed', {'server': 'docs'});
      return null;
    };
    await show(tester);
    expect(find.text('已连接 · 2 个工具 · mcp.example.com'), findsOneWidget);
    expect(find.text('已关闭 · 无法识别的配置，只能在主机上改'), findsOneWidget);
    // A connector's server has no row of its own: status and the menu only.
    expect(find.text('feishu'), findsOneWidget);
    expect(find.byType(Switch), findsNWidgets(2));
    expect(tester.widget<Switch>(find.byType(Switch).last).onChanged, isNull);

    await tester.tap(find.byType(Switch).first);
    await pumpFrames(tester);
    expect(host.argsOf('connectors/setServerEnabled').single, {
      'id': 'mcp-server-docs',
      'enabled': false,
      'revision': 'r1',
    });

    await tester.tap(find.text('docs'));
    await pumpFrames(tester);
    expect(find.text('名称保存后不能改'), findsOneWidget);
    expect(find.text('已保存，留空就不变'), findsOneWidget);
    await tester.tap(find.text('保存'));
    await pumpFrames(tester);
    expect(find.text('服务器列表刚变过，请再试一次'), findsOneWidget);
    await tester.tap(find.text('保存'));
    await pumpFrames(tester);
    final save = host.argsOf('connectors/saveServer').last;
    expect(save['id'], 'mcp-server-docs');
    expect(save['draft'], containsPair('tokenRef', 'MCP_DOCS_TOKEN'));
    expect(save['draft'], containsPair('token', ''));
    expect(save['draft'], containsPair('auth', 'token'));
    expect(save['draft'], containsPair('headers', []));
    expect(find.text('添加 MCP 服务器'), findsOneWidget);
    await close(tester);
  });

  testWidgets('deleting asks first and names the row by id', (tester) async {
    host.rows = [_docs];
    await show(tester);
    await tester.tap(find.text('docs'));
    await pumpFrames(tester);
    await tapShown(tester, find.text('删除服务器'));
    expect(find.text('删除「docs」？'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, '删除'));
    await pumpFrames(tester);
    expect(host.argsOf('connectors/removeServer').single, {'id': 'mcp-server-docs', 'revision': 'r1'});
    await close(tester);
  });

  testWidgets('import opens on the file with servers and sends each pick with its digest', (tester) async {
    host.handlers['connectors/scanImports'] = (_) => [
      {'kind': 'codex', 'path': '/home/me/.codex/config.toml', 'state': 'missing'},
      {
        'kind': 'claude-code',
        'path': '/home/me/.claude.json',
        'state': 'read',
        'servers': [
          {'id': 'docs-id', 'digest': 'd1', 'name': 'docs', 'disabled': false},
          {
            'id': 'local-id',
            'digest': 'd2',
            'name': 'local',
            'project': '/work/app',
            'command': 'node server.mjs',
            'disabled': false,
          },
          {
            'id': 'sse-id',
            'digest': 'd3',
            'name': 'stream',
            'disabled': false,
            'blocked': {'kind': 'transport', 'detail': 'sse'},
          },
        ],
      },
    ];
    host.handlers['connectors/importServers'] = (args) => [
      for (final pick in (args['picks']! as List).cast<Map<String, Object?>>()) {'id': pick['id'], 'status': 'imported'},
    ];
    await show(tester);
    await tester.tap(find.text('从 Codex / Claude Code 导入'));
    await pumpFrames(tester);
    // Local-scope servers start unpicked; blocked ones say why.
    expect(find.text('导入 1 个'), findsOneWidget);
    expect(find.text('仅项目 app'), findsOneWidget);
    expect(find.text('node server.mjs'), findsOneWidget);
    expect(find.text('不支持 sse 连接方式'), findsOneWidget);
    await tester.tap(find.text('local'));
    await pumpFrames(tester);
    await tester.tap(find.text('导入 2 个'));
    await pumpFrames(tester);
    expect(host.argsOf('connectors/importServers').single, {
      'picks': [
        {'id': 'docs-id', 'digest': 'd1'},
        {'id': 'local-id', 'digest': 'd2'},
      ],
    });
    expect(find.text('导入了 2 个服务器'), findsOneWidget);
    expect(find.text('导入 MCP 服务器'), findsNothing);
    await close(tester);
  });

  test('the web fallback lands on the Plugins page Connectors tab', () {
    expect(const DshWebTarget(panel: DshWebPanel.plugins, pluginsTab: 'connectors').toJson(), {
      'panel': 'plugins',
      'pluginsTab': 'connectors',
    });
  });
}
