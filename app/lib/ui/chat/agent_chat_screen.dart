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
import '../../state/settings_state.dart';
import '../common/app_sheet.dart';
import '../common/brief_notice.dart';
import '../common/fluid_bits.dart';
import '../common/sheet_title_bar.dart';
import '../common/smooth_size.dart';
import '../common/status_dot.dart';
import '../features/feature_format.dart';
import '../pets/pet_perch.dart';
import '../pets/pet_stage.dart';
import '../settings/settings_widgets.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import '../share/share_entry.dart' show AgentShareScope;
import 'agent/agent_docks.dart';
import 'agent/agent_empty_state.dart';
import 'agent/agent_lane_page.dart';
import 'agent/agent_session_sheet.dart';
import 'agent_chat_list.dart';
import 'chat_chrome.dart';
import 'chat_header.dart';
import 'composer.dart';
import 'dock/dock_pill.dart' show DockMetrics;
import 'usage_sheet.dart' show ContextRing;
import 'run_info.dart' show narrationOf, toolVerb;
import 'slash_palette.dart';
import 'tool_view.dart';
import 'widgets/activity_strip.dart';
import 'widgets/notice_row.dart' show ErrorBanner;

/// The chat when the Host's agent engine is an external one (Claude Code,
/// Codex, an ACP agent): DSH's own page ([ChatChrome]: the glass header and
/// composer, the list scrolling under them, the pet, the 对话字号), rows,
/// cards and composer, fed by [agentChatProvider], plus what those agents
/// have that DSH does not (plan review, sign-in steps, subagent lanes,
/// background tasks, goals, permission modes, reasoning effort, rate limits).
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

  /// The list's edges under the page's glass (see [ChatChrome]).
  final _edges = ChatScrollEdges();

  /// The composer and the palette over it: a tap in either keeps the palette.
  final _composerGroup = Object();

  /// The conversation the list shows, for its fade-in. A new chat getting its
  /// session goes on being the same one; another session, a new chat or
  /// another agent is a new one.
  var _conversation = 0;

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

  /// A suggestion goes into the composer, as on DSH's new chat.
  void _suggest(String prompt) {
    _input.value = TextEditingValue(
      text: prompt,
      selection: TextSelection.collapsed(offset: prompt.length),
    );
    _focus.requestFocus();
  }

  @override
  void dispose() {
    unawaited(_toasts?.cancel());
    _input.dispose();
    _focus.dispose();
    _edges.dispose();
    super.dispose();
  }

  void _onInput() {
    if (_dismissedSlash != null && _dismissedSlash != _input.text) _dismissedSlash = null;
    setState(() {});
  }

  void _dismissPalette() => setState(() => _dismissedSlash = _input.text);

  /// The list's own scrolling (not a code block's inside it), for the glass.
  bool _onListScroll(int depth, ScrollMetrics metrics) {
    if (depth == 0) {
      _edges.reportTop(metrics);
      _edges.reportBottom(metrics);
    }
    return false;
  }

  void _onConversation((String, String?)? previous, (String, String?) next) {
    if (previous == null || (previous.$2 == null && previous.$1 == next.$1)) return;
    _conversation++;
    _edges.resetTop();
    _edges.resetBottom();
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
    ref.listen(agentChatProvider.select((v) => (v.backendId, v.session?.key)), _onConversation);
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
    // A phone on its side typing: the header and the bars step aside.
    final typing = ChatChrome.typingOf(context);
    final headerHeight = ChatChrome.headerHeightOf(context, typing: typing);
    final empty = view.items.isEmpty && view.pending == null;
    final commands = _commandsOf(view);
    final palette = _palette(commands);
    final activity = _activityOf(view);
    final waiting = view.approvals.isNotEmpty || view.questions.isNotEmpty;
    final fraction = view.contextFraction;

    // 「分享」 in here shares this conversation, not the DSH chat behind it.
    return AgentShareScope(
      title: view.title?.isNotEmpty == true ? view.title! : label,
      items: view.items,
      turns: view.turns,
      model: view.model,
      child: Scaffold(
        backgroundColor: Colors.transparent,
        resizeToAvoidBottomInset: true,
        // The pet stands over the page on the capsules above the composer
        // (they report themselves with PetPerch). It follows no conversation
        // here: what it reads from one is DSH's.
        body: PetStage(
          aside: typing,
          child: ChatChrome(
            edges: _edges,
            veiled: !empty,
            aside: typing,
            body: empty
                ? Padding(
                    padding: EdgeInsets.only(top: headerHeight, bottom: ChatLayout.overlap),
                    child: AgentEmptyState(
                      backendId: view.backendId,
                      label: label,
                      opening: view.opening,
                      onHistory: () => _showHistory(context, label),
                      onSuggestion: _suggest,
                    ),
                  )
                : ChatTextScale(
                    // Keyed by conversation: opening another one fades it in.
                    child: FluidFadeIn(
                      key: ValueKey(_conversation),
                      child: NotificationListener<ScrollMetricsNotification>(
                        onNotification: (n) => _onListScroll(n.depth, n.metrics),
                        child: NotificationListener<ScrollNotification>(
                          onNotification: (n) => _onListScroll(n.depth, n.metrics),
                          child: AgentChatList(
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
                            // Under the header and the composer, as DSH's list.
                            topPadding: headerHeight,
                            bottomPadding: ChatLayout.overlap,
                          ),
                        ),
                      ),
                    ),
                  ),
            header: ChatHeader(
              scrolledUnder: empty ? null : _edges.scrolledUnder,
              title: view.title?.isNotEmpty == true ? view.title! : l10n.commonNewChat,
              status: status,
              onOpenDrawer: widget.onOpenDrawer,
              onNewChat: view.started || view.items.isNotEmpty
                  ? () {
                      Feel.tick();
                      unawaited(controller.newChat());
                    }
                  : null,
              onTitleTap: () => _showHistory(context, label),
              trailing: AgentSessionPill(view: view),
            ),
            palette: PopScope<Object?>(
              canPop: palette == null,
              onPopInvokedWithResult: (didPop, _) {
                if (!didPop) _dismissPalette();
              },
              child: PaletteSwitcher(
                active: palette != null,
                child: palette == null
                    ? const SizedBox(key: ValueKey('none'), width: double.infinity)
                    : TextFieldTapRegion(
                        key: ValueKey(palette is PaletteHint),
                        groupId: _composerGroup,
                        onTapOutside: (_) => _dismissPalette(),
                        child: SlashPalette(content: palette, onPick: _pick),
                      ),
              ),
            ),
            composer: [
              // Banners are capsules too: the pet stands on the topmost one
              // (an empty slot is 0 high).
              PetPerch(
                kind: PerchKind.banner,
                child: SmoothSize(
                  duration: AppMotion.of(context, AppMotion.standard),
                  curve: AppMotion.std,
                  alignment: Alignment.bottomCenter,
                  child: view.error == null
                      ? const SizedBox(width: double.infinity)
                      : Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: ErrorBanner(message: view.error!),
                        ),
                ),
              ),
              // The bars, as DSH's dock: the goal, tasks, compaction, limits,
              // queued messages, then the run strip. They fold away while a
              // phone on its side types.
              DockAside(
                aside: typing,
                child: BackdropGroup(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      AgentDocks(view: view),
                      _RunStripSlot(activity: activity),
                    ],
                  ),
                ),
              ),
              // Off the default permission mode, the mode rides above the
              // composer like DSH's 「完全权限」 pill (the strip has the place
              // while a turn runs).
              SmoothSize(
                duration: AppMotion.of(context, AppMotion.standard),
                curve: AppMotion.std,
                alignment: Alignment.bottomLeft,
                child: activity == null && _showsMode(view)
                    ? Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: Align(
                          alignment: Alignment.centerLeft,
                          child: PetPerch(
                            kind: PerchKind.banner,
                            child: AgentModeCapsule(view: view),
                          ),
                        ),
                      )
                    : const SizedBox(width: double.infinity),
              ),
              Composer(
                controller: _input,
                focusNode: _focus,
                groupId: _composerGroup,
                hardwareEnterSends: ref.watch(settingsProvider.select((s) => s.hardwareEnterSends)),
                connected: view.connected && connection != null,
                running: view.running,
                stopping: view.stopping,
                busy: view.opening || view.pending != null,
                waiting: waiting,
                waitHint: waiting ? l10n.commonWaitingAnswer : null,
                placeholder: l10n.agentBackendPlaceholder(label),
                // The page's context: Scaffold drops the keyboard inset below.
                maxLines: Composer.linesFor(context),
                onSend: _send,
                onSendOptions: view.acceptsWhileRunning ? _sendOptions : null,
                onStop: () => unawaited(controller.stop()),
                keyboardInset: MediaQuery.viewInsetsOf(context).bottom,
                accessory: fraction == null
                    ? null
                    : ContextRing(
                        fraction: fraction,
                        onTap: () => unawaited(showAgentSessionSheet(context, focus: AgentSheetFocus.context)),
                      ),
              ),
            ],
          ),
        ),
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

