import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../l10n/l10n.dart';
import '../../../state/agent_backend_state.dart';
import '../../../state/connection_state.dart';
import '../../../state/workspaces_state.dart';
import '../../common/empty_view.dart';
import '../../common/pressable.dart';
import '../../theme/app_icons.dart';
import '../../theme/theme.dart';
import 'session_tile.dart';

/// The external agent's saved sessions on the active Host (in the drawer's
/// workspace when one is selected), newest first.
final agentSessionsProvider = FutureProvider.autoDispose<List<AgentSessionSummary>>((ref) async {
  final connection = ref.watch(activeConnectionProvider).value;
  final backend = ref.watch(activeAgentBackendProvider);
  final workspace = ref.watch(selectedWorkspaceProvider);
  // A new session shows up once its first turn ends.
  ref.watch(agentChatProvider.select((v) => (v.session?.key, v.running)));
  if (connection == null || backend == null) return const [];
  final sessions = await connection.client.agentBackendSessions(backend, cwd: workspace?.path);
  return [...sessions]..sort((a, b) => (b.updatedAt ?? DateTime(0)).compareTo(a.updatedAt ?? DateTime(0)));
});

/// The drawer's conversation list while an external agent engine is in use.
class AgentSessionDrawerList extends ConsumerWidget {
  const AgentSessionDrawerList({super.key, required this.onClose});

  final VoidCallback onClose;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final backend = ref.watch(activeAgentBackendProvider)!;
    final label = ref.watch(
      agentBackendsProvider.select((s) => s.value?.backends.where((b) => b.id == backend).firstOrNull?.label),
    );
    final live = ref.watch(
      agentBackendsProvider.select(
        (s) => {
          for (final session in s.value?.live ?? const <AgentLiveSession>[])
            if (session.backendId == backend) session.sessionId: session.status,
        },
      ),
    );
    final view = ref.watch(agentChatProvider.select((v) => (id: v.session?.sessionId, running: v.running)));
    final sessions = ref.watch(agentSessionsProvider);
    final rows = sessions.value ?? const <AgentSessionSummary>[];

    return ListView(
      padding: const EdgeInsets.fromLTRB(10, 0, 10, 16),
      children: [
        DrawerEyebrow(l10n.agentBackendHistoryTitle(label ?? backend)),
        if (sessions.isLoading && rows.isEmpty)
          const Padding(
            padding: EdgeInsets.all(24),
            child: Center(child: CircularProgressIndicator.adaptive()),
          )
        else if (sessions.hasError && rows.isEmpty)
          EmptyView(
            compact: true,
            icon: AppIcons.offline,
            title: l10n.agentBackendHistoryFailed,
            actionLabel: l10n.commonRetry,
            onAction: () => ref.invalidate(agentSessionsProvider),
          )
        else if (rows.isEmpty)
          Padding(
            padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
            child: Text(
              l10n.agentBackendHistoryEmpty,
              style: Theme.of(context).textTheme.bodySmall?.copyWith(color: DshColors.of(context).textTertiary),
            ),
          ),
        for (final session in rows)
          SessionTile(
            title: session.title.isEmpty ? l10n.commonNewChat : session.title,
            running: session.id == view.id ? view.running : live[session.id] == 'running',
            current: session.id == view.id,
            onTap: () {
              if (session.id != view.id) unawaited(ref.read(agentChatProvider.notifier).resume(session));
              onClose();
            },
            onLongPress: null,
          ),
        const SizedBox(height: 12),
        _BackToDsh(
          onTap: () {
            unawaited(ref.read(agentBackendChoiceProvider.notifier).select(null));
            onClose();
          },
        ),
      ],
    );
  }
}

class _BackToDsh extends StatelessWidget {
  const _BackToDsh({required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return Pressable(
      scale: 0.985,
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          onTap: onTap,
          splashFactory: rowSplash(context),
          customBorder: Squircle.border(AppShape.md),
          child: SizedBox(
            height: 44,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10),
              child: Row(
                children: [
                  Icon(AppIcons.engine, size: 20, color: scheme.onSurfaceVariant),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      context.l10n.agentBackendBackToDsh,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodyLarge?.copyWith(fontSize: 15, height: 1.4, color: scheme.onSurface),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
