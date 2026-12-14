/// External agent backends on a Host — Claude Code, Codex and agents that
/// speak ACP (Antigravity, OpenCode, Gemini CLI…) — served by the bridge next
/// to DSH (`runtime/bridge/dsh-go-bridge/lib/agents/`).
///
/// * `GET /dsh-go/v1/agent-backends`: every backend with what detection found
///   on the Host, and the sessions running there ([AgentBackendsSnapshot]).
/// * `GET /dsh-go/v1/agent-backends/sessions`: a backend's saved sessions.
/// * `WS  /dsh-go/v1/agent-backends/channel`: open or attach a session, its
///   events ([AgentChannelPush]), input, cancel and decisions ([AgentChannel]).
/// * Remote carriers use `agentBackends/call` and the read-only
///   `agentBackends/watch` stream through the same [AgentChannel] API.
///
/// A session belongs to the Host, not to this socket: closing the channel
/// detaches, the turn keeps running, and attaching again returns its log.
/// Nothing here resends: an input whose answer was lost stays unknown.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'carrier.dart';
import 'connection.dart';
import 'errors.dart';
import 'json.dart';
import 'mux.dart';
import 'session_api.dart';

part 'agent_backends_remote.dart';
part 'agent_host_ops.dart';

const agentBackendsPath = '/dsh-go/v1/agent-backends';
const agentBackendsChannelPath = '$agentBackendsPath/channel';
const agentBackendsCallEndpoint = 'agentBackends/call';
const agentBackendsWatchEndpoint = 'agentBackends/watch';
const agentBackendsImageEndpoint = 'agentBackends/image';

/// One backend as the Host sees it.
class AgentBackendInfo {
  const AgentBackendInfo({
    required this.id,
    required this.label,
    required this.acp,
    required this.installed,
    this.auth,
    this.version,
    this.hint,
    this.stale = false,
    this.loginInSession = false,
    this.installVersion,
    this.resumable = false,
    this.apiKey,
  });

  factory AgentBackendInfo.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    final id = asString(map['id']);
    if (id == null || id.isEmpty) throw const FormatException('agent-backends: backend without id');
    return AgentBackendInfo(
      id: id,
      label: asString(map['label']) ?? id,
      acp: map['kind'] == 'acp',
      installed: asBool(map['installed']) ?? false,
      auth: asString(map['auth']),
      version: asString(map['version']),
      hint: asString(map['hint']),
      stale: asBool(map['stale']) ?? false,
      loginInSession: asBool(map['loginInSession']) ?? false,
      installVersion: asString(asMapOrEmpty(map['install'])['version']),
      resumable: asBool(map['resumable']) ?? false,
      apiKey: map['apiKey'] == null ? null : AgentApiKey.fromJson(map['apiKey']),
    );
  }

  /// `claude`, `codex`, `acp:<agent>`.
  final String id;
  final String label;

  /// Reached through the generic ACP client rather than a native adapter.
  final bool acp;
  final bool installed;

  /// `ok` / `missing` / `unknown`, when detection could tell.
  final String? auth;
  final String? version;

  /// How to install or sign in, in the language the list was asked in.
  final String? hint;

  /// Installed, but older than the adapter supports.
  final bool stale;

  /// A missing sign-in can be done after the session opens.
  final bool loginInSession;

  /// The Host can install the missing component itself (the Claude SDK).
  final String? installVersion;
  final bool resumable;

  /// The API key new sessions run on instead of the account sign-in (no tail here).
  final AgentApiKey? apiKey;

  bool get signInMissing => auth == 'missing' && apiKey == null;
}

/// A session running on the Host.
/// The running turn a client saw, which a cancel names so it cannot stop a
/// later one.
typedef AgentTurnTarget = ({String instanceId, int turnToken});

AgentTurnTarget? _turnOf(JsonMap map) {
  final instanceId = asString(map['instanceId']);
  final token = asInt(asMap(map['activeTurn'])?['turnToken']);
  return instanceId == null || token == null ? null : (instanceId: instanceId, turnToken: token);
}

