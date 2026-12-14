/// External agent backends on a Host — Claude Code, Codex and agents that
/// speak ACP (Antigravity, OpenCode, Gemini CLI…) — served by the bridge next
/// to DSH (`runtime/bridge/dsh-go-bridge/lib/agents/`).
///
/// * `GET /dsh-go/v1/agent-backends`: every backend with what detection found
///   on the Host, and the sessions running there ([AgentBackendsSnapshot]).
/// * `GET /dsh-go/v1/agent-backends/sessions`: a backend's saved sessions.
/// * `WS  /dsh-go/v1/agent-backends/channel`: open or attach a session, its
///   events ([AgentChannelPush]), input, cancel and decisions ([AgentChannel]).
///
/// A session belongs to the Host, not to this socket: closing the channel
/// detaches, the turn keeps running, and attaching again returns its log.
/// Nothing here resends: an input whose answer was lost stays unknown.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'agent_cancel.dart';
import 'carrier.dart';
import 'connection.dart';
import 'errors.dart';
import 'json.dart';
import 'session_api.dart';

export 'agent_cancel.dart';

const agentBackendsPath = '/dsh-go/v1/agent-backends';
const agentBackendsChannelPath = '$agentBackendsPath/channel';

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

  bool get signInMissing => auth == 'missing';
}

/// A session running on the Host.
class AgentLiveSession {
  const AgentLiveSession({
    required this.key,
    required this.backendId,
    required this.sessionId,
    required this.cwd,
    required this.status,
    this.model,
    this.title,
    this.instanceId,
    this.activeTurn,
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
      instanceId: asString(map['instanceId']),
      activeTurn: AgentActiveTurn.tryFromJson(map['activeTurn']),
    );
  }

  /// `<backendId>/<sessionId>`: the handle the channel addresses it by.
  final String key;
  final String backendId;
  final String sessionId;
  final String cwd;

  /// `idle` / `running` / `requires-action` / `disposed`.
  final String status;
  final String? model;
  final String? title;
  final String? instanceId;
  final AgentActiveTurn? activeTurn;

  /// Capture this value for a user intent; do not replace it after an await.
  AgentCancelTarget? get cancelTarget =>
      AgentCancelTarget.tryFromJson({'instanceId': instanceId, 'turnToken': activeTurn?.turnToken});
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

  bool get canSwitchModel => models.isNotEmpty;

  AgentSessionCapabilities copyWith({String? model, String? mode, String? effort, List<AgentCommand>? commands}) =>
      AgentSessionCapabilities(
        permissions: permissions,
        questions: questions,
        images: images,
        model: model ?? this.model,
        models: models,
        mode: mode ?? this.mode,
        modes: modes,
        effort: effort ?? this.effort,
        efforts: efforts,
        commands: commands ?? this.commands,
        compact: compact,
        init: init,
        context: context,
        tasks: tasks,
        account: account,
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
  const AgentEventsPush(this.key, this.events, {this.instanceId, this.activeTurn});

  factory AgentEventsPush.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentEventsPush(
      asString(map['key']) ?? '',
      asListOrEmpty(map['events']).map(asMapOrEmpty).toList(growable: false),
      instanceId: asString(map['instanceId']),
      activeTurn: AgentActiveTurn.tryFromJson(map['activeTurn']),
    );
  }

  final String key;
  final List<JsonMap> events;
  final String? instanceId;
  final AgentActiveTurn? activeTurn;

  AgentCancelTarget? get cancelTarget =>
      AgentCancelTarget.tryFromJson({'instanceId': instanceId, 'turnToken': activeTurn?.turnToken});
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

/// One socket to the Host's agent channel. Connects on first use; after it
/// drops, the next request connects again (attachments must be renewed).
class AgentChannel {
  AgentChannel(this._connect);

  final Future<WebSocket> Function() _connect;
  final _pushes = StreamController<AgentChannelPush>.broadcast();
  final _pending = <int, Completer<Object?>>{};
  Future<WebSocket>? _socket;
  var _nextId = 1;
  var _closed = false;

  Stream<AgentChannelPush> get pushes => _pushes.stream;

  Future<AgentBackendsSnapshot> list({String lang = 'zh', bool refresh = false}) async =>
      AgentBackendsSnapshot.fromJson(await request('list', {'lang': lang, 'refresh': refresh}));