/// The run strip in DSH's place and motion (ActivityStripSlot): it rises from
/// behind the composer and sinks back, the slot's height following while the
/// capsule is drawn whole (its lower part is under the composer, painted
/// after it). The pet may stand on it; the whale tail steps aside then.
class _RunStripSlot extends StatefulWidget {
  const _RunStripSlot({required this.activity});

  /// Null: nothing runs.
  final RunActivity? activity;

  @override
  State<_RunStripSlot> createState() => _RunStripSlotState();
}

class _RunStripSlotState extends State<_RunStripSlot> with SingleTickerProviderStateMixin {
  late final AnimationController _rise = AnimationController(vsync: this, duration: AppMotion.standard)
    ..addStatusListener(_onStatus);
  late final CurvedAnimation _height = CurvedAnimation(
    parent: _rise,
    curve: AppMotion.std,
    reverseCurve: AppMotion.std.flipped,
  );

  /// The last activity shown, kept on screen while the strip sinks away.
  RunActivity? _last;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _rise.duration = AppMotion.of(context, AppMotion.standard);
  }

  @override
  void dispose() {
    _height.dispose();
    _rise.dispose();
    super.dispose();
  }

  void _onStatus(AnimationStatus status) {
    if (status != AnimationStatus.dismissed) return;
    // May fire inside build (no animations: sinking ends at once).
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _rise.isDismissed) setState(() => _last = null);
    });
  }

  @override
  Widget build(BuildContext context) {
    final activity = widget.activity;
    if (activity != null) _last = activity;
    final status = _rise.status;
    if (activity != null && status != AnimationStatus.forward && status != AnimationStatus.completed) {
      _rise.forward();
    } else if (activity == null && status != AnimationStatus.reverse && status != AnimationStatus.dismissed) {
      _rise.reverse();
    }
    final strip = _last;
    if (strip == null) return const SizedBox(width: double.infinity);
    final occupied = PetPerchScope.maybeOf(context)?.occupied;
    return AnimatedBuilder(
      animation: _height,
      builder: (context, child) => Align(alignment: Alignment.topCenter, heightFactor: _height.value, child: child),
      child: Padding(
        padding: const EdgeInsets.only(bottom: DockMetrics.gap),
        child: PetPerch(
          kind: PerchKind.strip,
          active: activity != null,
          child: occupied == null
              ? ActivityStrip(activity: strip)
              : ValueListenableBuilder<PerchKind?>(
                  valueListenable: occupied,
                  builder: (context, on, _) => ActivityStrip(activity: strip, whale: on != PerchKind.strip),
                ),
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
