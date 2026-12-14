import 'dart:async';
import 'dart:math';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../l10n/l10n.dart';
import 'agent_settings_state.dart';
import 'chat_state.dart' show PendingPrompt, SendMode;
import 'connection_state.dart';
import 'hosts_state.dart';
import 'sessions_state.dart';
import 'workspaces_state.dart';

String get _lang => appL10n.localeName.startsWith('zh') ? 'zh' : 'en';

/// The agent engine the chat uses on the active Host: null is DSH itself,
/// else an external backend id (`claude`, `codex`, `acp:agy`…). Kept per Host.
class AgentBackendChoiceController extends Notifier<String?> {
  static String keyFor(HostRef host) => 'agent_backend.${host.kind.name}.${host.id}';
  String _key = '';

  @override
  String? build() {
    final key = keyFor(ref.watch(activeHostProvider));
    _key = key;
    unawaited(_load(key));
    return null;
  }

  Future<void> _load(String key) async {
    try {
      final stored = (await SharedPreferences.getInstance()).getString(key);
      if (ref.mounted && _key == key && stored != null && stored.isNotEmpty) state = stored;
    } catch (_) {}
  }

  Future<void> select(String? backendId) async {
    state = backendId;
    try {
      final prefs = await SharedPreferences.getInstance();
      backendId == null ? await prefs.remove(_key) : await prefs.setString(_key, backendId);
    } catch (_) {}
  }
}

final agentBackendChoiceProvider = NotifierProvider<AgentBackendChoiceController, String?>(
  AgentBackendChoiceController.new,
);

/// Bumped to look again past the Host's detection cache (after an install).
class AgentBackendsRefresh extends Notifier<int> {
  @override
  int build() => 0;

  void refresh() => state++;
}

final agentBackendsRefreshProvider = NotifierProvider<AgentBackendsRefresh, int>(AgentBackendsRefresh.new);

/// What the active Host has: null when it cannot run external agents (an
/// older bridge, a relay Host for now, not connected).
final agentBackendsProvider = FutureProvider.autoDispose<AgentBackendsSnapshot?>((ref) async {
  final connection = ref.watch(activeConnectionProvider).value;
  final refresh = ref.watch(agentBackendsRefreshProvider) > 0;
  if (connection == null || !connection.client.canReachAgentBackends) return null;
  try {
    return await connection.client.agentBackends(lang: _lang, refresh: refresh);
  } on DshRemoteException catch (error) {
    if (error.code == 'agent-backends/unsupported') return null;
    rethrow;
  }
});

/// The external backend the chat shows, when one is chosen and the Host has it.
final activeAgentBackendProvider = Provider<String?>((ref) {
  final choice = ref.watch(agentBackendChoiceProvider);
  if (choice == null) return null;
  final connection = ref.watch(activeConnectionProvider).value;
  return connection?.client.canReachAgentBackends == true ? choice : null;
});

/// The folder a new agent session starts in: the drawer's workspace, else the
/// Host's default (null: the Host's home).
final agentNewChatCwdProvider = Provider<String?>((ref) {
  final workspace = ref.watch(selectedWorkspaceProvider);
  if (workspace != null) return workspace.path;
  final connection = ref.watch(activeConnectionProvider).value;
  if (connection?.isLocal == true) return localWorkspaceDir;
  return connection?.workingDirectory;
});

/// What [AgentChatScreen] draws: a snapshot of the session's transcript.
@immutable
class AgentChatView {
  AgentChatView({
    required this.backendId,
    AgentTranscript? transcript,
    this.revision = 0,
    this.pending,
    this.session,
    this.capabilities = const AgentSessionCapabilities(),
    this.opening = false,
    this.stopping = false,
    this.connected = true,
    this.error,
  }) : transcript = transcript ?? AgentTranscript(),
       items = (transcript ?? AgentTranscript()).items,
       turns = (transcript ?? AgentTranscript()).turns,
       approvals = (transcript ?? AgentTranscript()).approvals,
       questions = (transcript ?? AgentTranscript()).questions;

  final String backendId;

  /// The live transcript (lanes, tasks, compactions…); [revision] changes
  /// whenever it does.
  final AgentTranscript transcript;
  final int revision;
  final List<ChatItem> items;
  final List<TurnTrace> turns;
  final List<ApprovalRequest> approvals;
  final List<UserQuestionRequest> questions;

