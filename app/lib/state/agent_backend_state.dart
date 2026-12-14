import 'dart:async';
import 'dart:math';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../l10n/l10n.dart';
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

/// What [AgentChatScreen] draws.
@immutable
class AgentChatView {
  const AgentChatView({
    required this.backendId,
    this.items = const [],
    this.permissions = const [],
    this.questions = const [],
    this.pending,
    this.session,
    this.capabilities = const AgentSessionCapabilities(),
    this.running = false,
    this.opening = false,
    this.connected = true,
    this.title,
    this.model,
    this.todos = const [],
    this.error,
  });

  final String backendId;
  final List<ChatItem> items;
  final List<AgentPermissionAsk> permissions;
  final List<AgentQuestionAsk> questions;

  /// The message sent but not yet recorded by the backend.
  final String? pending;
  final AgentLiveSession? session;
  final AgentSessionCapabilities capabilities;
  final bool running;

  /// Starting the session (the agent process is launching).
  final bool opening;
  final bool connected;
  final String? title;
  final String? model;
  final List<({String content, String status})> todos;

  /// The last failure to show under the list (cleared by the next action).
  final String? error;

  bool get started => session != null;
}

/// One external-agent conversation on the active Host. The session lives on
/// the Host: leaving the screen or losing the socket only detaches, and the
/// controller attaches again to read what happened meanwhile.
class AgentChatController extends Notifier<AgentChatView> {
  static String _keyPref(HostRef host, String backend) => 'agent_session.${host.kind.name}.${host.id}.$backend';

  final _transcript = AgentTranscript();
  AgentChannel? _channel;
  StreamSubscription<AgentChannelPush>? _pushes;
  String? _pending;
  String? _pendingId;
  Timer? _retryTimer;
  late HostRef _host;
  late String _backend;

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

  Future<void> _attach(String key) async {
    final attachment = await _channel!.attach(key);
    _adopt(attachment);
  }

  void _adopt(AgentAttachment attachment) {
    _transcript.reset(attachment.events);
    if (_pendingId != null && _transcript.hasUserMessage(_pendingId!)) _clearPending();
    state = _view(session: attachment.session, capabilities: attachment.capabilities, connected: true);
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
      state = AgentChatView(backendId: _backend);
      await _remember(null);
      return true;
    } catch (_) {
      return false;
    }
  }

  void _onPush(AgentChannelPush push) {
    switch (push) {
      case AgentEventsPush(:final key, :final events) when key == state.session?.key:
        _transcript.apply(events);
        if (_pendingId != null && _transcript.hasUserMessage(_pendingId!)) _clearPending();
        state = _view();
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

  void _clearPending() {
    _pending = null;
    _pendingId = null;
  }

  AgentChatView _view({
    Object? session = _same,
    AgentSessionCapabilities? capabilities,
    bool? connected,
    bool? opening,
    Object? error = _same,
  }) => AgentChatView(
    backendId: _backend,
    items: _transcript.items,
    permissions: _transcript.permissions,
    questions: _transcript.questions,
    pending: _pending,
    session: identical(session, _same) ? state.session : session as AgentLiveSession?,
    capabilities: capabilities ?? state.capabilities,
    running: _transcript.running,
    opening: opening ?? false,
    connected: connected ?? state.connected,
    title: _transcript.title,
    model: _transcript.model ?? state.capabilities.model,
    todos: _transcript.todos,
    error: identical(error, _same) ? null : error as String?,
  );

  /// The folder a new session starts in: the drawer's workspace, else the
  /// Host's default.
  String _cwd() {
    final workspace = ref.read(selectedWorkspaceProvider);
    if (workspace != null) return workspace.path;
    final connection = ref.read(activeConnectionProvider).value;
    if (connection?.isLocal == true) return localWorkspaceDir;
    return connection?.workingDirectory ?? '~';
  }

  Future<void> send(String text) async {
    final channel = _channel;
    final trimmed = text.trim();
    if (channel == null || trimmed.isEmpty || state.running || _pending != null) return;
    if (!await _reattach()) {
      state = _view(error: appL10n.agentBackendOffline);
      return;
    }
    final id = 'm${DateTime.now().microsecondsSinceEpoch.toRadixString(36)}${Random().nextInt(1 << 20)}';
    _pending = trimmed;
    _pendingId = id;
    state = _view(opening: state.session == null);
    try {
      if (state.session == null) {
        final attachment = await channel.create(_backend, cwd: _cwd(), lang: _lang);
        _adopt(attachment);
        await _remember(attachment.session.key);
      }
      final receipt = await channel.submit(state.session!.key, trimmed, clientMessageId: id);
      if (!receipt.accepted) {
        _clearPending();
        state = _view(error: receipt.reason ?? appL10n.agentBackendBusy);
      }
    } catch (error) {
      // An unknown outcome stays unknown: the bubble goes, nothing is resent.
      _clearPending();
      state = _view(error: _describe(error));
    }
  }

  Future<void> stop() async {
    final key = state.session?.key;
    if (key == null) return;
    await _guard(() => _channel!.cancel(key));
  }

  Future<void> respond(AgentPermissionAsk ask, String kind, {String? optionId}) async {
    final key = state.session?.key;
    if (key == null) return;
    await _guard(() => _channel!.respondPermission(key, ask.requestId, kind, optionId: optionId));
  }

  Future<void> answer(AgentQuestionAsk ask, List<List<String>>? answers) async {
    final key = state.session?.key;
    if (key == null) return;
    await _guard(() => _channel!.answerQuestion(key, ask.requestId, answers));
  }

  Future<void> setModel(String model) async {
    final key = state.session?.key;
    if (key == null) return;
    await _guard(() async {
      if (await _channel!.setModel(key, model)) {
        state = _view(capabilities: state.capabilities.withModel(model));
      }
    });
  }

  /// Leaves the session running on the Host and starts a new conversation.
  Future<void> newChat() async {
    final key = state.session?.key;
    _transcript.reset(const []);
    _clearPending();
    state = AgentChatView(backendId: _backend);
    await _remember(null);
    if (key != null) await _guard(() => _channel!.detach(key), quiet: true);
  }

  /// Opens one of the backend's saved sessions.
  Future<void> resume(AgentSessionSummary summary) async {
    final previous = state.session?.key;
    _clearPending();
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

extension on AgentSessionCapabilities {
  AgentSessionCapabilities withModel(String model) => AgentSessionCapabilities(
    permissions: permissions,
    questions: questions,
    images: images,
    model: model,
    models: models,
    mode: mode,
    modes: modes,
  );
}