  Future<AgentAttachment> create(String backend, {required String cwd, String lang = 'zh'}) async =>
      AgentAttachment.fromJson(
        await request('open', {
          'backend': backend,
          'target': {'kind': 'create', 'cwd': cwd},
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

  /// Source-compatible wrapper. Missing targets are refused before connecting;
  /// use [cancelTarget] to inspect the full queue receipt.
  Future<void> cancel(String key, {AgentCancelTarget? target, String cause = 'user'}) async {
    if (target == null) {
      throw const DshRemoteException(
        'agent-backends/cancel-target-required',
        'Refresh the session and confirm which observed turn to cancel',
      );
    }
    final receipt = await cancelTarget(key, target: target, cause: cause);
    if (receipt.outcome == 'unknown' || receipt.outcome == 'failed') {
      throw DshRemoteException(
        receipt.outcome == 'unknown' ? 'agent-backends/cancel-result-unknown' : 'agent-backends/cancel-failed',
        asString(receipt.error?['message']) ?? 'The Host reported cancellation as ${receipt.outcome}',
        receipt.toJson(),
      );
    }
  }

  /// Sends exactly [target]. New observations, reconnects and lost replies never
  /// retarget or repeat this intent. Even confirmed still needs a real turn.end.
  Future<AgentCancelReceipt> cancelTarget(String key, {required AgentCancelTarget target, String cause = 'user'}) async {
    if (cause != 'user' && cause != 'interrupt') throw ArgumentError.value(cause, 'cause', 'expected user or interrupt');
    final receipt = AgentCancelReceipt.fromJson(
      await request('cancel', {'key': key, 'cause': cause, 'target': target.toJson()}),
    );
    if (receipt.target != target) throw const DshProtocolException('agent-backends: cancellation target mismatch');
    return receipt;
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

  Future<AgentContextUsage> contextUsage(String key) async =>
      AgentContextUsage.fromJson(await request('context', {'key': key}));

  Future<void> stopTask(String key, String taskId) => request('task-stop', {'key': key, 'taskId': taskId});

  Future<String?> taskOutput(String key, String taskId) async =>
      asString(asMapOrEmpty(await request('task-output', {'key': key, 'taskId': taskId}))['text']);

  Future<JsonMap> account(String key) async => asMapOrEmpty(await request('account', {'key': key}));

  Future<List<AgentCommand>> commands(String key) async => asListOrEmpty(
    asMapOrEmpty(await request('commands', {'key': key}))['commands'],
  ).map(AgentCommand.fromJson).toList(growable: false);

  /// Installs a backend's missing Host component (the Claude SDK); returns
  /// npm's last lines on failure.
  Future<List<String>?> install(String backend) async {
    final result = asMapOrEmpty(await request('install', {'backend': backend}, timeout: const Duration(minutes: 10)));
    return result['ok'] == true ? null : asStringList(result['tail']);
  }

  Future<Object?> request(
    String op,
    Map<String, Object?> args, {
    Duration timeout = const Duration(seconds: 90),
  }) async {
    if (_closed) throw const DshClosedException('agent channel closed');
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
      final socket = await _connect();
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
        _pushes.add(AgentEventsPush.fromJson(message));
      case 'closed':
        _pushes.add(AgentClosedPush(asString(message['key']) ?? '', asString(message['reason']) ?? 'closed'));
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
    final socket = _socket;
    _socket = null;
    try {
      await (await socket)?.close();
    } catch (_) {
      // It never connected: nothing to close.
    }
    await _pushes.close();
  }
}

extension AgentBackendsApi on DshClient {
  /// The routes are bridge HTTP pages: not over the relay tunnel (yet).
  bool get canReachAgentBackends => carrier is DshHttpCarrier;

  Future<AgentBackendsSnapshot> agentBackends({String lang = 'zh', bool refresh = false}) async {
    final response = await _agentConnection().get(
      agentBackendsPath,
      query: {'lang': lang, if (refresh) 'refresh': '1'},
      timeout: const Duration(seconds: 45),
    );
    return AgentBackendsSnapshot.fromJson(_agentJson(agentBackendsPath, response));
  }

  Future<List<AgentSessionSummary>> agentBackendSessions(String backend, {String? cwd, String lang = 'zh'}) async {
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
