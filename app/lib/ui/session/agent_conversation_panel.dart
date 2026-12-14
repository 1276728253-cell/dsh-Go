// The side panel while an external agent's conversation is open (Claude Code,
// Codex, an ACP agent) instead of a DSH one: the agent's mark and name, 信息,
// then 进度, 子代理 and 改动 once the conversation has any, the shortcuts at the
// foot. Made of [ConversationPanel]'s parts; nothing in it reads the DSH
// conversation behind it.
//
// ```
//   [✳] Claude Code                     ◷  ✎
//   (ⓘ 信息) (☑ 进度) (⑂ 子代理) (± 改动)
//
//     把登录迁到新接口
//     共 3 轮 · 进行中
//   ╭ 用时  步骤  改动文件  tokens/秒 ──╮
//   │ 上下文 ▬▬▬▬▬▬▬▬▬            34% │
//   ╰──────────────────────────────────╯
//   ╭ 工作区 · 主机 · 模型 · 权限模式 … ╮
//   ╰ 换个 Agent 接着做              › ╯
//     进度 ›     子代理 ›
// ```
//
// A new chat (no session yet) shows what is known — where it will run, the
// agent's version — and the shortcuts as a list, as 快捷入口 does without a
// conversation.

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../feel/feel.dart';
import '../../l10n/l10n.dart';
import '../../state/agent_backend_state.dart';
import '../../state/connection_state.dart';
import '../../state/quick_panel_state.dart';
import '../../state/session_search.dart' show folderLabel;
import '../../state/workspaces_state.dart';
import '../agents/agent_widgets.dart' show AgentRow;
import '../chat/agent/agent_handoff_sheet.dart';
import '../chat/agent/agent_history_sheet.dart';
import '../chat/agent/agent_lane_page.dart';
import '../chat/agent/agent_mark.dart';
import '../chat/agent/agent_session_sheet.dart';
import '../chat/chat_header.dart' show ChatHeader;
import '../chat/dock/goal_bar.dart' show goalHeadline;
import '../chat/model_sheet.dart' show effortLabel;
import '../chat/run_info.dart' show formatClock, formatSpan, speedFigure, tracesTokensPerSecond;
import '../chat/turn_summary.dart' show FileChange, sessionChangesOf;
import '../chat/usage_sheet.dart' show formatPercent, formatTokens;
import '../chat/widgets/live_clock.dart';
import '../common/fade_in.dart';
import '../common/list_page_row.dart';
import '../common/page_hero.dart' show HeroStat;
import '../common/status_dot.dart' show StatusTone;
import '../common/think_glyph.dart';
import '../remote/agent_settings_page.dart';
import '../shell/drawer/drawer_destination.dart';
import '../shell/quick_panel.dart' show DrawerDestinationLook;
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import 'conversation_overview.dart';
import 'conversation_panel.dart';
import 'session_detail_page.dart';

/// The pane showing; it comes back as it was left (信息 once that one has gone).
class AgentPaneController extends Notifier<String> {
  @override
  String build() => AgentConversationPanel.info;

  void select(String pane) => state = pane;
}

final agentPaneProvider = NotifierProvider<AgentPaneController, String>(AgentPaneController.new);

/// The external agent's conversation ([agentChatProvider]) as the side panel shows it.
class AgentConversationPanel extends ConsumerWidget {
  const AgentConversationPanel({super.key, this.onOpen});

  /// Opens a shortcut; null lists none (beside the chat on a wide window, where the
  /// conversation list has them).
  final ValueChanged<DrawerDestination>? onOpen;

