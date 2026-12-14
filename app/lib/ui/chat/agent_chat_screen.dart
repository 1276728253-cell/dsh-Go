import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../feel/feel.dart';
import '../../l10n/l10n.dart';
import '../../state/agent_backend_state.dart';
import '../../state/chat_state.dart' show SendMode;
import '../../state/commands_state.dart';
import '../../state/connection_state.dart';
import '../../state/run_activity.dart';
import '../common/app_sheet.dart';
import '../common/brief_notice.dart';
import '../common/sheet_title_bar.dart';
import '../common/status_dot.dart';
import '../features/feature_format.dart';
import '../settings/settings_widgets.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import 'agent/agent_docks.dart';
import 'agent/agent_lane_page.dart';
import 'agent/agent_session_sheet.dart';
import 'agent_chat_list.dart';
import 'chat_header.dart';
import 'composer.dart';
import 'usage_sheet.dart' show ContextRing;
import 'run_info.dart' show narrationOf, toolVerb;
import 'slash_palette.dart';
import 'tool_view.dart';
import 'widgets/activity_strip.dart';
import 'widgets/notice_row.dart' show ErrorBanner;

/// The chat when the Host's agent engine is an external one (Claude Code,
/// Codex, an ACP agent): DSH's own rows, cards and composer, fed by
/// [agentChatProvider], plus what those agents have that DSH does not
/// (plan review, sign-in steps, subagent lanes, background tasks, goals,
/// permission modes, reasoning effort, rate limits).
class AgentChatScreen extends ConsumerStatefulWidget {
  const AgentChatScreen({super.key, this.onOpenDrawer});

  final VoidCallback? onOpenDrawer;

  @override
  ConsumerState<AgentChatScreen> createState() => _AgentChatScreenState();
}

class _AgentChatScreenState extends ConsumerState<AgentChatScreen> {
  final _input = TextEditingController();
  final _focus = FocusNode();
  StreamSubscription<String>? _toasts;
  String? _dismissedSlash;

  @override
  void initState() {
    super.initState();
    _toasts = ref.read(agentChatProvider.notifier).toasts.listen((text) {
      if (mounted) showBriefNotice(context, text);
    });
    _input.addListener(_onInput);
    _takeDraft(ref.read(agentDraftProvider));
  }

  /// A handoff's first message: into the composer, for the user to send.
  void _takeDraft(String? text) {
    if (text == null) return;
    _input.text = text;
    _focus.requestFocus();
    Future.microtask(() => ref.read(agentDraftProvider.notifier).put(null));
  }

  @override
  void dispose() {
    unawaited(_toasts?.cancel());
    _input.dispose();
    _focus.dispose();
    super.dispose();
  }

  void _onInput() {
    if (_dismissedSlash != null && _dismissedSlash != _input.text) _dismissedSlash = null;
    setState(() {});
  }

  AgentChatController get _controller => ref.read(agentChatProvider.notifier);

  void _send([SendMode mode = SendMode.queue]) {
    final text = _input.text;
    if (text.trim().isEmpty) return;
    final view = ref.read(agentChatProvider);
    // An ACP agent takes one prompt at a time: the draft waits for the turn.
    if (view.running && !view.acceptsWhileRunning) {
      showBriefNotice(context, context.l10n.agentBackendBusy);
      return;
    }
    final palette = _palette(_commandsOf(view));
    if (palette case PaletteMatches(:final commands, typed: true) when commands.isNotEmpty) {
      return _pick(commands.first);
    }
    _input.clear();
    unawaited(switch (mode) {
      SendMode.interrupt => _controller.interruptAndSend(text),
      SendMode.steer => _controller.send(text, steer: true),
      _ => _controller.send(text),
    });
  }