  /// The message sent but not yet recorded by the backend.
  final PendingPrompt? pending;
  final AgentLiveSession? session;
  final AgentSessionCapabilities capabilities;

  /// Starting the session (the agent process is launching).
  final bool opening;
  final bool stopping;
  final bool connected;

  /// The last failure to show above the composer (cleared by the next action).
  final String? error;

  bool get started => session != null;
  bool get running => transcript.running;
  String? get title => transcript.title;
  String? get model => transcript.model ?? capabilities.model;
  String? get mode => transcript.mode ?? capabilities.mode;
  String? get effort => transcript.effort ?? capabilities.effort;

  /// ACP agents run one prompt at a time; Claude Code and Codex take a
  /// message mid-turn (as a steer or after the turn).
  bool get acceptsWhileRunning => !backendId.startsWith('acp:');

  double? get contextFraction {
    final used = transcript.contextUsed;
    final max = transcript.contextMax;
    if (used == null || max == null || max <= 0) return null;
    return (used / max).clamp(0.0, 1.0);
  }
}

/// One external-agent conversation on the active Host. The session lives on
/// the Host: leaving the screen or losing the socket only detaches, and the
/// controller attaches again to read what happened meanwhile.
class AgentChatController extends Notifier<AgentChatView> {
  static String _keyPref(HostRef host, String backend) => 'agent_session.${host.kind.name}.${host.id}.$backend';

  final _transcript = AgentTranscript();
  final _toasts = StreamController<String>.broadcast();
  AgentChannel? _channel;
  StreamSubscription<AgentChannelPush>? _pushes;
  PendingPrompt? _pending;
  Timer? _retryTimer;
  var _revision = 0;
  var _commandsRevision = 0;
  Completer<void>? _idle;

  /// The running turn as last seen: what 停止 names.
  AgentTurnTarget? _turn;
  late HostRef _host;
  late String _backend;

  /// Transient lines (a retry, a reconnect) for a snack bar.
  Stream<String> get toasts => _toasts.stream;

  @override
  AgentChatView build() {
    final backend = ref.watch(activeAgentBackendProvider);
    final connection = ref.watch(activeConnectionProvider).value;
    _host = ref.watch(activeHostProvider);
    _backend = backend ?? '';
    if (backend == null || connection == null) return AgentChatView(backendId: _backend);

    final channel = connection.client.openAgentChannel();
    _channel = channel;
    _pushes = channel.pushes.listen(_onPush);
    final lifecycle = AppLifecycleListener(onResume: () => unawaited(_reattach()));
    ref.onDispose(() {
      lifecycle.dispose();
      _retryTimer?.cancel();
      unawaited(_pushes?.cancel());
      unawaited(channel.dispose());
      if (identical(_channel, channel)) _channel = null;
    });
    unawaited(_restore(channel));
    return AgentChatView(backendId: backend);
  }

  Future<void> _restore(AgentChannel channel) async {
    try {
      final key = (await SharedPreferences.getInstance()).getString(_keyPref(_host, _backend));
      if (key == null || !identical(channel, _channel)) return;
      await _attach(key);
    } catch (_) {
      // The session ended while the app was away: start fresh.
      await _remember(null);
    }
  }

