// An external agent's settings on the active Host, as its settings page shows
// them: the API keys the Host keeps for it, installing it again, and what new
// chats with it start with.
//
// New-chat defaults live on this phone, per Host and agent. A backend only
// lists its models, modes and thinking levels once a session is open, so the
// choices its last session offered are kept beside the picks.

import 'dart:async';
import 'dart:convert';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'agent_backend_state.dart';
import 'connection_state.dart';
import 'hosts_state.dart';

/// [backend]'s saved API keys on the active Host; null without a connection,
/// or from a Host that predates API keys.
final agentApiKeysProvider = FutureProvider.autoDispose.family<AgentApiKeys?, String>((ref, backend) async {
  final connection = ref.watch(activeConnectionProvider.select((connection) => connection.value));
  if (connection == null) return null;
  final channel = connection.client.openAgentChannel();
  try {
    return await channel.apiKeys(backend);
  } on DshRemoteException catch (error) {
    if (error.code == 'agent-backends/unknown-op') return null;
    rethrow;
  } finally {
    unawaited(channel.dispose());
  }
}, retry: (_, _) => null);

/// An answer from a Host older than the op it was asked.
bool agentOpUnsupported(Object? error) =>
    error is DshRemoteException &&
    (error.code == 'agent-backends/unknown-op' || error.code == 'agent-backends/unsupported');

/// What the open conversation with [backend] has loaded (its MCP servers,
/// skills, subagents and instruction files); null without one. Fails with
/// [agentOpUnsupported] on an older Host.
final agentInventoryProvider = FutureProvider.autoDispose.family<AgentInventory?, String>((ref, backend) async {
  final key = ref.watch(agentChatProvider.select((v) => v.backendId == backend ? v.session?.key : null));
  if (key == null) return null;
  return ref.read(agentChatProvider.notifier).inventory();
}, retry: (_, _) => null);

/// Installs [backend] on the Host (again, when it is there already). [onLine]
/// gets the installer's latest output line. Null when it worked, else the
/// last thing it said; throws when the Host would not run it.
Future<String?> installAgentBackend(DshClient client, String backend, {required ValueChanged<String> onLine}) async {
  final channel = client.openAgentChannel();
  final progress = channel.installProgress.listen((update) {
    final line = update.text?.trim();
    if (update.backend == backend && line != null && line.isNotEmpty) onLine(line);
  });
  try {
    final result = await channel.installBackend(backend);
    return result.ok ? null : (result.tail.isEmpty ? '' : result.tail.last);
  } finally {
    unawaited(progress.cancel());
    unawaited(channel.dispose());
  }
}

/// What new chats with one agent start with; null picks leave it to the agent.
@immutable
class AgentChatDefaults {
  const AgentChatDefaults({
    this.model,
    this.mode,
    this.effort,
    this.learned = false,
    this.models = const [],
    this.modes = const [],
    this.efforts = const [],
  });

  factory AgentChatDefaults.fromJson(Object? json) {
    final map = json is Map ? json : const {};
    List<AgentOption> options(String name) => [
      for (final option in map[name] is List ? map[name] as List : const []) AgentOption.fromJson(option),
    ];
    String? pick(String name) => map[name] is String ? map[name] as String : null;
    return AgentChatDefaults(
      model: pick('model'),
      mode: pick('mode'),
      effort: pick('effort'),
      learned: map['learned'] == true,
      models: options('models'),
      modes: options('modes'),
      efforts: options('efforts'),
    );
  }

  final String? model;
  final String? mode;
  final String? effort;

  /// A session has been open since these were first kept: empty choices then
  /// mean the agent offers none.
  final bool learned;
  final List<AgentOption> models;
  final List<AgentOption> modes;
  final List<AgentOption> efforts;

  Map<String, Object?> toJson() {
    List<Map<String, Object?>> rows(List<AgentOption> options) => [
      for (final option in options) {'id': option.id, 'label': option.label, 'description': ?option.description},
    ];
    return {
      'model': ?model,
      'mode': ?mode,
      'effort': ?effort,
      'learned': learned,
      'models': rows(models),
      'modes': rows(modes),
      'efforts': rows(efforts),
    };
  }
}

String _defaultsKey(HostRef host, String backend) => 'agent_defaults.${host.kind.name}.${host.id}.$backend';

/// [backend]'s new-chat defaults on [host], read straight from storage (a
/// session opening cannot wait for a provider to load).
Future<AgentChatDefaults> readAgentChatDefaults(HostRef host, String backend) async {
  try {
    final stored = (await SharedPreferences.getInstance()).getString(_defaultsKey(host, backend));
    return stored == null ? const AgentChatDefaults() : AgentChatDefaults.fromJson(jsonDecode(stored));
  } catch (_) {
    return const AgentChatDefaults();
  }
}

/// One agent's new-chat defaults on the active Host.
class AgentChatDefaultsController extends Notifier<AgentChatDefaults> {
  AgentChatDefaultsController(this._backend);

  final String _backend;
  late HostRef _host;

  @override
  AgentChatDefaults build() {
    final host = _host = ref.watch(activeHostProvider);
    unawaited(
      readAgentChatDefaults(host, _backend).then((stored) {
        if (ref.mounted && _host == host) state = stored;
      }),
    );
    return const AgentChatDefaults();
  }

  /// A pick for new chats; null leaves that one to the agent.
  Future<void> pick({Object? model = _keep, Object? mode = _keep, Object? effort = _keep}) => _update(
    (d) => AgentChatDefaults(
      model: identical(model, _keep) ? d.model : model as String?,
      mode: identical(mode, _keep) ? d.mode : mode as String?,
      effort: identical(effort, _keep) ? d.effort : effort as String?,
      learned: d.learned,
      models: d.models,
      modes: d.modes,
      efforts: d.efforts,
    ),
  );

  /// Keeps what an open session of this agent offers.
  Future<void> learn(AgentSessionCapabilities caps) => _update(
    (d) => AgentChatDefaults(
      model: d.model,
      mode: d.mode,
      effort: d.effort,
      learned: true,
      models: caps.models,
      modes: caps.modes,
      efforts: caps.efforts,
    ),
  );

  /// Read, change and write against storage, not [state], which may not have
  /// loaded yet.
  Future<void> _update(AgentChatDefaults Function(AgentChatDefaults) change) async {
    final host = _host;
    final next = change(await readAgentChatDefaults(host, _backend));
    try {
      await (await SharedPreferences.getInstance()).setString(_defaultsKey(host, _backend), jsonEncode(next.toJson()));
    } catch (_) {}
    if (ref.mounted && _host == host) state = next;
  }
}

const _keep = Object();

final agentChatDefaultsProvider = NotifierProvider.family<AgentChatDefaultsController, AgentChatDefaults, String>(
  AgentChatDefaultsController.new,
);