  static const info = 'info';
  static const progress = 'progress';
  static const subagents = 'subagents';
  static const changes = 'changes';

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final view = ref.watch(agentChatProvider);
    final backend = ref.watch(
      agentBackendsProvider.select((s) => s.value?.backends.where((b) => b.id == view.backendId).firstOrNull),
    );
    final label = backend?.label ?? view.backendId;
    final started = view.started || view.items.isNotEmpty;
    final files = sessionChangesOf(view.items.whereType<ToolChatItem>());
    final todos = [for (final todo in view.transcript.todos) TodoItem(todo.content, todo.status)];
    final goal = view.transcript.goal;
    // Newest first.
    final lanes = view.transcript.lanes.values.toList().reversed.toList();
    final panes = [
      (id: info, icon: AppIcons.info, label: l10n.shellPanelOverview),
      if (goal != null || todos.isNotEmpty) (id: progress, icon: AppIcons.todo, label: l10n.hubTabProgress),
      if (lanes.isNotEmpty) (id: subagents, icon: AppIcons.subagents, label: l10n.hubTabSubagents),
      if (files.isNotEmpty) (id: changes, icon: AppIcons.diff, label: l10n.hubTabChanges),
    ];
    final picked = ref.watch(agentPaneProvider);
    final pane = panes.any((p) => p.id == picked) ? picked : info;
    void show(String id) {
      Feel.tick();
      ref.read(agentPaneProvider.notifier).select(id);
    }

    // What changes the conversation slides the phone's panel away, to the chat.
    void toChat() {
      if (context.mounted) ConversationPanelClose.of(context);
    }

    Future<void> handOff() async {
      await showAgentHandoffSheet(context);
      // Another agent has it now: its first message waits in the composer.
      if (context.mounted && ref.read(agentChatProvider).backendId != view.backendId) toChat();
    }

    final onOpen = this.onOpen;
    final destinations = onOpen == null
        ? const <DrawerDestination>[]
        : ref.watch(quickPanelProvider.select((p) => p.items));
    final body = switch (pane) {
      progress => _ProgressPane(goal: goal, todos: todos),
      subagents => _SubagentsPane(lanes: lanes),
      changes => ChangesList(files: files, lastTurn: changesLastTurn(files, view.turns), padding: _paneListPadding),
      _ => _Overview(
        view: view,
        label: label,
        version: view.transcript.backendVersion ?? backend?.version,
        started: started,
        files: files,
        todos: todos,
        lanes: lanes,
        onPane: show,
        onHandOff: () => unawaited(handOff()),
        // A new chat has little to show yet: the shortcuts are a list, as on 快捷入口.
        shortcuts: started ? const [] : destinations,
        onOpen: onOpen,
      ),
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 8, 8),
          child: Row(
            children: [
              AgentMark(id: view.backendId, label: label),
              const SizedBox(width: 10),
              Expanded(
                child: Semantics(
                  header: true,
                  child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, style: theme.textTheme.titleMedium),
                ),
              ),
              const SizedBox(width: 4),
              PanelKey(
                key: const ValueKey('agent-pane-history'),
                icon: AppIcons.history,
                label: l10n.agentBackendHistory,
                onTap: () => unawaited(showAgentHistorySheet(context, label: label, onPicked: toChat)),
              ),
              if (started)
                PanelKey(
                  key: const ValueKey('agent-pane-new-chat'),
                  icon: AppIcons.newChat,
                  label: l10n.commonNewChat,
                  onTap: () {
                    Feel.tick();
                    unawaited(ref.read(agentChatProvider.notifier).newChat());
                    toChat();
                  },
                ),
            ],
          ),
        ),
        if (panes.length > 1)
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: Row(
              children: [
                for (final p in panes) ...[
                  PanelChip(
                    key: ValueKey('agent-pane-${p.id}'),
                    icon: p.icon,
                    label: p.label,
                    selected: p.id == pane,
                    onTap: () => show(p.id),
                  ),
                  if (p != panes.last) const SizedBox(width: 6),
                ],
              ],
            ),
          ),
        Expanded(
          // Not the chat's scroll controller, which a tap on the status bar goes to.
          child: PrimaryScrollController.none(
            child: AnimatedSwitcher(
              duration: AppMotion.of(context, AppMotion.quick),
              child: KeyedSubtree(key: ValueKey('${view.backendId}/${view.session?.sessionId}/$pane'), child: body),
            ),
          ),
        ),
        if (started && onOpen != null && destinations.isNotEmpty)
          PanelShortcuts(destinations: destinations, onOpen: onOpen),
      ],
    );
  }
}

/// 对话详情 beside the chat on a wide window while an external agent's conversation
/// is open: the column's bar on the chat header's line, then [AgentConversationPanel].
class AgentDetailPanel extends StatelessWidget {
  const AgentDetailPanel({super.key});

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      SizedBox(height: MediaQuery.paddingOf(context).top),
      DetailPanelBar(height: ChatHeader.barHeightOf(context)),
      const Expanded(child: SafeArea(top: false, left: false, right: false, child: AgentConversationPanel())),
    ],
  );
}

