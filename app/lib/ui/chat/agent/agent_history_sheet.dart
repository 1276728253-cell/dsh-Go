// 「历史会话」: the external agent's saved sessions on this Host; a pick
// resumes it in the chat.

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../l10n/l10n.dart';
import '../../../state/agent_backend_state.dart';
import '../../../state/connection_state.dart';
import '../../common/app_sheet.dart';
import '../../common/sheet_title_bar.dart';
import '../../features/feature_format.dart' show formatWhen;
import '../../settings/settings_widgets.dart' show SettingsTile;
import '../../theme/theme.dart';

/// The history of the agent on screen, [label] its name. [onPicked] runs once a
/// session is picked and the sheet has closed.
Future<void> showAgentHistorySheet(BuildContext context, {required String label, VoidCallback? onPicked}) async {
  final container = ProviderScope.containerOf(context, listen: false);
  final connection = container.read(activeConnectionProvider).value;
  final backend = container.read(agentChatProvider).backendId;
  if (connection == null || backend.isEmpty) return;
  await showAppSheet<void>(
    context,
    isScrollControlled: true,
    builder: (sheet) => AgentHistorySheet(
      label: label,
      load: connection.client.agentBackendSessions(backend),
      onPick: (summary) {
        Navigator.of(sheet).pop();
        unawaited(container.read(agentChatProvider.notifier).resume(summary));
        onPicked?.call();
      },
    ),
  );
}

class AgentHistorySheet extends StatelessWidget {
  const AgentHistorySheet({super.key, required this.label, required this.load, required this.onPick});

  final String label;
  final Future<List<AgentSessionSummary>> load;
  final ValueChanged<AgentSessionSummary> onPick;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final colors = DshColors.of(context);
    return SafeArea(
      top: false,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.8),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SheetTitleBar(l10n.agentBackendHistoryTitle(label)),
            Flexible(
              child: FutureBuilder<List<AgentSessionSummary>>(
                future: load,
                builder: (context, snapshot) {
                  final sessions = snapshot.data;
                  final message = snapshot.hasError
                      ? l10n.agentBackendHistoryFailed
                      : sessions == null
                      ? null
                      : sessions.isEmpty
                      ? l10n.agentBackendHistoryEmpty
                      : null;
                  if (sessions == null && message == null) {
                    return const Padding(
                      padding: EdgeInsets.all(32),
                      child: Center(child: CircularProgressIndicator.adaptive()),
                    );
                  }
                  if (message != null) {
                    return Padding(
                      padding: const EdgeInsets.fromLTRB(24, 8, 24, 32),
                      child: Text(
                        message,
                        textAlign: TextAlign.center,
                        style: TextStyle(color: colors.textTertiary),
                      ),
                    );
                  }
                  return SingleChildScrollView(
                    child: SheetGroup(
                      margin: const EdgeInsets.fromLTRB(SheetTitleBar.inset, 0, SheetTitleBar.inset, 12),
                      children: [
                        for (final session in sessions!)
                          SettingsTile(
                            title: session.title.isEmpty ? l10n.commonNewChat : session.title,
                            titleMaxLines: 2,
                            subtitle: [
                              if (session.updatedAt != null) formatWhen(session.updatedAt!),
                              if (session.cwd.isNotEmpty) session.cwd,
                            ].join(' · '),
                            onTap: () => onPick(session),
                          ),
                      ],
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
