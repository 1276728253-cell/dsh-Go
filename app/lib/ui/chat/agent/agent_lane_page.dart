import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../l10n/l10n.dart';
import '../../../state/agent_backend_state.dart';
import '../../common/status_chip.dart';
import '../../shell/page_frame.dart';
import '../../theme/theme.dart';
import '../agent_chat_list.dart';
import '../tool_view.dart';

/// A subagent's own conversation (Claude's Agent tool, Codex's collab
/// agents): what it was asked, what it ran and said, how it ended.
class AgentLanePage extends ConsumerWidget {
  const AgentLanePage({super.key, required this.callId});

  final String callId;

  static Route<void> route(String callId) => MaterialPageRoute<void>(builder: (_) => AgentLanePage(callId: callId));

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    // Every push rebuilds the lane from the live transcript.
    ref.watch(agentChatProvider.select((v) => v.revision));
    final lane = ref.read(agentChatProvider).transcript.lanes[callId];
    final tool = ref
        .read(agentChatProvider)
        .items
        .whereType<ToolChatItem>()
        .where((t) => t.callId == callId)
        .firstOrNull;
    final prompt = tool == null ? null : ToolView.of(tool).arg('prompt');
    final running = lane?.status == 'running';
    final (tone, state) = switch (lane?.status) {
      'running' => (StatusTone.busy, l10n.agentLaneRunning),
      'completed' => (StatusTone.ok, l10n.agentLaneDone),
      'failed' => (StatusTone.error, l10n.agentLaneFailed),
      'cancelled' => (StatusTone.idle, l10n.agentLaneCancelled),
      _ => (StatusTone.idle, l10n.agentLaneUnknown),
    };
    final facts = [
      if (lane?.model != null) lane!.model!,
      if (lane?.toolUses != null) l10n.agentLaneTools(lane!.toolUses!),
      if (lane?.tokens != null) l10n.agentLaneTokens(lane!.tokens!),
      if (lane?.durationMs != null) '${(lane!.durationMs! / 1000).toStringAsFixed(1)}s',
    ];
    final items = lane?.transcript.items ?? const <ChatItem>[];

    return AppPage(
      title: lane?.description.isNotEmpty == true ? lane!.description : l10n.agentLaneTitle,
      slivers: [
        SliverToBoxAdapter(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    AnimatedStatusDot(tone: tone, size: 7),
                    const SizedBox(width: 6),
                    Text(state, style: theme.textTheme.labelMedium?.copyWith(color: colors.textTertiary)),
                    if (facts.isNotEmpty) ...[
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          facts.join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppType.tabular(theme.textTheme.labelMedium!.copyWith(color: colors.textTertiary)),
                        ),
                      ),
                    ],
                  ],
                ),
                if (lane?.summary?.isNotEmpty == true) ...[
                  const SizedBox(height: 8),
                  Text(lane!.summary!, style: theme.textTheme.bodyMedium),
                ],
              ],
            ),
          ),
        ),
        SliverToBoxAdapter(
          child: AgentChatList(
            items: [
              if (prompt != null && prompt.trim().isNotEmpty)
                UserChatItem(
                  seq: -1,
                  time: DateTime.fromMillisecondsSinceEpoch(0),
                  text: prompt,
                  images: const [],
                  files: const [],
                ),
              ...items,
            ],
            turns: lane?.transcript.turns ?? const [],
            running: running,
            transcript: lane?.transcript,
            readOnly: true,
            scrollable: false,
            onOpenSubagent: (id) {
              Navigator.of(context).push(AgentLanePage.route(id));
              return true;
            },
            topPadding: 8,
            bottomPadding: 24,
          ),
        ),
      ],
    );
  }
}