/// The Host's latest whole session report; replace it rather than adding it.
class AgentSessionCost {
  const AgentSessionCost({required this.amount, required this.currency, required this.source});

  static AgentSessionCost? fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    final amount = asNum(map['amount']);
    final currency = asString(map['currency']);
    final source = asString(map['source']);
    if (amount == null || currency == null || source == null) return null;
    return AgentSessionCost(amount: amount, currency: currency, source: source);
  }

  final num amount;
  final String currency;
  final String source;
}

class AgentLiveSession {
  const AgentLiveSession({
    required this.key,
    required this.backendId,
    required this.sessionId,
    required this.cwd,
    required this.status,
    this.model,
    this.title,
    this.turn,
    this.cost,
  });

  factory AgentLiveSession.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentLiveSession(
      key: asString(map['key']) ?? '',
      backendId: asString(map['backendId']) ?? '',
      sessionId: asString(map['sessionId']) ?? '',
      cwd: asString(map['cwd']) ?? '',
      status: asString(map['status']) ?? 'idle',
      model: asString(map['model']),
      title: asString(map['title']),
      turn: _turnOf(map),
      cost: AgentSessionCost.fromJson(map['cost']),
    );
  }

  /// The turn running when this was read.
  final AgentTurnTarget? turn;

  /// Null when the Host has no report, including older Hosts that omit it.
  final AgentSessionCost? cost;

  /// `<backendId>/<sessionId>`: the handle the channel addresses it by.
  final String key;
  final String backendId;
  final String sessionId;
  final String cwd;

  /// `idle` / `running` / `requires-action` / `disposed`.
  final String status;
  final String? model;
  final String? title;
}

class AgentBackendsSnapshot {
  const AgentBackendsSnapshot({required this.backends, required this.live});

  factory AgentBackendsSnapshot.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentBackendsSnapshot(
      backends: asListOrEmpty(map['backends']).map(AgentBackendInfo.fromJson).toList(growable: false),
      live: asListOrEmpty(map['live']).map(AgentLiveSession.fromJson).toList(growable: false),
    );
  }

  final List<AgentBackendInfo> backends;
  final List<AgentLiveSession> live;
}

/// A saved session of one backend (the resume list).
class AgentSessionSummary {
  const AgentSessionSummary({required this.id, required this.title, required this.cwd, this.updatedAt, this.model});

  factory AgentSessionSummary.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentSessionSummary(
      id: asString(map['id']) ?? '',
      title: asString(map['title']) ?? '',
      cwd: asString(map['cwd']) ?? '',
      updatedAt: asEpochMs(map['updatedAt']),
      model: asString(map['model']),
    );
  }

  final String id;
  final String title;
  final String cwd;
  final DateTime? updatedAt;
  final String? model;
}

/// A selectable option (a model, a mode, an effort level).
class AgentOption {
  const AgentOption({required this.id, required this.label, this.description});

  factory AgentOption.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    final id = asString(map['id']) ?? '';
    return AgentOption(id: id, label: asString(map['label']) ?? id, description: asString(map['description']));
  }

  final String id;
  final String label;
  final String? description;
}

/// A slash command the backend offers.
class AgentCommand {
  const AgentCommand({required this.name, this.description, this.argumentHint});

  factory AgentCommand.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentCommand(
      name: (asString(map['name']) ?? '').replaceFirst(RegExp(r'^/'), ''),
      description: asString(map['description']),
      argumentHint: asString(map['argumentHint']),
    );
  }

  final String name;
  final String? description;
  final String? argumentHint;
}

/// What one open session supports; anything absent is not offered.
class AgentSessionCapabilities {
  const AgentSessionCapabilities({
    this.permissions = false,
    this.questions = false,
    this.images = false,
    this.model,
    this.models = const [],
    this.mode,
    this.modes = const [],
    this.effort,
    this.efforts = const [],
    this.commands = const [],
    this.compact = false,
    this.init = false,
    this.context = false,
    this.tasks = false,
    this.account = false,
    this.login = false,
  });