// -----------------------------------------------------------------------------
// 信息

class _Overview extends StatelessWidget {
  const _Overview({
    required this.view,
    required this.label,
    required this.version,
    required this.started,
    required this.files,
    required this.todos,
    required this.lanes,
    required this.onPane,
    required this.onHandOff,
    required this.shortcuts,
    required this.onOpen,
  });

  final AgentChatView view;

  /// The agent's name.
  final String label;
  final String? version;
  final bool started;
  final List<FileChange> files;
  final List<TodoItem> todos;
  final List<AgentLane> lanes;
  final ValueChanged<String> onPane;
  final VoidCallback onHandOff;
  final List<DrawerDestination> shortcuts;
  final ValueChanged<DrawerDestination>? onOpen;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final goal = view.transcript.goal;
    final onOpen = this.onOpen;
    return ListView(
      padding: const EdgeInsets.only(top: 8, bottom: 8),
      children: [
        _Title(view: view, label: label, started: started),
        if (started)
          _Figures(
            view: view,
            files: files.length,
            onChanges: files.isEmpty ? null : () => onPane(AgentConversationPanel.changes),
          ),
        _Basics(view: view, version: version, started: started, onHandOff: onHandOff),
        if (goal != null || todos.isNotEmpty)
          _Progress(goal: goal, todos: todos, onMore: () => onPane(AgentConversationPanel.progress)),
        if (lanes.isNotEmpty) _Subagents(lanes: lanes, onMore: () => onPane(AgentConversationPanel.subagents)),
        if (onOpen != null && shortcuts.isNotEmpty)
          PanelCard(
            title: l10n.shellQuickPanel,
            children: [
              for (final destination in shortcuts)
                ListPageRow(
                  key: ValueKey('quick-panel-${destination.name}'),
                  icon: destination.icon,
                  title: destination.label(l10n),
                  chevron: false,
                  onTap: () => onOpen(destination),
                ),
            ],
          ),
      ],
    );
  }
}

/// The conversation's title and how far it has come; a new chat says where it runs.
class _Title extends StatelessWidget {
  const _Title({required this.view, required this.label, required this.started});

  final AgentChatView view;
  final String label;
  final bool started;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final turns = view.turns;
    final title = view.title?.trim() ?? '';
    final line = !started
        ? (view.opening ? l10n.agentBackendStarting(label) : l10n.agentBackendEmptyHint(label))
        : turns.isEmpty
        ? l10n.hubSessionNoTurns
        : view.running
        ? l10n.hubSessionTurnsRunning(turns.length)
        : l10n.hubSessionTurns(turns.length);
    // The insets of DSH's title, which is a key to rename it; this one is not.
    return Padding(
      padding: const EdgeInsets.fromLTRB(24, 4, 24, 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            title.isEmpty ? l10n.commonNewChat : title,
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.titleMedium,
          ),
          const SizedBox(height: 4),
          Text(
            line,
            maxLines: started ? 1 : 3,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.bodySmall?.copyWith(color: DshColors.of(context).textTertiary),
          ),
        ],
      ),
    );
  }
}

/// Time, steps, changed files and output speed, then the context window and the
/// tokens spent.
class _Figures extends StatelessWidget {
  const _Figures({required this.view, required this.files, required this.onChanges});

  final AgentChatView view;
  final int files;

  /// To 改动; null without changes.
  final VoidCallback? onChanges;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final turns = view.turns;
    final running = turns.where((t) => t.running).lastOrNull;
    final finished = turns.fold(Duration.zero, (sum, t) => sum + (t.duration ?? Duration.zero));
    final steps = turns.fold(0, (sum, t) => sum + t.steps);
    final speed = speedFigure(tracesTokensPerSecond(turns));
    final usage = turns.expand((t) => t.spans).fold(TraceUsage.zero, (sum, s) => sum.add(s.usage));
    void openContext() => unawaited(showAgentSessionSheet(context, focus: AgentSheetFocus.context));

