// A new chat with an external agent, before the first message: DSH's own
// new-chat page (ChatEmptyState) with the agent in its head.
//
// ```
//                 ┌────┐
//                 │ ✳  │          ← the agent's mark on a quiet tile
//                 └────┘
//              Claude Code
//    在主机上运行，离开这里也会接着做完     ← 「正在启动…」 while it starts
//             ( ◷ 历史会话 )
//
//   ┌ ▣ 讲讲这个项目 ┐ ┌ ▣ 找个 bug 修掉 ┐
//   └ 结构、入口和运行 ┘ └ 复现、修好再验证 ┘
//   ┌ ▣ 补几个测试   ┐ ┌ ▣ 看看最近的改动 ┐
//   └ 挑最缺测试的地方 ┘ └ 提交和本地修改   ┘
// ```
//
// While the agent starts, the cards wait dimmed as DSH's do while its engine
// boots. No tip line: DSH's tips are about DSH.

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../l10n/l10n.dart';
import '../../../state/settings_state.dart';
import '../../theme/app_icons.dart';
import '../../theme/theme.dart';
import '../empty_actions.dart';
import '../empty_state.dart';
import 'agent_mark.dart';

class AgentEmptyState extends ConsumerWidget {
  const AgentEmptyState({
    super.key,
    required this.backendId,
    required this.label,
    required this.opening,
    required this.onHistory,
    required this.onSuggestion,
  });

  final String backendId;

  /// The agent's name, the page's title.
  final String label;

  /// The agent is starting: the cards wait.
  final bool opening;

  /// 「历史会话」: the agent's past sessions on this Host.
  final VoidCallback onHistory;

  /// A card's prompt.
  final ValueChanged<String> onSuggestion;

  static List<ChatSuggestion> suggestions(L10n l10n) => [
    ChatSuggestion(
      AppIcons.folderOpen,
      l10n.agentSuggestExplain,
      l10n.agentSuggestExplainPrompt,
      detail: l10n.agentSuggestExplainHint,
      tint: SuggestionTint.teal,
    ),
    ChatSuggestion(
      AppIcons.bug,
      l10n.agentSuggestFix,
      l10n.agentSuggestFixPrompt,
      detail: l10n.agentSuggestFixHint,
      tint: SuggestionTint.amber,
    ),
    ChatSuggestion(
      AppIcons.todo,
      l10n.agentSuggestTests,
      l10n.agentSuggestTestsPrompt,
      detail: l10n.agentSuggestTestsHint,
      tint: SuggestionTint.violet,
    ),
    ChatSuggestion(
      AppIcons.diff,
      l10n.agentSuggestChanges,
      l10n.agentSuggestChangesPrompt,
      detail: l10n.agentSuggestChangesHint,
      tint: SuggestionTint.blue,
    ),
  ];

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final compact = DshThemeStyle.of(context).emptyState.layout == ThemeEmptyLayout.compact;
    return Align(
      alignment: const Alignment(0, -0.25),
      child: SingleChildScrollView(
        child: ChatEmptyState(
          connected: !opening,
          starting: opening,
          hero: AgentMark(id: backendId, label: label, size: compact ? 44 : 52, quiet: true),
          title: label,
          subtitle: opening ? l10n.agentWelcomeStarting : l10n.agentWelcomeSubtitle,
          action: QuietChip(icon: AppIcons.history, label: l10n.agentBackendHistory, onTap: onHistory),
          suggestions: ref.watch(settingsProvider.select((s) => s.chatSuggestions)) ? suggestions(l10n) : const [],
          tips: const [],
          onSuggestion: (suggestion) => onSuggestion(suggestion.prompt),
        ),
      ),
    );
  }
}