  factory AgentSessionCapabilities.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    final models = asMap(map['models']);
    final modes = asMap(map['modes']);
    final effort = asMap(map['effort']);
    return AgentSessionCapabilities(
      permissions: asBool(map['permissions']) ?? false,
      questions: asBool(map['questions']) ?? false,
      images: asMap(map['images']) != null,
      model: asString(models?['current']),
      models: asListOrEmpty(models?['options']).map(AgentOption.fromJson).toList(growable: false),
      mode: asString(modes?['current']),
      modes: asListOrEmpty(modes?['options']).map(AgentOption.fromJson).toList(growable: false),
      effort: asString(effort?['current']),
      efforts: asListOrEmpty(effort?['levels']).map(AgentOption.fromJson).toList(growable: false),
      commands: asListOrEmpty(map['commands']).map(AgentCommand.fromJson).toList(growable: false),
      compact: asBool(map['compact']) ?? false,
      init: asBool(map['init']) ?? false,
      context: asBool(map['context']) ?? false,
      tasks: asBool(map['tasks']) ?? false,
      account: asBool(map['account']) ?? false,
      login: asBool(asMap(map['auth'])?['login']) ?? false,
    );
  }

  final bool permissions;
  final bool questions;
  final bool images;

  /// Null when the backend cannot switch models (the model is its call).
  final String? model;
  final List<AgentOption> models;
  final String? mode;
  final List<AgentOption> modes;

  /// Reasoning effort; empty [efforts] when the model has no such knob.
  final String? effort;
  final List<AgentOption> efforts;
  final List<AgentCommand> commands;
  final bool compact;
  final bool init;
  final bool context;
  final bool tasks;
  final bool account;

  /// The backend runs its own sign-in (`/login`); its prompts arrive as questions.
  final bool login;

  bool get canSwitchModel => models.isNotEmpty;

  /// [effort] null clears it (the backend's default); omitted keeps it.
  AgentSessionCapabilities copyWith({
    String? model,
    String? mode,
    Object? effort = _keep,
    List<AgentCommand>? commands,
  }) => AgentSessionCapabilities(
    permissions: permissions,
    questions: questions,
    images: images,
    model: model ?? this.model,
    models: models,
    mode: mode ?? this.mode,
    modes: modes,
    effort: identical(effort, _keep) ? this.effort : effort as String?,
    efforts: efforts,
    commands: commands ?? this.commands,
    compact: compact,
    init: init,
    context: context,
    tasks: tasks,
    account: account,
    login: login,
  );
}

/// How full the context is, by category when the backend can tell.
class AgentContextUsage {
  const AgentContextUsage({required this.used, this.max, this.categories = const []});

  factory AgentContextUsage.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentContextUsage(
      used: asInt(map['used']) ?? 0,
      max: asInt(map['max']),
      categories: [
        for (final c in asListOrEmpty(map['categories']).map(asMapOrEmpty))
          (name: asString(c['name']) ?? '', tokens: asInt(c['tokens']) ?? 0),
      ],
    );
  }

  final int used;
  final int? max;
  final List<({String name, int tokens})> categories;
}

/// An attached session: its identity, capabilities and the log so far.
class AgentAttachment {
  const AgentAttachment({required this.session, required this.capabilities, required this.events});

  factory AgentAttachment.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentAttachment(
      session: AgentLiveSession.fromJson(map),
      capabilities: AgentSessionCapabilities.fromJson(map['capabilities']),
      events: asListOrEmpty(map['events']).map(asMapOrEmpty).toList(growable: false),
    );
  }

  final AgentLiveSession session;
  final AgentSessionCapabilities capabilities;

  /// The session's settled log plus whatever is still streaming, in order.
  final List<JsonMap> events;
}

/// How a submission went. [dropped]: the backend is sure it never ran it.
class AgentSubmitReceipt {
  const AgentSubmitReceipt({required this.accepted, this.reason, this.dropped = false});

  factory AgentSubmitReceipt.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentSubmitReceipt(
      accepted: asBool(map['accepted']) ?? false,
      reason: asString(map['reason']),
      dropped: asBool(map['dropped']) ?? false,
    );
  }

  final bool accepted;
  final String? reason;
  final bool dropped;
}