    Widget stat(Key key, Widget figure, VoidCallback? onTap) => Expanded(
      child: InkWell(
        key: key,
        onTap: onTap,
        customBorder: Squircle.border(AppShape.sm),
        child: Padding(padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6), child: figure),
      ),
    );

    return PanelCard(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 6, 12, 0),
          child: PanelFigures(
            labels: [
              l10n.hubSessionElapsed,
              l10n.hubSessionSteps,
              l10n.hubSessionChangedFiles,
              l10n.hubSessionTokenSpeed,
            ],
            labelStyle: Theme.of(context).textTheme.bodySmall!,
            children: [
              stat(
                const ValueKey('agent-overview-elapsed'),
                running == null
                    ? HeroStat(value: formatClock(finished), label: l10n.hubSessionElapsed)
                    : LiveElapsed(
                        since: running.start,
                        builder: (context, live) => HeroStat(
                          value: formatClock(finished + (live ?? Duration.zero)),
                          label: l10n.hubSessionElapsed,
                        ),
                      ),
                null,
              ),
              stat(
                const ValueKey('agent-overview-steps'),
                HeroStat(value: '$steps', label: l10n.hubSessionSteps),
                null,
              ),
              stat(
                const ValueKey('agent-overview-files'),
                HeroStat(value: '$files', label: l10n.hubSessionChangedFiles),
                onChanges,
              ),
              stat(
                const ValueKey('agent-overview-speed'),
                HeroStat(value: speed ?? '—', label: l10n.hubSessionTokenSpeed),
                openContext,
              ),
            ],
          ),
        ),
        PanelContextRow(
          fraction: view.contextFraction,
          used: view.transcript.contextUsed,
          window: view.transcript.contextMax,
          hasTokens: usage.total > 0,
          facts: [
            if (usage.total > 0) l10n.shellPanelTokensUsed(formatTokens(usage.total)),
            if (usage.cacheHitRate case final rate?) l10n.hubSessionCacheHit(formatPercent(rate)),
          ],
          onTap: openContext,
        ),
      ],
    );
  }
}

/// Where and how it runs: workspace, host, model, thinking depth, permission mode,
/// usage limits, cost and the agent's version, its settings page; then handing it
/// to another agent. The settable ones open the agent's session sheet there.
class _Basics extends ConsumerWidget {
  const _Basics({required this.view, required this.version, required this.started, required this.onHandOff});

  final AgentChatView view;
  final String? version;
  final bool started;

