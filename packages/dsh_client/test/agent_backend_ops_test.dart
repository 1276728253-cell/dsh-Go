// Host operation wire behavior through an in-memory AgentChannel; no agent process.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_client/dsh_client.dart';
import 'package:test/test.dart';

class _Socket extends StreamView<dynamic> implements WebSocket {
  _Socket() : this._(StreamController<dynamic>(sync: true));
  _Socket._(this.incoming) : super(incoming.stream);
  final StreamController<dynamic> incoming;
  final sent = <Map<String, Object?>>[];
  Object? result;
  Map<String, Object?>? error;
  void Function(Map<String, Object?>)? handle;
  void push(Map<String, Object?> frame) => incoming.add(jsonEncode(frame));
  void reply(Map<String, Object?> request, Object? value) => push({'id': request['id'], 'ok': true, 'result': value});
  @override
  void add(dynamic data) {
    final request = jsonDecode(data as String) as Map<String, Object?>;
    sent.add(request);
    if (handle != null) { handle!(request); } else if (error != null) {
      push({'id': request['id'], 'ok': false, 'error': error});
    } else { reply(request, result); }
  }
  @override
  Future<void> close([int? code, String? reason]) => incoming.close();
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

(_Socket, AgentChannel) fixture() {
  final socket = _Socket();
  final channel = AgentChannel(() async => socket);
  addTearDown(channel.dispose);
  return (socket, channel);
}

void main() {
  test('backend auth preserves the host view and names one explicit action per request', () async {
    final (socket, channel) = fixture();
    const base = {'backend': 'codex', 'method': 'device-code', 'command': 'codex login --device-auth', 'login': true};
    socket.result = {...base, 'auth': 'missing'};
    final status = await channel.backendAuthStatus('codex');
    expect((status.backend, status.method, status.command, status.canLogin, status.auth), ('codex', 'device-code', 'codex login --device-auth', true, 'missing'));
    socket.result = {...base, 'loginId': 'job', 'state': 'waiting', 'url': 'https://auth.openai.com/codex/device', 'code': 'AB-CD'};
    final waiting = await channel.loginBackend('codex');
    expect((waiting.loginId, waiting.state, waiting.url, waiting.code), ('job', 'waiting', 'https://auth.openai.com/codex/device', 'AB-CD'));
    socket.result = {...base, 'loginId': 'job', 'state': 'failed', 'error': 'auth-command-failed'};
    final failed = await channel.backendAuthStatus('codex', loginId: 'job');
    expect((failed.state, failed.error, failed.url, failed.code), ('failed', 'auth-command-failed', null, null));
    socket.result = {...base, 'loginId': 'job', 'state': 'cancelled'};
    expect((await channel.cancelBackendLogin('codex', 'job')).state, 'cancelled');
    expect(socket.sent.map((r) => (r['op'], r['backend'], r['action'], r['loginId'])), [
      ('auth', 'codex', 'status', null), ('auth', 'codex', 'login', null), ('auth', 'codex', 'status', 'job'), ('auth', 'codex', 'cancel', 'job'),
    ]);
    socket.result = {'backend': 'acp:agy', 'method': 'paste-code', 'command': 'agy acp --login', 'login': false, 'requiresTerminal': true, 'auth': 'unknown'};
    final terminal = await channel.backendAuthStatus('acp:agy');
    expect((terminal.canLogin, terminal.requiresTerminal, terminal.auth), (false, true, 'unknown'));
  });

  test('switching accounts forces a new login; a failed one carries the Host\'s cleaned output', () async {
    final (socket, channel) = fixture();
    const base = {'backend': 'codex', 'method': 'device-code', 'command': 'codex login --device-auth', 'login': true};
    socket.result = {...base, 'loginId': 'job', 'state': 'failed', 'error': 'auth-command-failed', 'tail': ['Error: logout failed', 'exit 1']};
    final failed = await channel.loginBackend('codex', force: true);
    expect((failed.state, failed.error), ('failed', 'auth-command-failed'));
    expect(failed.tail, ['Error: logout failed', 'exit 1']);
    socket.result = {...base, 'loginId': 'job2', 'state': 'starting'};
    expect((await channel.loginBackend('codex')).tail, isEmpty);
    expect(socket.sent.map((r) => {...r}..remove('id')), [
      {'op': 'auth', 'backend': 'codex', 'action': 'login', 'force': true},
      {'op': 'auth', 'backend': 'codex', 'action': 'login'},
    ]);
    socket.result = {'backend': 'claude', 'method': 'host', 'command': 'claude login', 'login': false, 'auth': 'unknown'};
    final claude = await channel.backendAuthStatus('claude');
    expect((claude.method, claude.command, claude.canLogin, claude.requiresTerminal), ('host', 'claude login', false, false));
  });

  test('a session with its own sign-in offers login, which runs on that session', () async {
    expect(AgentSessionCapabilities.fromJson({'auth': {'login': true}}).login, true);
    expect(AgentSessionCapabilities.fromJson({'auth': {'login': false}}).login, false);
    expect(AgentSessionCapabilities.fromJson({}).login, false);
    final (socket, channel) = fixture();
    await channel.login('k1');
    expect(socket.sent.single, {'id': socket.sent.single['id'], 'op': 'auth', 'key': 'k1', 'action': 'login'});
  });

  test('a handoff keeps the facts a new agent needs and drops reads and searches', () async {
    final (socket, channel) = fixture();
    socket.result = {
      'goals': [
        {'objective': 'ship it'},
      ],
      'userMessages': [
        {'text': 'fix the build'},
        {'text': ' '},
      ],
      'completed': [
        {'text': 'tests'},
      ],
      'todo': [
        {'text': 'docs'},
      ],
      'files': [
        {'path': 'a.dart', 'kind': 'changed'},
        {'path': 'a.dart', 'kind': 'changed'},
        {'path': 'b.md', 'kind': 'read'},
        {'path': 'c.png', 'kind': 'deliverable'},
      ],
      'verifications': [
        {'title': 'npm test', 'exitCode': 1, 'isError': true},
      ],
    };
    final handoff = await channel.handoff('k1');
    expect(socket.sent.single['op'], 'handoff');
    expect(handoff.goal, 'ship it');
    expect(handoff.userMessages, ['fix the build']);
    expect(handoff.completed, ['tests']);
    expect(handoff.todo, ['docs']);
    expect(handoff.changedFiles, ['a.dart', 'c.png']);
    expect(handoff.checks.single, (title: 'npm test', exitCode: 1, failed: true));
  });

  test('custom agents retain their host ids and literal argument arrays', () async {
    final (socket, channel) = fixture();
    const row = {'id': 'acp:custom-one', 'label': 'Local', 'command': '/a path/agent', 'args': ['--name', 'two words']};
    socket.result = {'agents': [row]};
    final listed = (await channel.customAgents()).single;
    expect((listed.id, listed.label, listed.command), ('acp:custom-one', 'Local', '/a path/agent'));
    socket.result = row;
    final added = await channel.addCustomAgent(label: listed.label, command: listed.command, args: listed.args);
    socket.result = {};
    await channel.removeCustomAgent(added.id);
    expect(socket.sent.map((r) => r['op']), ['custom-agents', 'custom-agent-add', 'custom-agent-remove']);
    expect(socket.sent[1]['agent'], {'label': 'Local', 'command': '/a path/agent', 'args': ['--name', 'two words']});
    expect(socket.sent[2]['backend'], 'acp:custom-one');
  });

  test('API keys: the key goes up once, only its tail comes back, and null switches to the account', () async {
    final (socket, channel) = fixture();
    const key = {'id': 'deepseek', 'name': 'DeepSeek', 'baseUrl': 'https://api.deepseek.com/anthropic', 'model': 'deepseek-flash[1m]', 'keyTail': 'wxyz'};
    socket.result = {'backend': 'claude', 'active': 'deepseek', 'keys': [key]};
    final saved = await channel.saveApiKey('claude', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/anthropic', key: 'sk-secret');
    expect((saved.active, saved.current?.name, saved.current?.model, saved.current?.keyTail), ('deepseek', 'DeepSeek', 'deepseek-flash[1m]', 'wxyz'));
    socket.result = {'backend': 'claude', 'active': null, 'keys': [key]};
    final account = await channel.useApiKey('claude', null);
    expect((account.active, account.current, account.keys.single.id), (null, null, 'deepseek'));
    await channel.useApiKey('claude', 'deepseek');
    await channel.removeApiKey('claude', 'deepseek');
    await channel.apiKeys('codex');
    // A Gemini key for agy is a name and the key alone.
    await channel.saveApiKey('acp:agy', name: 'Gemini', key: 'AIza-secret');
    expect(socket.sent.map((r) => {...r}..remove('id')), [
      {'op': 'api-key-save', 'backend': 'claude', 'name': 'DeepSeek', 'baseUrl': 'https://api.deepseek.com/anthropic', 'key': 'sk-secret'},
      {'op': 'api-key-use', 'backend': 'claude', 'keyId': null},
      {'op': 'api-key-use', 'backend': 'claude', 'keyId': 'deepseek'},
      {'op': 'api-key-remove', 'backend': 'claude', 'keyId': 'deepseek'},
      {'op': 'api-keys', 'backend': 'codex'},
      {'op': 'api-key-save', 'backend': 'acp:agy', 'name': 'Gemini', 'key': 'AIza-secret'},
    ]);
  });

  test('a backend running on an API key needs no sign-in, whatever its account says', () {
    final row = {'id': 'claude', 'label': 'Claude Code', 'kind': 'native', 'installed': true, 'auth': 'missing'};
    expect(AgentBackendInfo.fromJson(row).signInMissing, true);
    final keyed = AgentBackendInfo.fromJson({...row, 'apiKey': {'id': 'kimi', 'name': 'Kimi'}});
    expect((keyed.signInMissing, keyed.apiKey?.name, keyed.apiKey?.keyTail), (false, 'Kimi', null));
  });

  test('install broadcasts progress before the result, preserves legacy results and closes its stream', () async {
    final socket = _Socket();
    final channel = AgentChannel(() async => socket);
    final closed = Completer<void>();
    final seen = <AgentInstallProgress>[];
    channel.installProgress.listen(seen.add, onDone: closed.complete);
    try {
      final progress = channel.installProgress.first;
      socket.handle = (r) => socket.push({'op': 'install-progress', 'backend': 'codex', 'requestId': r['id'], 'stage': 'output', 'manager': 'npm', 'text': 'working', 'registry': 'https://registry.npmjs.org'});
      var completed = false;
      final install = channel.installBackend('codex').then((value) { completed = true; return value; });
      final event = await progress;
      expect(completed, false);
      expect((event.backend, event.requestId, event.stage, event.manager, event.text, event.registry), ('codex', socket.sent.single['id'], 'output', 'npm', 'working', 'https://registry.npmjs.org'));
      expect(seen.single, same(event));
      socket.reply(socket.sent.single, {'ok': false, 'tail': ['failed']});
      final result = await install;
      expect(result.ok, false);
      expect(result.tail, ['failed']);
      socket.handle = null;
      socket.result = {'ok': true};
      expect((await channel.installBackend('codex')).ok, true);
      expect(socket.sent.map((r) => (r['op'], r['backend'])), [('install', 'codex'), ('install', 'codex')]);
    } finally { await channel.dispose(); }
    await closed.future;
  });

  test('live snapshots, attachments and events retain whole nullable cost reports', () async {
    final (socket, channel) = fixture();
    const zero = {'amount': 0, 'currency': 'JPY', 'source': 'backend'};
    const credit = {'amount': -1.25, 'currency': 'EUR', 'source': 'estimate'};
    socket.result = {'backends': [], 'live': [{'key': 'codex/s', 'cost': zero}, {'key': 'codex/unknown'}]};
    final live = (await channel.list()).live;
    expect((live.first.cost?.amount, live.first.cost?.currency, live.first.cost?.source), (0, 'JPY', 'backend'));
    expect(live.last.cost, null);
    socket.result = {'key': 'codex/s', 'cost': credit};
    final attached = await channel.attach('codex/s');
    expect((attached.session.cost?.amount, attached.session.cost?.currency, attached.session.cost?.source), (-1.25, 'EUR', 'estimate'));
    for (final fields in <Map<String, Object?>>[{'cost': zero}, {'cost': credit}, {'cost': null}, {}]) {
      final next = channel.pushes.first;
      socket.push({'op': 'events', 'key': 'codex/s', 'events': [], ...fields});
      final cost = ((await next) as AgentEventsPush).cost;
      final raw = fields['cost'] as Map<String, Object?>?;
      expect((cost?.amount, cost?.currency, cost?.source), (raw?['amount'], raw?['currency'], raw?['source']));
    }
  });

  test('inventory keeps what each row names, and instruction files go up and come back by path', () async {
    final (socket, channel) = fixture();
    socket.result = {
      'mcpServers': [{'name': 'github', 'status': 'connected', 'toolCount': 12, 'scope': 'user'}, {'name': 'figma', 'status': 'needs-auth', 'toolCount': null, 'scope': null}, {'status': 'failed'}],
      'skills': [{'name': 'pdf', 'description': 'Read PDFs', 'scope': 'user'}],
      'subagents': [{'name': 'reviewer'}],
      'instructionFiles': [{'path': '/w/CLAUDE.md', 'scope': 'project', 'exists': false}],
    };
    final inventory = await channel.inventory('claude/s');
    expect(inventory.mcpServers.map((s) => (s.name, s.status, s.toolCount, s.scope)), [('github', 'connected', 12, 'user'), ('figma', 'needs-auth', null, null)]);
    expect((inventory.skills.single.description, inventory.subagents.single.description), ('Read PDFs', null));
    expect(inventory.instructionFiles.map((f) => (f.path, f.scope, f.exists)), [('/w/CLAUDE.md', 'project', false)]);
    socket.result = {'path': '/w/CLAUDE.md', 'text': '# Notes'};
    expect(await channel.instructionFile('claude/s', '/w/CLAUDE.md'), '# Notes');
    socket.result = {'path': '/w/CLAUDE.md'};
    await channel.saveInstructionFile('claude/s', '/w/CLAUDE.md', '# Notes\n');
    expect(socket.sent.map((r) => {...r}..remove('id')), [
      {'op': 'inventory', 'key': 'claude/s'},
      {'op': 'instruction-file', 'key': 'claude/s', 'path': '/w/CLAUDE.md'},
      {'op': 'instruction-file-save', 'key': 'claude/s', 'path': '/w/CLAUDE.md', 'text': '# Notes\n'},
    ]);
  });

  test('outer request failures stay exceptions and never become successful operation results', () async {
    final (socket, channel) = fixture();
    socket.error = {'code': 'unsupported', 'message': 'host refused'};
    final failure = throwsA(isA<DshRemoteException>().having((e) => e.code, 'code', 'agent-backends/unsupported').having((e) => e.message, 'message', 'host refused'));
    await expectLater(channel.loginBackend('other'), failure);
    await expectLater(channel.installBackend('other'), failure);
    expect(socket.sent.length, 2);
  });
}