/// Something the Host pushed on the channel.
sealed class AgentChannelPush {
  const AgentChannelPush();
}

/// New events of an attached session.
final class AgentEventsPush extends AgentChannelPush {
  const AgentEventsPush(this.key, this.events, {this.turn, this.cost});
  final String key;
  final List<JsonMap> events;

  /// The turn running after these events (null: none).
  final AgentTurnTarget? turn;
  final AgentSessionCost? cost;
}

/// The session ended on the Host (`ended`) or was closed (`closed`).
final class AgentClosedPush extends AgentChannelPush {
  const AgentClosedPush(this.key, this.reason);
  final String key;
  final String reason;
}

/// The socket went away: every attachment on it is gone, the sessions are not.
final class AgentChannelDown extends AgentChannelPush {
  const AgentChannelDown();
}

/// One connection to the Host's agent channel. Connects on first use; after
/// it drops, the next request connects again (attachments must be renewed).
class AgentChannel {
  AgentChannel(this._connect) : _remote = null;
  AgentChannel._viaRemote(DshClient client) : _connect = null, _remote = _AgentRemoteChannel(client);

  final Future<WebSocket> Function()? _connect;
  final _AgentRemoteChannel? _remote;
  final _pushes = StreamController<AgentChannelPush>.broadcast();
  final _installProgress = StreamController<AgentInstallProgress>.broadcast();
  final _pending = <int, Completer<Object?>>{};
  Future<WebSocket>? _socket;
  var _nextId = 1;
  var _closed = false;

  Stream<AgentChannelPush> get pushes => _remote?.pushes ?? _pushes.stream;

  /// WS installation updates; Remote installs currently return only their final result.
  Stream<AgentInstallProgress> get installProgress => _installProgress.stream;

  Future<AgentBackendsSnapshot> list({String lang = 'zh', bool refresh = false}) async =>
      AgentBackendsSnapshot.fromJson(await request('list', {'lang': lang, 'refresh': refresh}));

  /// A null [cwd] starts in the Host's home folder.
  Future<AgentAttachment> create(String backend, {String? cwd, String lang = 'zh'}) async => AgentAttachment.fromJson(
    await request('open', {
      'backend': backend,
      'target': {'kind': 'create', 'cwd': ?cwd},
      'lang': lang,
    }),
  );

  Future<AgentAttachment> resume(String backend, String sessionId, {String? cwd, String lang = 'zh'}) async =>
      AgentAttachment.fromJson(
        await request('open', {
          'backend': backend,
          'target': {'kind': 'resume', 'sessionId': sessionId, 'cwd': ?cwd},
          'lang': lang,
        }),
      );

  Future<AgentAttachment> attach(String key) async => AgentAttachment.fromJson(await request('attach', {'key': key}));

  Future<void> detach(String key) => request('detach', {'key': key});

  /// Ends the session on the Host (its process stops).
  Future<void> close(String key) => request('close', {'key': key});

  /// [placement] while a turn runs: `steer` (told at its next step) or
  /// `followup` (after it); `turn` when idle.
  Future<AgentSubmitReceipt> submit(
    String key,
    String text, {
    required String clientMessageId,
    String placement = 'turn',
  }) async => AgentSubmitReceipt.fromJson(
    await request('submit', {
      'key': key,
      'input': {'text': text, 'clientMessageId': clientMessageId},
      'placement': placement,
    }),
  );

  /// Stops [turn] (the one this client saw running); a turn that has
  /// already ended is left alone. Throws when the Host could not confirm the
  /// cancellation; a confirmed one still ends with the turn's own `turn.end`.
  Future<void> cancel(String key, {AgentTurnTarget? turn}) async {
    final receipt = asMapOrEmpty(
      await request('cancel', {
        'key': key,
        if (turn != null) 'target': {'instanceId': turn.instanceId, 'turnToken': turn.turnToken},
      }),
    );
    final outcome = asString(receipt['outcome']);
    if (outcome != 'unknown' && outcome != 'failed') return;
    throw DshRemoteException(
      outcome == 'unknown' ? 'agent-backends/cancel-result-unknown' : 'agent-backends/cancel-failed',
      asString(asMap(receipt['error'])?['message']) ?? 'The Host reported the cancellation as $outcome',
      receipt,
    );
  }