  Future<void> _sendOptions() async {
    final view = ref.read(agentChatProvider);
    if (!view.running || !view.acceptsWhileRunning) return _send();
    final mode = await showAppSheet<SendMode>(
      context,
      builder: (sheet) => SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SheetTitleBar(context.l10n.chatSendMode),
            SheetGroup(
              margin: const EdgeInsets.symmetric(horizontal: SheetTitleBar.inset),
              children: [
                for (final (mode, icon, title, subtitle) in [
                  (SendMode.steer, AppIcons.steer, context.l10n.chatSteer, context.l10n.chatSteerHint),
                  (
                    SendMode.interrupt,
                    AppIcons.interrupt,
                    context.l10n.chatInterruptAndSend,
                    context.l10n.chatInterruptHint,
                  ),
                  (SendMode.queue, AppIcons.queued, context.l10n.chatQueue, context.l10n.chatQueueHint),
                ])
                  SettingsTile(
                    tinted: false,
                    chevron: false,
                    icon: icon,
                    title: title,
                    subtitle: subtitle,
                    onTap: () => Navigator.pop(sheet, mode),
                  ),
              ],
            ),
            const SizedBox(height: 20),
          ],
        ),
      ),
    );
    if (mode != null && mounted) _send(mode);
  }

  /// What the App runs itself (the session's controls), then the backend's
  /// own commands, which run as messages.
  List<SlashCommand> _commandsOf(AgentChatView view) {
    final l10n = context.l10n;
    final caps = view.capabilities;
    final own = [
      (name: 'new', label: l10n.commonNewChat, description: l10n.agentSlashNewHint),
      (name: 'clear', label: l10n.agentSlashClearLabel, description: l10n.agentSlashNewHint),
      // Before a session opens, the Host's list says whether it signs in inside one.
      if (caps.login || (view.session == null && _signsInInSession(view.backendId)))
        (name: 'login', label: l10n.agentSlashLoginLabel, description: l10n.agentSlashLoginHint),
      if (caps.canSwitchModel)
        (name: 'model', label: l10n.stateModelLabel, description: l10n.stateCommandModelDescription),
      if (caps.modes.isNotEmpty) (name: 'mode', label: l10n.agentSlashModeLabel, description: l10n.agentSlashModeHint),
      if (caps.compact)
        (name: 'compact', label: l10n.stateCompactLabel, description: l10n.stateCommandCompactDescription),
      if (caps.init) (name: 'init', label: l10n.agentSlashInitLabel, description: l10n.agentSlashInitHint),
      if (caps.context) (name: 'context', label: l10n.agentSlashContextLabel, description: l10n.agentSlashContextHint),
      (name: 'status', label: l10n.agentSlashStatusLabel, description: l10n.agentSlashStatusHint),
    ];
    final names = {for (final c in own) c.name};
    return [
      for (final c in own)
        SlashCommand(name: c.name, label: c.label, description: c.description, kind: SlashCommandKind.app),
      for (final command in caps.commands)
        if (!names.contains(command.name))
          SlashCommand(
            name: command.name,
            label: command.name,
            description: command.description ?? '',
            hint: command.argumentHint?.trim().isEmpty ?? true ? null : command.argumentHint,
          ),
    ];
  }

  bool _signsInInSession(String backendId) =>
      ref.read(agentBackendsProvider).value?.backends.where((b) => b.id == backendId).firstOrNull?.loginInSession ??
      false;

  void _runOwn(String name) => unawaited(switch (name) {
    'login' => _controller.send('/login'),
    'model' => showAgentSessionSheet(context, focus: AgentSheetFocus.model),
    'mode' => showAgentSessionSheet(context, focus: AgentSheetFocus.mode),
    'context' => showAgentSessionSheet(context, focus: AgentSheetFocus.context),
    'status' => showAgentSessionSheet(context),
    'compact' => _controller.compact(),
    'init' => _controller.init(),
    _ => _controller.newChat(),
  });

  PaletteContent? _palette(List<SlashCommand> commands) => _dismissedSlash != null
      ? null
      : PaletteContent.of(
          commands,
          _input.text,
          caret: _input.selection.isCollapsed ? _input.selection.extentOffset : -1,
        );

  void _pick(SlashCommand command) {
    Feel.tick();
    if (command.kind == SlashCommandKind.app) {
      _input.clear();
      _runOwn(command.name);
      return;
    }
    if (command.takesInput) {
      final text = '/${command.name} ';
      _input.value = TextEditingValue(
        text: text,
        selection: TextSelection.collapsed(offset: text.length),
      );
      _focus.requestFocus();
      return;
    }
    _input.clear();
    unawaited(_controller.send('/${command.name}'));
  }

  bool _openLane(String callId) {
    if (ref.read(agentChatProvider).transcript.lanes[callId] == null) return false;
    unawaited(Navigator.of(context).push(AgentLanePage.route(callId)));
    return true;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final view = ref.watch(agentChatProvider);
    ref.listen(agentDraftProvider, (_, text) => _takeDraft(text));
    final connection = ref.watch(activeConnectionProvider).value;
    final label = ref.watch(
      agentBackendsProvider.select(
        (s) => s.value?.backends.where((b) => b.id == view.backendId).firstOrNull?.label ?? view.backendId,
      ),
    );
    final controller = _controller;
    final status = !view.connected
        ? HeaderStatus(StatusTone.warn, l10n.agentBackendOffline)
        : view.opening
        ? HeaderStatus(StatusTone.busy, l10n.agentBackendStarting(label))
        : view.running
        ? HeaderStatus(StatusTone.busy, l10n.agentBackendRunning)
        : HeaderStatus(StatusTone.ok, connection == null ? label : '${connection.label} · $label');
    final headerHeight = ChatHeader.heightOf(context);
    final empty = view.items.isEmpty && view.pending == null;
    final commands = _commandsOf(view);
    final palette = _palette(commands);
    final activity = _activityOf(view);
    final waiting = view.approvals.isNotEmpty || view.questions.isNotEmpty;
    final fraction = view.contextFraction;

    return Scaffold(
      backgroundColor: Colors.transparent,
      resizeToAvoidBottomInset: true,
      body: Stack(
        children: [
          Positioned.fill(
            child: Column(
              children: [
                Expanded(
                  child: empty
                      ? Padding(
                          padding: EdgeInsets.only(top: headerHeight),
                          child: _EmptyState(
                            label: label,
                            opening: view.opening,
                            onHistory: () => _showHistory(context, label),
                          ),
                        )
                      : AgentChatList(
                          items: view.items,
                          turns: view.turns,
                          running: view.running,
                          transcript: view.transcript,
                          approvals: view.approvals,
                          questions: view.questions,
                          pending: view.pending,
                          onRespond: controller.respond,
                          onAllowAlways: controller.allowAlways,
                          onAnswer: controller.answer,
                          onDismissQuestion: controller.dismissQuestion,
                          onOpenSubagent: _openLane,
                          topPadding: 12,
                          bottomPadding: headerHeight + 8,
                        ),
                ),
                SafeArea(
                  top: false,
                  minimum: const EdgeInsets.only(bottom: 8),
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                    child: Center(
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: AppSpace.floatingWidth),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            if (view.error != null)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: ErrorBanner(message: view.error!),
                              ),
                            AgentDocks(view: view),
                            if (activity != null)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: ActivityStrip(activity: activity),
                              )
                            else if (_showsMode(view))
                              Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: Align(
                                  alignment: Alignment.centerLeft,
                                  child: AgentModeCapsule(view: view),
                                ),
                              ),
                            AnimatedSwitcher(
                              duration: AppMotion.of(context, AppMotion.quick),
                              switchInCurve: AppMotion.enter,
                              switchOutCurve: AppMotion.exit,
                              transitionBuilder: (child, animation) => FadeTransition(
                                opacity: animation,
                                child: ScaleTransition(
                                  alignment: Alignment.bottomCenter,
                                  scale: Tween(begin: 0.96, end: 1.0).animate(animation),
                                  child: child,
                                ),
                              ),
                              child: palette == null
                                  ? const SizedBox(key: ValueKey('none'), width: double.infinity)
                                  : Padding(
                                      key: ValueKey(palette is PaletteHint),
                                      padding: const EdgeInsets.only(bottom: 6),
                                      child: TapRegion(
                                        onTapOutside: (_) => setState(() => _dismissedSlash = _input.text),
                                        child: SlashPalette(content: palette, onPick: _pick),
                                      ),
                                    ),
                            ),
                            Composer(
                              controller: _input,
                              focusNode: _focus,
                              connected: view.connected && connection != null,
                              running: view.running,
                              stopping: view.stopping,
                              busy: view.opening || view.pending != null,
                              waiting: waiting,
                              waitHint: waiting ? l10n.commonWaitingAnswer : null,
                              placeholder: l10n.agentBackendPlaceholder(label),
                              maxLines: Composer.linesFor(context),
                              onSend: _send,
                              onSendOptions: view.acceptsWhileRunning ? _sendOptions : null,
                              onStop: () => unawaited(controller.stop()),
                              keyboardInset: MediaQuery.viewInsetsOf(context).bottom,
                              accessory: fraction == null
                                  ? null
                                  : ContextRing(
                                      fraction: fraction,
                                      onTap: () =>
                                          unawaited(showAgentSessionSheet(context, focus: AgentSheetFocus.context)),
                                    ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          Positioned(
            left: 0,
            right: 0,
            top: 0,
            child: ChatHeader(
              title: view.title?.isNotEmpty == true ? view.title! : l10n.commonNewChat,
              status: status,
              onOpenDrawer: widget.onOpenDrawer,
              onNewChat: view.started || view.items.isNotEmpty ? () => unawaited(controller.newChat()) : null,
              onTitleTap: () => _showHistory(context, label),
              trailing: AgentSessionPill(view: view),
            ),
          ),
        ],
      ),
    );
  }

  /// The mode capsule shows only off the default (plan, auto-accept, full
  /// access). Codex's default is `auto`; Claude's `auto` is not.
  static bool _showsMode(AgentChatView view) {
    final mode = view.mode;
    if (view.capabilities.modes.isEmpty || mode == null || mode == 'default') return false;
    return mode != 'auto' || view.backendId == 'claude';
  }

  void _showHistory(BuildContext context, String label) {
    final connection = ref.read(activeConnectionProvider).value;
    final backend = ref.read(agentChatProvider).backendId;
    if (connection == null || backend.isEmpty) return;
    unawaited(
      showAppSheet<void>(
        context,
        isScrollControlled: true,
        builder: (sheet) => _HistorySheet(
          label: label,
          load: connection.client.agentBackendSessions(backend),
          onPick: (summary) {
            Navigator.of(sheet).pop();
            unawaited(ref.read(agentChatProvider.notifier).resume(summary));
          },
        ),
      ),
    );
  }
}

/// What the agent is doing right now, for DSH's activity strip: waiting on
/// you > a running tool > the reply or reasoning streaming > compacting >
/// waiting for the first word.
RunActivity? _activityOf(AgentChatView view) {
  if (!view.running && view.transcript.compacting == null) return null;
  final trace = view.turns.where((t) => t.end == null).lastOrNull;
  final spans = trace?.spans ?? const <TraceSpan>[];
  final todos = view.transcript.todos;
  RunActivity make(
    ActivityKind kind,
    String title, {
    String detail = '',
    bool code = false,
    String? tool,
    DateTime? since,
  }) => RunActivity(
    kind: kind,
    title: title,
    detail: detail,
    detailIsCode: code,
    toolName: tool,
    since: since ?? trace?.start,
    todoDone: todos.where((t) => t.status == 'completed').length,
    todoTotal: todos.length,
    turnStart: trace?.start,
    narration: kind == ActivityKind.writing ? narrationOf(view.items) : null,
    firstStep: spans.where((s) => s.kind == TraceKind.model).length <= 1,
    toolsDone: spans.where((s) => s.kind == TraceKind.tool && !s.open).length,
  );
  if (view.stopping) return make(ActivityKind.stopping, appL10n.commonStopping);
  if (view.transcript.compacting != null) return make(ActivityKind.compaction, appL10n.activityCompacting);
  if (view.questions.isNotEmpty) {
    final question = view.questions.first.questions.firstOrNull?.question ?? '';
    return make(
      ActivityKind.question,
      appL10n.commonWaitingAnswer,
      detail: question.trim().replaceAll(RegExp(r'\s+'), ' '),
    );
  }
  if (view.approvals.isNotEmpty) {
    final request = view.approvals.first;
    final tool = view.items.whereType<ToolChatItem>().where((t) => t.callId == request.callId).lastOrNull;
    final detail = tool == null
        ? request.toolName
        : '${toolVerb(tool, ToolView.of(tool))} ${ToolView.of(tool).summary}';
    return make(ActivityKind.approval, appL10n.commonWaitingApproval, detail: detail.trim(), tool: request.toolName);
  }
  for (final item in view.items.reversed) {
    switch (item) {
      case ToolChatItem(:final status) when status == ToolStatus.running || status == ToolStatus.streaming:
        final tool = ToolView.of(item);
        final since = spans.where((s) => s.callId == item.callId).lastOrNull?.start;
        return make(
          ActivityKind.tool,
          toolVerb(item, tool),
          detail: tool.summary,
          code: tool.summaryIsCode,
          tool: item.name,
          since: since,
        );
      case AssistantChatItem(:final streaming, :final text, :final reasoning) when streaming:
        final writing = text.trimLeft().isNotEmpty;
        return make(
          writing
              ? ActivityKind.writing
              : reasoning.trimLeft().isNotEmpty
              ? ActivityKind.thinking
              : ActivityKind.waiting,
          writing ? appL10n.activityWriting : appL10n.activityThinkingNow,
        );
      case UserChatItem():
        break;
      default:
        continue;
    }
    break;
  }
  return make(ActivityKind.waiting, appL10n.activityThinkingNow);
}

class _EmptyState extends StatelessWidget {
  const _EmptyState({required this.label, required this.opening, required this.onHistory});

  final String label;
  final bool opening;
  final VoidCallback onHistory;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    return Align(
      alignment: const Alignment(0, -0.25),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(AppIcons.bot, size: 36, color: colors.textTertiary),
            const SizedBox(height: 12),
            Text(label, style: theme.textTheme.titleLarge),
            const SizedBox(height: 6),
            Text(
              opening ? l10n.agentBackendStarting(label) : l10n.agentBackendEmptyHint(label),
              textAlign: TextAlign.center,
              style: theme.textTheme.bodyMedium?.copyWith(color: colors.textTertiary),
            ),
            const SizedBox(height: 16),
            TextButton.icon(
              onPressed: onHistory,
              icon: const Icon(AppIcons.history, size: 18),
              label: Text(l10n.agentBackendHistory),
            ),
          ],
        ),
      ),
    );
  }
}

class _HistorySheet extends StatelessWidget {
  const _HistorySheet({required this.label, required this.load, required this.onPick});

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
