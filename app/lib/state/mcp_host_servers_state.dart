// The MCP servers the Host's own settings configure (`mcp-manager.servers`,
// DSH 0.3), beside the profile's custom servers (custom_mcp_state.dart): the
// place a server's tool loading, timeouts, reconnect policy and OAuth options
// are set. Live fields, read and written through the engine settings, which
// validate each entry and say which field they refuse.

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/l10n.dart';
import 'engine_settings_state.dart';

const mcpManagerNs = 'mcp-manager';

/// A server name the manager accepts (it is also the tools' namespace).
final mcpServerNamePattern = RegExp(r'^[A-Za-z0-9_-]{1,32}$');

/// One configured server as the Host resolved it.
@immutable
class McpHostServer {
  const McpHostServer(this.name, this.entry, {required this.own});

  final String name;

  /// Every field, defaults filled in.
  final Map<String, Object?> entry;

  /// The profile added it (so it can be deleted); otherwise it comes from
  /// beneath the profile and can only be changed or switched off.
  final bool own;

  bool get http => entry['transport'] == 'streamable-http';
  bool get enabled => entry['enabled'] != false;
}

/// The Host's configured servers by name; null when its DSH has no MCP
/// manager settings.
final mcpHostServersProvider = Provider<List<McpHostServer>?>((ref) {
  final view = ref.watch(engineSettingsProvider.select((s) => s.value?[mcpManagerNs]));
  if (view == null) return null;
  Map<String, Object?> servers(Map<String, Object?>? layer) => switch (layer?['servers']) {
    final Map map => map.cast<String, Object?>(),
    _ => const {},
  };
  final own = servers(view.user);
  final base = servers(view.base);
  return [
    for (final MapEntry(:key, :value) in servers(view.value).entries)
      if (value is Map)
        McpHostServer(key, value.cast<String, Object?>(), own: own.containsKey(key) && !base.containsKey(key)),
  ];
});

/// Whether the profile takes writes to the MCP manager's settings.
final mcpHostWritableProvider = Provider<bool>(
  (ref) => ref.watch(engineSettingsProvider.select((s) => s.value?.canWrite(mcpManagerNs) ?? false)),
);

final mcpHostActionsProvider = Provider<McpHostServerActions>(McpHostServerActions.new);

class McpHostServerActions {
  McpHostServerActions(this._ref);

  final Ref _ref;

  FieldRef _field(String name, [List<String> rest = const []]) => FieldRef(mcpManagerNs, ['servers', name, ...rest]);

  /// Writes [name]'s whole entry; the Host's reason when it refuses, else null.
  Future<String?> save(String name, Map<String, Object?> entry) =>
      _write([SettingsOp.set(['servers', name], entry)], _field(name));

  Future<String?> setEnabled(String name, bool on) =>
      _write([SettingsOp.set(['servers', name, 'enabled'], on)], _field(name, ['enabled']));

  Future<String?> remove(String name) => _write([SettingsOp.unset(['servers', name])], _field(name));

  Future<String?> _write(List<SettingsOp> ops, FieldRef field) async {
    final settings = _ref.read(engineSettingsProvider.notifier);
    final ok = await settings.write(mcpManagerNs, ops, fields: [field]);
    if (ok) return null;
    return _ref.read(engineSettingsProvider).value?.errorOf(field) ?? appL10n.commonSaveFailed;
  }
}