  /// [decision]: `allow-once`, `allow-always` (with the backend's [optionId]
  /// when it offers several) or `reject`.
  Future<void> respondPermission(String key, String requestId, String decision, {String? optionId, String? message}) =>
      request('permission', {
        'key': key,
        'requestId': requestId,
        'decision': {'kind': decision, 'optionId': ?optionId, 'message': ?message},
      });

  /// One answer per question, in order (labels picked, free text); null
  /// cancels the ask.
  Future<void> answerQuestion(String key, String requestId, List<({List<String> selected, String? custom})>? answers) =>
      request('question', {
        'key': key,
        'requestId': requestId,
        'answers': answers == null
            ? null
            : {
                'answers': [
                  for (final answer in answers) {'selected': answer.selected, 'custom': ?answer.custom},
                ],
              },
      });

  /// Whether the switch happened; the backend may refuse.
  Future<bool> setModel(String key, String model) async =>
      asMapOrEmpty(await request('model', {'key': key, 'model': model}))['kind'] == 'switched';

  Future<void> setMode(String key, String mode) => request('mode', {'key': key, 'mode': mode});

  /// Null goes back to the backend's default.
  Future<void> setEffort(String key, String? effort) => request('effort', {'key': key, 'effort': effort});

  Future<void> compact(String key) => request('compact', {'key': key}, timeout: const Duration(minutes: 5));

  Future<void> init(String key) => request('init', {'key': key});

  Future<AgentHandoff> handoff(String key) async => AgentHandoff.fromJson(await request('handoff', {'key': key}));

  /// Runs the backend's sign-in; resolves once the user has finished or left it.
  Future<void> login(String key) =>
      request('auth', {'key': key, 'action': 'login'}, timeout: const Duration(minutes: 15));

  Future<AgentContextUsage> contextUsage(String key) async =>
      AgentContextUsage.fromJson(await request('context', {'key': key}));

  Future<void> stopTask(String key, String taskId) => request('task-stop', {'key': key, 'taskId': taskId});

  Future<String?> taskOutput(String key, String taskId) async =>
      asString(asMapOrEmpty(await request('task-output', {'key': key, 'taskId': taskId}))['text']);

  Future<JsonMap> account(String key) async => asMapOrEmpty(await request('account', {'key': key}));

  Future<AgentInventory> inventory(String key) async => AgentInventory.fromJson(await request('inventory', {'key': key}));

  /// One of [inventory]'s instruction files; empty when it does not exist yet.
  Future<String> instructionFile(String key, String path) async =>
      asString(asMapOrEmpty(await request('instruction-file', {'key': key, 'path': path}))['text']) ?? '';

  Future<void> saveInstructionFile(String key, String path, String text) =>
      request('instruction-file-save', {'key': key, 'path': path, 'text': text});

  Future<List<AgentCommand>> commands(String key) async => asListOrEmpty(
    asMapOrEmpty(await request('commands', {'key': key}))['commands'],
  ).map(AgentCommand.fromJson).toList(growable: false);

  /// Polls explicitly; the client does not start a login or repeat it on reconnect.
  Future<AgentBackendAuthView> backendAuthStatus(String backend, {String? loginId}) async => AgentBackendAuthView.fromJson(
    await request('auth', {'backend': backend, 'action': 'status', 'loginId': ?loginId}));

  /// [force] signs the current account out first (switching accounts); without it a signed-in CLI refuses.
  Future<AgentBackendAuthView> loginBackend(String backend, {bool force = false}) async => AgentBackendAuthView.fromJson(
    await request('auth', {'backend': backend, 'action': 'login', if (force) 'force': true}));

  Future<AgentBackendAuthView> cancelBackendLogin(String backend, String loginId) async =>
      AgentBackendAuthView.fromJson(await request('auth', {'backend': backend, 'action': 'cancel', 'loginId': loginId}));