  Future<void> _remember(String? key) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final name = _keyPref(_host, _backend);
      key == null ? await prefs.remove(name) : await prefs.setString(name, key);
    } catch (_) {}
  }

  Future<void> _attach(String key) async => _adopt(await _channel!.attach(key));

  void _adopt(AgentAttachment attachment) {
    _turn = attachment.session.turn;
    _transcript.reset(attachment.events);
    _commandsRevision = _transcript.commandsRevision;
    _settlePending();
    state = _view(session: attachment.session, capabilities: attachment.capabilities, connected: true);
    // The agent's settings page offers what its sessions offer.
    unawaited(ref.read(agentChatDefaultsProvider(_backend).notifier).learn(attachment.capabilities));
  }

  /// Opens a new session, set up as the agent's settings choose for new chats.
  Future<void> _create(AgentChannel channel) async {
    final attachment = await channel.create(_backend, cwd: _cwd(), lang: _lang);
    _adopt(attachment);
    await _remember(attachment.session.key);
    final defaults = await readAgentChatDefaults(_host, _backend);
    bool differs(List<AgentOption> options, String? current, String? pick) =>
        pick != null && pick != current && options.any((option) => option.id == pick);
    var caps = state.capabilities;
    if (differs(caps.models, caps.model, defaults.model)) await setModel(defaults.model!);
    caps = state.capabilities;
    if (differs(caps.modes, caps.mode, defaults.mode)) await setMode(defaults.mode!);
    // After the model: its thinking levels are the ones that count.
    caps = state.capabilities;
    if (differs(caps.efforts, caps.effort, defaults.effort)) await setEffort(defaults.effort);
  }

  void _retry(Duration delay) {
    _retryTimer?.cancel();
    _retryTimer = Timer(delay, () async {
      if (!ref.mounted || state.connected) return;
      if (!await _reattach() && delay < const Duration(seconds: 30)) _retry(delay * 2);
    });
  }

  /// Whether the session is attached again (or there is none to attach).
  Future<bool> _reattach() async {
    final key = state.session?.key;
    if (key == null || state.connected || _channel == null) return true;
    try {
      await _attach(key);
      return true;
    } on DshRemoteException {
      // The Host no longer has it (ended, or the bridge restarted).
      _transcript.reset(const []);
      state = AgentChatView(backendId: _backend, transcript: _transcript, revision: ++_revision);
      await _remember(null);
      return true;
    } catch (_) {
      return false;
    }
  }

  void _onPush(AgentChannelPush push) {
    switch (push) {
      case AgentEventsPush(:final key, :final events, :final turn) when key == state.session?.key:
        _turn = turn;
        _transcript.apply(events);
        _settlePending();
        for (final toast in _transcript.takeToasts()) {
          _toasts.add(toast.text);
        }
        state = _view(stopping: state.stopping && _transcript.running);
        if (!_transcript.running && _idle != null && !_idle!.isCompleted) _idle!.complete();
        if (_transcript.commandsRevision != _commandsRevision) {
          _commandsRevision = _transcript.commandsRevision;
          unawaited(_refreshCommands());
        }
      case AgentClosedPush(:final key) when key == state.session?.key:
        _transcript.status = 'disposed';
        state = _view(session: null);
        unawaited(_remember(null));
      case AgentChannelDown():
        state = _view(connected: false);
        _retry(const Duration(seconds: 2));
      default:
        break;
    }
  }

  void _settlePending() {
    final pending = _pending;
    if (pending != null && _transcript.recorded(pending.requestId)) _pending = null;
  }

  AgentChatView _view({
    Object? session = _same,
    AgentSessionCapabilities? capabilities,
    bool? connected,
    bool? opening,
    bool? stopping,
    Object? error = _same,
  }) => AgentChatView(
    backendId: _backend,
    transcript: _transcript,
    revision: ++_revision,
    pending: _pending,
    session: identical(session, _same) ? state.session : session as AgentLiveSession?,
    capabilities: capabilities ?? state.capabilities,
    opening: opening ?? false,
    stopping: stopping ?? false,
    connected: connected ?? state.connected,
    error: identical(error, _same) ? null : error as String?,
  );

  String? _cwd() => ref.read(agentNewChatCwdProvider);

  /// Sends [text]. While a turn runs it waits for that turn ([steer]: told
  /// at its next step instead).
  Future<void> send(String text, {bool steer = false}) async {
    final channel = _channel;
    final trimmed = text.trim();
    if (channel == null || trimmed.isEmpty || _pending != null) return;
    if (trimmed == '/login' && await _login(channel)) return;
    final running = state.running;
    if (running && !state.acceptsWhileRunning) {
      state = _view(error: appL10n.agentBackendBusy);
      return;
    }
    if (!await _reattach()) {
      state = _view(error: appL10n.agentBackendOffline);
      return;
    }
    final id = 'm${DateTime.now().microsecondsSinceEpoch.toRadixString(36)}${Random().nextInt(1 << 20)}';
    _pending = PendingPrompt(
      requestId: id,
      text: trimmed,
      time: DateTime.now(),
      mode: running ? (steer ? SendMode.steer : SendMode.queue) : SendMode.now,
    );
    state = _view(opening: state.session == null);
    try {
      if (state.session == null) await _create(channel);
      final receipt = await channel.submit(
        state.session!.key,
        trimmed,
        clientMessageId: id,
        placement: running ? (steer ? 'steer' : 'followup') : 'turn',
      );
      if (!receipt.accepted) {
        _pending = null;
        state = _view(error: receipt.reason ?? appL10n.agentBackendBusy);
      } else if (running) {
        // A queued message shows in the backend's own queue from here.
        _pending = null;
        state = _view();
      }
    } catch (error) {
      // An unknown outcome stays unknown: the bubble goes, nothing is resent.
      _pending = null;
      state = _view(error: _describe(error));
    }
  }

  /// `/login` runs the backend's own sign-in (its steps arrive as a card)
  /// instead of going to the model; false when the backend has none.
  Future<bool> _login(AgentChannel channel) async {
    try {
      if (state.session == null) {
        if (!await _reattach()) return false;
        state = _view(opening: true);
        await _create(channel);
      }
      if (!state.capabilities.login) return false;
      unawaited(
        channel.login(state.session!.key).catchError((Object error) {
          if (ref.mounted) state = _view(error: _describe(error));
        }),
      );
    } catch (error) {
      state = _view(error: _describe(error));
    }
    return true;
  }

  Future<void> stop() async {
    final key = state.session?.key;
    if (key == null) return;
    state = _view(stopping: true);
    await _guard(() => _channel!.cancel(key, turn: _turn));
  }

  /// Stops the running turn, then starts a new one with [text] once it has
  /// ended (or after a few seconds, whatever the agent says).
  Future<void> interruptAndSend(String text) async {
    if (state.running) {
      final ended = Completer<void>();
      _idle = ended;
      await stop();
      await ended.future.timeout(const Duration(seconds: 8), onTimeout: () {});
      if (identical(_idle, ended)) _idle = null;
    }
    await send(text);
  }

  /// DSH's approval card answered: the backend's own option of that kind.
  Future<void> respond(ApprovalRequest request, ApprovalDecision decision) async {
    final kind = switch (decision) {
      ApprovalDecision.allowOnce => 'allow-once',
      _ => 'reject',
    };
    await _respond(request, kind);
  }

  Future<void> allowAlways(ApprovalRequest request) => _respond(request, 'allow-always');

  Future<void> _respond(ApprovalRequest request, String kind) async {
    final key = state.session?.key;
    if (key == null) return;
    final option = request.agentOptions.where((o) => o.kind == kind).firstOrNull;
    final fallback = kind == 'allow-always' && option == null ? 'allow-once' : kind;
    await _guard(() => _channel!.respondPermission(key, request.eventId, fallback, optionId: option?.id));
  }

  Future<void> answer(UserQuestionRequest request, List<QuestionAnswer> answers) async {
    final key = state.session?.key;
    if (key == null) return;
    final byId = {for (final answer in answers) answer.id: answer};
    await _guard(
      () => _channel!.answerQuestion(key, request.eventId, [
        for (final question in request.questions)
          (selected: byId[question.id]?.selected ?? const <String>[], custom: byId[question.id]?.custom),
      ]),
    );
  }

  Future<void> dismissQuestion(UserQuestionRequest request) async {
    final key = state.session?.key;
    if (key == null) return;
    await _guard(() => _channel!.answerQuestion(key, request.eventId, null));
  }

  // The transcript's value wins in the view, so a change shows at once.
  Future<void> setModel(String model) => _control((key) async {
    if (!await _channel!.setModel(key, model)) return;
    _transcript.model = model;
    state = _view(capabilities: state.capabilities.copyWith(model: model));
  });

  Future<void> setMode(String mode) => _control((key) async {
    await _channel!.setMode(key, mode);
    _transcript.mode = mode;
    state = _view(capabilities: state.capabilities.copyWith(mode: mode));
  });

  Future<void> setEffort(String? effort) => _control((key) async {
    await _channel!.setEffort(key, effort);
    _transcript.effort = effort;
    state = _view(capabilities: state.capabilities.copyWith(effort: effort));
  });

  Future<void> compact() => _control((key) => _channel!.compact(key));

  Future<void> init() => _control((key) => _channel!.init(key));

  /// What this session leaves for another agent (see [continueInAgent]).
  Future<AgentHandoff> handoff() => _channel!.handoff(state.session!.key);

  Future<void> stopTask(String taskId) => _control((key) => _channel!.stopTask(key, taskId));

  Future<String?> taskOutput(String taskId) async {
    final key = state.session?.key;
    if (key == null || _channel == null) return null;
    try {
      return await _channel!.taskOutput(key, taskId);
    } catch (_) {
      return null;
    }
  }

  Future<AgentContextUsage?> contextUsage() async {
    final key = state.session?.key;
    if (key == null || _channel == null || !state.capabilities.context) return null;
    try {
      return await _channel!.contextUsage(key);
    } catch (_) {
      return null;
    }
  }

  Future<Map<String, Object?>?> account() async {
    final key = state.session?.key;
    if (key == null || _channel == null || !state.capabilities.account) return null;
    try {
      return await _channel!.account(key);
    } catch (_) {
      return null;
    }
  }

  /// What the open session has loaded; null without one. Throws what the
  /// Host answers (an older one: `agent-backends/unknown-op`).
  Future<AgentInventory?> inventory() async {
    final key = state.session?.key;
    if (key == null || _channel == null) return null;
    return _channel!.inventory(key);
  }

  /// One of [inventory]'s instruction files, as the Host reads it.
  Future<String> instructionFile(String path) => _channel!.instructionFile(state.session!.key, path);

  Future<void> saveInstructionFile(String path, String text) =>
      _channel!.saveInstructionFile(state.session!.key, path, text);

  Future<List<int>?> image(String id) async {
    final key = state.session?.key;
    final connection = ref.read(activeConnectionProvider).value;
    if (key == null || connection == null) return null;
    try {
      return await connection.client.agentImage(key, id);
    } catch (_) {
      return null;
    }
  }

  Future<void> _refreshCommands() async {
    final key = state.session?.key;
    if (key == null || _channel == null) return;
    try {
      final commands = await _channel!.commands(key);
      if (ref.mounted) state = _view(capabilities: state.capabilities.copyWith(commands: commands));
    } catch (_) {}
  }

  Future<void> _control(Future<void> Function(String key) action) async {
    final key = state.session?.key;
    if (key == null || _channel == null) return;
    await _guard(() => action(key));
  }

  /// Leaves the session running on the Host and starts a new conversation.
  Future<void> newChat() async {
    final key = state.session?.key;
    _transcript.reset(const []);
    _pending = null;
    state = AgentChatView(backendId: _backend, transcript: _transcript, revision: ++_revision);
    await _remember(null);
    if (key != null) await _guard(() => _channel!.detach(key), quiet: true);
  }

  /// Opens one of the backend's saved sessions.
  Future<void> resume(AgentSessionSummary summary) async {
    final previous = state.session?.key;
    _pending = null;
    state = _view(opening: true);
    try {
      final attachment = await _channel!.resume(_backend, summary.id, cwd: summary.cwd, lang: _lang);
      _adopt(attachment);
      await _remember(attachment.session.key);
      if (previous != null && previous != attachment.session.key) {
        unawaited(_channel!.detach(previous).catchError((_) {}));
      }
    } catch (error) {
      state = _view(error: _describe(error));
    }
  }

  Future<void> _guard(Future<void> Function() action, {bool quiet = false}) async {
    try {
      await action();
    } catch (error) {
      if (!quiet && ref.mounted) state = _view(error: _describe(error));
    }
  }

  static String _describe(Object error) => switch (error) {
    DshRemoteException(:final message) when message.isNotEmpty => message,
    DshTransportException() => appL10n.agentBackendOffline,
    _ => '$error',
  };
}

const _same = Object();

final agentChatProvider = NotifierProvider<AgentChatController, AgentChatView>(AgentChatController.new);

/// Text waiting for the agent composer (a handoff); the chat screen takes it once.
class AgentDraft extends Notifier<String?> {
  @override
  String? build() => null;

  void put(String? text) => state = text;
}

final agentDraftProvider = NotifierProvider<AgentDraft, String?>(AgentDraft.new);

/// Opens [backend] on a fresh chat with [text] in the composer; nothing is
/// sent until the user sends it.
Future<void> continueInAgent(WidgetRef ref, String backend, String text) async {
  try {
    (await SharedPreferences.getInstance()).remove(AgentChatController._keyPref(ref.read(activeHostProvider), backend));
  } catch (_) {}
  ref.read(agentDraftProvider.notifier).put(text);
  await ref.read(agentBackendChoiceProvider.notifier).select(backend);
}