  /// 「换个 Agent 接着做」.
  final VoidCallback onHandOff;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final caps = view.capabilities;
    final transcript = view.transcript;
    // A new chat starts in the drawer's workspace when one is picked.
    final cwd = [
      transcript.cwd,
      view.session?.cwd,
      if (!started) ref.watch(selectedWorkspaceProvider)?.path,
    ].firstWhere((c) => c?.isNotEmpty ?? false, orElse: () => null);
    final workspace = folderLabel(cwd);
    final connection = ref.watch(activeConnectionProvider).value;
    final model = view.model;
    final modelName = caps.models.where((o) => o.id == model).firstOrNull?.label ?? agentShortModel(model);
    final effort = switch (view.effort) {
      final id? => effortLabel(id, caps.efforts.where((o) => o.id == id).firstOrNull?.label),
      null => null,
    };
    final mode = switch (view.mode) {
      final id? => caps.modes.where((o) => o.id == id).firstOrNull?.label ?? id,
      null => null,
    };
    AgentRateWindow? limit;
    for (final window in transcript.rateLimits) {
      if (window.utilization > (limit?.utilization ?? -1)) limit = window;
    }
    final cost = transcript.cost;
    VoidCallback sheet(AgentSheetFocus focus) =>
        () => unawaited(showAgentSessionSheet(context, focus: focus));
    return LayoutBuilder(
      builder: (context, constraints) {
        final under = panelValueUnder(context, constraints);
        ListPageRow setting({
          Key? key,
          IconData? icon,
          Widget? leading,
          required String title,
          String? value,
          VoidCallback? onTap,
        }) => ListPageRow(
          key: key,
          icon: icon,
          leading: leading,
          title: title,
          value: under ? null : value,
          subtitle: under ? value : null,
          onTap: onTap,
        );
        return PanelCard(
          children: [
            if (workspace != null)
              setting(
                key: const ValueKey('agent-overview-workspace'),
                icon: AppIcons.workspace,
                title: l10n.shellPanelWorkspace,
                value: workspace,
              ),
            setting(
              icon: AppIcons.remoteHosts,
              title: l10n.shellPanelHost,
              value: connection?.label ?? l10n.commonThisPhone,
            ),
            if (modelName != null)
              setting(
                key: const ValueKey('agent-overview-model'),
                icon: AppIcons.model,
                title: l10n.shellPanelModel,
                value: modelName,
                onTap: caps.canSwitchModel ? sheet(AgentSheetFocus.model) : null,
              ),
            if (effort != null)
              setting(
                key: const ValueKey('agent-overview-effort'),
                leading: ThinkGlyph(size: 20, color: Theme.of(context).colorScheme.onSurfaceVariant),
                title: l10n.engineFieldReasoningEffort,
                value: effort,
                onTap: caps.efforts.isNotEmpty ? sheet(AgentSheetFocus.model) : null,
              ),
            if (mode != null)
              setting(
                key: const ValueKey('agent-overview-mode'),
                icon: AppIcons.permissions,
                title: l10n.agentControlMode,
                value: mode,
                onTap: caps.modes.isNotEmpty ? sheet(AgentSheetFocus.mode) : null,
              ),
            if (limit != null)
              setting(
                key: const ValueKey('agent-overview-limits'),
                icon: AppIcons.chart,
                title: l10n.agentControlLimits,
                value: '${agentRateWindowLabel(l10n, limit.name)} ${formatPercent(limit.utilization.clamp(0.0, 1.0))}',
                onTap: sheet(AgentSheetFocus.context),
              ),
            if (cost != null) setting(icon: AppIcons.balance, title: l10n.agentControlCost, value: agentMoney(cost)),
            if (version != null)
              setting(
                key: const ValueKey('agent-overview-version'),
                icon: AppIcons.info,
                title: l10n.commonVersion,
                value: version,
              ),
            setting(
              key: const ValueKey('agent-overview-settings'),
              icon: AppIcons.settings,
              title: l10n.agentSettingsTitle,
              onTap: () => unawaited(Navigator.of(context).push(AgentSettingsPage.route(view.backendId))),
            ),
            if (view.session != null)
              setting(
                key: const ValueKey('agent-overview-handoff'),
                icon: AppIcons.swap,
                title: l10n.agentHandoffTitle,
                onTap: onHandOff,
              ),
          ],
        );
      },
    );
  }
}

/// 进度: the goal, and what is left on the to-do list.
class _Progress extends StatelessWidget {
  const _Progress({required this.goal, required this.todos, required this.onMore});

  final AgentGoal? goal;
  final List<TodoItem> todos;
  final VoidCallback onMore;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final goal = this.goal;
    return PanelCard(
      title: l10n.hubTabProgress,
      onMore: onMore,
      children: [
        if (goal != null)
          ListPageRow(
            icon: goalPhaseIcon(goal.phase),
            iconColor: goalPhaseColor(context, goal.phase),
            title: goal.objective,
            titleMaxLines: 2,
            subtitle: [
              goalPhaseState(goal.phase, blockedReason: _blockedReason(goal)),
              ?_goalMeta(l10n, goal),
            ].join(' · '),
            onTap: onMore,
            chevron: false,
          ),
        if (todos.isNotEmpty) ...panelTodoRows(context, todos, onMore: onMore),
      ],
    );
  }
}

/// 子代理: who the agent sent out, and how each is doing.
class _Subagents extends StatelessWidget {
  const _Subagents({required this.lanes, required this.onMore});

  final List<AgentLane> lanes;
  final VoidCallback onMore;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final running = lanes.where((lane) => lane.status == 'running').length;
    final failed = lanes.where((lane) => lane.status == 'failed').length;
    final summary = [if (running > 0) l10n.botsRunningCount(running), if (failed > 0) l10n.botsFailedCount(failed)];
    return PanelCard(
      title: l10n.hubTabSubagents,
      summary: Text(summary.isEmpty ? l10n.botsSubagentCount(lanes.length) : summary.join(' · ')),
      onMore: onMore,
      children: [
        for (final lane in lanes.take(panelCardRows)) _LaneRow(lane: lane),
        if (lanes.length > panelCardRows)
          PanelMore(label: l10n.shellPanelMore(lanes.length - panelCardRows), onTap: onMore),
      ],
    );
  }
}

