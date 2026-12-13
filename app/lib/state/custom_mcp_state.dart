// Custom MCP servers (DSH 0.3): the profile's MCP server rows, which the
// Host edits only through the `connectors` service of the experimental
// Connectors bundle. Shipped profiles leave that bundle off, so the app
// switches it on the first time someone manages a server here; the servers
// themselves run whether it is on or not.

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'connection_state.dart' show activeConnectionProvider;

/// The rows, live; null while the Host has no `connectors` service (the
/// bundle is off, or its DSH predates it).
final customMcpServersProvider = StreamProvider.autoDispose<CustomMcpServerList?>((ref) {
  final client = ref.watch(activeConnectionProvider.select((c) => c.value?.client));
  return client == null ? Stream.value(null) : client.watchCustomMcpServers();
}, retry: (_, _) => null);

/// The Connectors bundle as the Host lists it; null without it (or a list).
final connectorsBundleProvider = FutureProvider.autoDispose<PluginBundle?>((ref) async {
  final client = ref.watch(activeConnectionProvider.select((c) => c.value?.client));
  if (client == null || !client.supportsEndpoint('pluginManager/listBundles')) return null;
  return (await client.listBundles()).where((b) => b.name == connectorsBundle && b.installed).firstOrNull;
}, retry: (_, _) => null);

/// Whether servers can be managed here: the service runs and the profile can
/// keep them, or the Host carries the bundle the app can switch on.
final customMcpManageableProvider = Provider.autoDispose<bool>((ref) {
  final client = ref.watch(activeConnectionProvider.select((c) => c.value?.client));
  if (client == null || !client.supportsEndpoint('connectors/watchServers')) return false;
  final list = ref.watch(customMcpServersProvider).value;
  if (list != null) return list.available;
  if (!client.supportsEndpoint('pluginManager/setBundleEnabled')) return false;
  return ref.watch(connectorsBundleProvider).value?.enabled == false;
});

/// Why [CustomMcpActions.ensure] did not get a list.
enum CustomMcpUnavailable { disconnected, refused, unsupported }

class CustomMcpUnavailableException implements Exception {
  const CustomMcpUnavailableException(this.reason, [this.message]);
  final CustomMcpUnavailable reason;

  /// The Host's own words, when it refused the switch.
  final String? message;
}

final customMcpActionsProvider = Provider<CustomMcpActions>(CustomMcpActions.new);

/// Every change names the revision of the list it was made on; a stale one
/// comes back as `connectors/conflict` and the stream already carries the
/// next list, so a second press works.
class CustomMcpActions {
  CustomMcpActions(this._ref, {this.poll = const Duration(milliseconds: 300)});

  final Ref _ref;
  final Duration poll;

  DshClient get _client {
    final client = _ref.read(activeConnectionProvider).value?.client;
    if (client == null) throw const CustomMcpUnavailableException(CustomMcpUnavailable.disconnected);
    return client;
  }

  /// The current list, switching the Connectors bundle on first when the
  /// service is not running yet.
  Future<CustomMcpServerList> ensure() async {
    final client = _client;
    final shown = _ref.read(customMcpServersProvider).value;
    if (shown != null) {
      if (shown.available) return shown;
      throw const CustomMcpUnavailableException(CustomMcpUnavailable.unsupported);
    }
    final result = await client.setBundleEnabled(connectorsBundle, true);
    // Only `applied` means the service is there now: a restart-required
    // switch is saved for the next start.
    if (result.application != PluginApplication.applied) {
      throw CustomMcpUnavailableException(CustomMcpUnavailable.refused, result.error?.diagnostic);
    }
    _ref.invalidate(connectorsBundleProvider);
    // The service mounts with the composition reload that follows.
    for (var i = 0; i < 20; i++) {
      final list = await client.listCustomMcpServers();
      if (list != null) {
        _ref.invalidate(customMcpServersProvider);
        if (list.available) return list;
        throw const CustomMcpUnavailableException(CustomMcpUnavailable.unsupported);
      }
      await Future<void>.delayed(poll);
    }
    throw const CustomMcpUnavailableException(CustomMcpUnavailable.unsupported);
  }

  Future<void> save(McpServerDraft draft, {String? id}) async =>
      _client.saveCustomMcpServer(draft, revision: (await ensure()).revision!, id: id);

  Future<void> setEnabled(String id, bool enabled) async =>
      _client.setCustomMcpServerEnabled(id, enabled, revision: (await ensure()).revision!);

  Future<void> remove(String id) async => _client.removeCustomMcpServer(id, revision: (await ensure()).revision!);

  Future<List<McpImportSource>> scan() async {
    await ensure();
    return _client.scanMcpImports();
  }

  Future<List<McpImportResult>> import(List<McpImportItem> items) => _client.importMcpServers(items);
}