  Future<AgentApiKeys> apiKeys(String backend) async =>
      AgentApiKeys.fromJson(await request('api-keys', {'backend': backend}));

  /// Saves [key] (one already saved under [name] is replaced) and runs new sessions on it.
  /// An agy (Gemini) key has no [baseUrl] or [model].
  Future<AgentApiKeys> saveApiKey(String backend, {required String name, String? baseUrl, required String key,
    String? model}) async => AgentApiKeys.fromJson(await request('api-key-save', {
      'backend': backend, 'name': name, 'baseUrl': ?baseUrl, 'key': key, 'model': ?model}));

  /// New sessions run on the key [id]; null goes back to the account sign-in.
  Future<AgentApiKeys> useApiKey(String backend, String? id) async =>
      AgentApiKeys.fromJson(await request('api-key-use', {'backend': backend, 'keyId': id}));

  Future<AgentApiKeys> removeApiKey(String backend, String id) async =>
      AgentApiKeys.fromJson(await request('api-key-remove', {'backend': backend, 'keyId': id}));

  Future<List<AgentCustomAgent>> customAgents() async => asListOrEmpty(asMapOrEmpty(await request('custom-agents', {}))['agents'])
      .map(AgentCustomAgent.fromJson).toList(growable: false);

  Future<AgentCustomAgent> addCustomAgent({required String label, required String command, required List<String> args}) async =>
      AgentCustomAgent.fromJson(await request('custom-agent-add', {'agent': {'label': label, 'command': command, 'args': args}}));

  Future<void> removeCustomAgent(String id) => request('custom-agent-remove', {'backend': id});

  Future<AgentInstallResult> installBackend(String backend) async => AgentInstallResult.fromJson(
    await request('install', {'backend': backend}, timeout: const Duration(minutes: 10)));

  Future<Object?> request(
    String op,
    Map<String, Object?> args, {
    Duration timeout = const Duration(seconds: 90),
  }) async {
    if (_closed) throw const DshClosedException('agent channel closed');
    final remote = _remote;
    if (remote != null) return remote.request(op, args, timeout: timeout);
    final socket = await (_socket ??= _open());
    final id = _nextId++;
    final reply = Completer<Object?>();
    _pending[id] = reply;
    socket.add(jsonEncode({'id': id, 'op': op, ...args}));
    try {
      return await reply.future.timeout(timeout);
    } on TimeoutException {
      throw DshTransportException('agent channel: $op timed out');
    } finally {
      _pending.remove(id);
    }
  }

  Future<WebSocket> _open() async {
    try {
      final socket = await _connect!();
      socket.listen(_receive, onDone: _down, onError: (Object _) => _down(), cancelOnError: true);
      return socket;
    } catch (_) {
      _socket = null;
      rethrow;
    }
  }

  void _receive(Object? data) {
    final message = data is String ? asMap(tryDecodeJson(data)) : null;
    if (message == null) return;
    final id = asInt(message['id']);
    if (id != null) {
      final reply = _pending.remove(id);
      if (reply == null) return;
      if (message['ok'] == true) {
        reply.complete(message['result']);
      } else {
        final error = asMapOrEmpty(message['error']);
        reply.completeError(
          DshRemoteException('agent-backends/${asString(error['code']) ?? 'failed'}', asString(error['message']) ?? ''),
        );
      }
      return;
    }
    switch (message['op']) {
      case 'events':
        _pushes.add(
          AgentEventsPush(
            asString(message['key']) ?? '',
            asListOrEmpty(message['events']).map(asMapOrEmpty).toList(growable: false),
            turn: _turnOf(message),
            cost: AgentSessionCost.fromJson(message['cost']),
          ),
        );
      case 'closed':
        _pushes.add(AgentClosedPush(asString(message['key']) ?? '', asString(message['reason']) ?? 'closed'));
      case 'install-progress':
        _installProgress.add(AgentInstallProgress.fromJson(message));
    }
  }

  void _down() {
    _socket = null;
    for (final reply in _pending.values) {
      if (!reply.isCompleted) reply.completeError(const DshTransportException('agent channel dropped'));
    }
    _pending.clear();
    if (!_closed) _pushes.add(const AgentChannelDown());
  }