// -----------------------------------------------------------------------------
// 进度 · 子代理 in full (改动 is [ChangesList])

const _paneListPadding = EdgeInsets.only(top: 4, bottom: 16);

class _ProgressPane extends StatelessWidget {
  const _ProgressPane({required this.goal, required this.todos});

  final AgentGoal? goal;
  final List<TodoItem> todos;

  @override
  Widget build(BuildContext context) {
    final goal = this.goal;
    final sections = [
      if (goal != null)
        GoalCard(
          objective: goal.objective,
          phase: goal.phase,
          blockedReason: _blockedReason(goal),
          meta: _goalMeta(context.l10n, goal),
        ),
      if (todos.isNotEmpty) TodoListSection(todos: todos),
    ];
    return ListView(
      padding: _paneListPadding,
      children: [
        for (final (i, section) in sections.indexed) ...[
          if (i > 0) const SizedBox(height: 24),
          FadeSlideIn(index: i, child: section),
        ],
      ],
    );
  }
}

class _SubagentsPane extends StatelessWidget {
  const _SubagentsPane({required this.lanes});

  final List<AgentLane> lanes;

  @override
  Widget build(BuildContext context) => ListView(
    padding: _paneListPadding,
    children: [
      ListPageCard(
        title: context.l10n.botsSubagentCount(lanes.length),
        children: [
          for (final (i, lane) in lanes.indexed)
            FadeSlideIn(
              index: i,
              child: _LaneRow(lane: lane),
            ),
        ],
      ),
    ],
  );
}

/// A subagent: what it was asked, how it is doing, what it has used; it opens
/// its own conversation.
class _LaneRow extends StatelessWidget {
  const _LaneRow({required this.lane});

  final AgentLane lane;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final running = lane.status == 'running';
    final (tone, state) = switch (lane.status) {
      'running' => (StatusTone.busy, l10n.agentLaneRunning),
      'completed' => (StatusTone.ok, l10n.agentLaneDone),
      'failed' => (StatusTone.error, l10n.agentLaneFailed),
      'cancelled' => (StatusTone.idle, l10n.agentLaneCancelled),
      _ => (StatusTone.idle, l10n.agentLaneUnknown),
    };
    final facts = [
      if (running && (lane.lastTool?.isNotEmpty ?? false)) lane.lastTool!,
      ?lane.model,
      if (lane.toolUses case final uses?) l10n.agentLaneTools(uses),
      if (lane.durationMs case final ms?) formatSpan(Duration(milliseconds: ms)),
    ];
    final title = goalHeadline(lane.description);
    final style = Theme.of(context).textTheme.bodySmall?.copyWith(color: DshColors.of(context).textTertiary);
    return AgentRow(
      name: lane.kind ?? title,
      title: title.isEmpty ? l10n.agentLaneTitle : title,
      subtitle: Text(
        facts.isEmpty ? lane.kind ?? state : facts.join(' · '),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: style == null ? null : AppType.tabular(style),
      ),
      tone: tone,
      stateLabel: state,
      onTap: () => Navigator.of(context).push(AgentLanePage.route(lane.callId)),
    );
  }
}

// -----------------------------------------------------------------------------

String? _blockedReason(AgentGoal goal) => switch (goal.blocked?.trim()) {
  final reason? when reason.isNotEmpty && goal.phase == 'blocked' => reason,
  _ => null,
};

/// The budget spent and the time taken, when the agent reports them.
String? _goalMeta(L10n l10n, AgentGoal goal) {
  final parts = [
    if (goal.tokenBudget case final budget? when budget > 0)
      l10n.agentControlGoalBudget(formatTokens(goal.tokensUsed ?? 0), formatTokens(budget)),
    if (goal.seconds case final seconds? when seconds > 0) formatSpan(Duration(seconds: seconds)),
  ];
  return parts.isEmpty ? null : parts.join(' · ');
}