  Future<void> dispose() async {
    _closed = true;
    await _remote?.dispose();
    final socket = _socket;
    _socket = null;
    try {
      await (await socket)?.close();
    } catch (_) {
      // It never connected: nothing to close.
    }
    await Future.wait([_pushes.close(), _installProgress.close()]);
  }
}

extension AgentBackendsApi on DshClient {
  /// Local routing capability. A remote Host plugin may still refuse the
  /// formal endpoints until its allowlist is upgraded.
  bool get canReachAgentBackends => carrier is DshHttpCarrier ||
      (supportsEndpoint(agentBackendsCallEndpoint) && supportsEndpoint(agentBackendsWatchEndpoint));

  Future<AgentBackendsSnapshot> agentBackends({String lang = 'zh', bool refresh = false}) async {
    if (carrier is! DshHttpCarrier) {
      return AgentBackendsSnapshot.fromJson(await _agentRemoteCall(this, {'op': 'list', 'lang': lang, 'refresh': refresh},
          const Duration(seconds: 45)));
    }
    final response = await _agentConnection().get(
      agentBackendsPath,
      query: {'lang': lang, if (refresh) 'refresh': '1'},
      timeout: const Duration(seconds: 45),
    );
    return AgentBackendsSnapshot.fromJson(_agentJson(agentBackendsPath, response));
  }

  Future<List<AgentSessionSummary>> agentBackendSessions(String backend, {String? cwd, String lang = 'zh'}) async {
    if (carrier is! DshHttpCarrier) {
      final result = asMapOrEmpty(await _agentRemoteCall(this,
          {'op': 'sessions', 'backend': backend, 'cwd': ?cwd, 'lang': lang}, const Duration(seconds: 45)));
      return asListOrEmpty(result['sessions']).map(AgentSessionSummary.fromJson).toList(growable: false);
    }
    const path = '$agentBackendsPath/sessions';
    final response = await _agentConnection().get(
      path,
      query: {'backend': backend, 'cwd': ?cwd, 'lang': lang},
      timeout: const Duration(seconds: 45),
    );
    return asListOrEmpty(
      asMapOrEmpty(_agentJson(path, response))['sessions'],
    ).map(AgentSessionSummary.fromJson).toList(growable: false);
  }

  /// An image an agent event carries (see `AgentImage`).
  Future<List<int>> agentImage(String key, String id) async {
    if (carrier is! DshHttpCarrier) return _agentRemoteImage(this, key, id);
    final response = await _agentConnection().get(
      '$agentBackendsPath/image',
      query: {'key': key, 'id': id},
      timeout: const Duration(seconds: 60),
      maxResponseBytes: 26 << 20,
    );
    if (response.statusCode != 200) {
      throw DshRemoteException('agent-backends/image', 'image $id answered ${response.statusCode}');
    }
    return response.body;
  }

  AgentChannel openAgentChannel() {
    if (carrier is! DshHttpCarrier && canReachAgentBackends) return AgentChannel._viaRemote(this);
    final connection = _agentConnection();
    return AgentChannel(() => connection.connectWebSocket(agentBackendsChannelPath));
  }

  DshConnection _agentConnection() {
    final carrier = this.carrier;
    if (carrier is! DshHttpCarrier) {
      throw const DshRemoteException('agent-backends/unsupported', 'This connection cannot reach agent backends');
    }
    return carrier.connection;
  }
}

Object? _agentJson(String path, DshHttpResponse response) {
  final json = tryDecodeJson(response.text);
  if (response.statusCode == 200 && asMap(json) != null) return json;
  final error = asMapOrEmpty(asMapOrEmpty(json)['error']);
  if (response.statusCode == 404 && error.isEmpty) {
    throw const DshRemoteException('agent-backends/unsupported', 'This Host has no agent backends');
  }
  throw DshRemoteException(
    'agent-backends/${asString(error['code']) ?? 'http-${response.statusCode}'}',
    asString(error['message']) ?? '$path answered ${response.statusCode}',
  );
}

const _keep = Object();
