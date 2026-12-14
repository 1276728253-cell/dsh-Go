import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../l10n/l10n.dart';
import '../../state/agent_backend_state.dart';
import '../../state/connection_state.dart';
import '../common/app_sheet.dart';
import '../common/sheet_title_bar.dart';
import '../common/status_dot.dart';
import '../features/feature_format.dart';
import '../settings/settings_widgets.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import 'chat_header.dart';
import 'composer.dart';
import 'widgets/assistant_message.dart';
import 'widgets/notice_row.dart';
import 'widgets/tool_row.dart';
import 'widgets/user_bubble.dart';

/// The chat when the Host's agent engine is an external one (Claude Code,
/// Codex, an ACP agent): the same rows and composer as a DSH conversation,
/// fed by [agentChatProvider].
class AgentChatScreen extends ConsumerStatefulWidget {
  const AgentChatScreen({super.key, this.onOpenDrawer});

  final VoidCallback? onOpenDrawer;

  @override
  ConsumerState<AgentChatScreen> createState() => _AgentChatScreenState();
}

class _AgentChatScreenState extends ConsumerState<AgentChatScreen> {
  final _input = TextEditingController();
  final _focus = FocusNode();

  @override
  void dispose() {
    _input.dispose();
    _focus.dispose();
    super.dispose();
  }

  void _send() {
    final text = _input.text;
    if (text.trim().isEmpty) return;
    _input.clear();
    unawaited(ref.read(agentChatProvider.notifier).send(text));
  }

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final view = ref.watch(agentChatProvider);
    final connection = ref.watch(activeConnectionProvider).value;
    final label = ref.watch(
      agentBackendsProvider.select(
        (s) => s.value?.backends.where((b) => b.id == view.backendId).firstOrNull?.label ?? view.backendId,
      ),
    );
    final controller = ref.read(agentChatProvider.notifier);
    final status = !view.connected
        ? HeaderStatus(StatusTone.warn, l10n.agentBackendOffline)
        : view.opening
        ? HeaderStatus(StatusTone.busy, l10n.agentBackendStarting(label))
        : view.running
        ? HeaderStatus(StatusTone.busy, l10n.agentBackendRunning)
        : HeaderStatus(StatusTone.ok, connection == null ? label : '${connection.label} · $label');
    final headerHeight = ChatHeader.heightOf(context);
    final rows = [
      for (final item in view.items) item,
      if (view.pending != null) view.pending!,
    ].reversed.toList(growable: false);

    return Scaffold(
      backgroundColor: Colors.transparent,
      resizeToAvoidBottomInset: true,
      body: Stack(
        children: [
          Positioned.fill(
            child: Column(
              children: [
                Expanded(
                  child: rows.isEmpty
                      ? Padding(
                          padding: EdgeInsets.only(top: headerHeight),
                          child: _EmptyState(
                            label: label,
                            opening: view.opening,
                            onHistory: () => _showHistory(context, label),
                          ),
                        )
                      : ListView.builder(
                          reverse: true,
                          padding: EdgeInsets.fromLTRB(16, 12, 16, headerHeight + 8),
                          itemCount: rows.length,
                          itemBuilder: (context, index) =>
                              Padding(padding: const EdgeInsets.symmetric(vertical: 4), child: _row(rows[index], l10n)),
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
                            for (final ask in view.permissions)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: _PermissionCard(ask: ask, onPick: controller.respond),
                              ),
                            for (final ask in view.questions)
                              Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: _QuestionCard(ask: ask, onAnswer: controller.answer),
                              ),
                            Composer(
                              controller: _input,
                              focusNode: _focus,
                              connected: view.connected && connection != null,
                              running: view.running,
                              busy: view.opening || view.pending != null,
                              waiting: view.permissions.isNotEmpty || view.questions.isNotEmpty,
                              placeholder: l10n.agentBackendPlaceholder(label),
                              maxLines: Composer.linesFor(context),
                              onSend: _send,
                              onStop: () => unawaited(controller.stop()),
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
              trailing: view.capabilities.canSwitchModel
                  ? _ModelPill(
                      model: view.model,
                      options: view.capabilities.models,
                      onPick: (model) => unawaited(controller.setModel(model)),
                    )
                  : null,
            ),
          ),
        ],
      ),
    );
  }

  Widget _row(Object row, L10n l10n) => switch (row) {
    String pending => Align(
      alignment: Alignment.centerRight,
      child: UserBubble(text: pending, pendingLabel: l10n.chatSending),
    ),
    UserChatItem item => Align(
      alignment: Alignment.centerRight,
      child: UserBubble(text: item.text),
    ),
    AssistantChatItem item => AssistantMessage(item: item),
    ToolChatItem item => ToolRow(item: item, onRespond: (_, _) async {}),
    NoticeChatItem item => NoticeRow(item: item),
    _ => const SizedBox.shrink(),
  };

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

/// The backend's own choices for one permission, as buttons.
class _PermissionCard extends StatelessWidget {
  const _PermissionCard({required this.ask, required this.onPick});

  final AgentPermissionAsk ask;
  final Future<void> Function(AgentPermissionAsk ask, String kind, {String? optionId}) onPick;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final options = ask.options.isNotEmpty
        ? ask.options
        : [(id: 'allow-once', kind: 'allow-once', label: null), (id: 'reject', kind: 'reject', label: null)];
    return GlassSurface(
      tier: GlassTier.card,
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(ask.title ?? l10n.agentBackendPermissionTitle(ask.toolName), style: theme.textTheme.titleSmall),
          if (ask.command != null) ...[
            const SizedBox(height: 6),
            Text(ask.command!, maxLines: 4, overflow: TextOverflow.ellipsis, style: AppType.monoSmall()),
          ],
          if (ask.description != null) ...[
            const SizedBox(height: 6),
            Text(ask.description!, style: theme.textTheme.bodySmall),
          ],
          const SizedBox(height: 10),
          Wrap(
            alignment: WrapAlignment.end,
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final option in options)
                option.kind == 'reject'
                    ? OutlinedButton(
                        onPressed: () => unawaited(onPick(ask, 'reject', optionId: option.id)),
                        child: Text(option.label ?? l10n.agentBackendReject),
                      )
                    : FilledButton(
                        onPressed: () => unawaited(onPick(ask, option.kind, optionId: option.id)),
                        child: Text(
                          option.label ??
                              (option.kind == 'allow-always' ? l10n.agentBackendAllowAlways : l10n.agentBackendAllow),
                        ),
                      ),
            ],
          ),
        ],
      ),
    );
  }
}

/// A structured question: tap an option (or several, then confirm).
class _QuestionCard extends StatefulWidget {
  const _QuestionCard({required this.ask, required this.onAnswer});

  final AgentQuestionAsk ask;
  final Future<void> Function(AgentQuestionAsk ask, List<List<String>>? answers) onAnswer;

  @override
  State<_QuestionCard> createState() => _QuestionCardState();
}

class _QuestionCardState extends State<_QuestionCard> {
  late final List<Set<String>> _picked = [for (final _ in widget.ask.questions) <String>{}];

  bool get _complete => _picked.every((p) => p.isNotEmpty);

  void _toggle(int index, String option, bool multi) {
    setState(() {
      final picked = _picked[index];
      if (!multi) picked.clear();
      if (!picked.remove(option)) picked.add(option);
    });
    if (!multi && widget.ask.questions.length == 1) _submit();
  }

  void _submit() => unawaited(widget.onAnswer(widget.ask, [for (final p in _picked) p.toList()]));

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final questions = widget.ask.questions;
    final needsConfirm = questions.length > 1 || questions.any((q) => q.multiSelect);
    return GlassSurface(
      tier: GlassTier.card,
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final (index, question) in questions.indexed) ...[
            if (index > 0) const SizedBox(height: 12),
            Text(question.text, style: theme.textTheme.titleSmall),
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final option in question.options)
                  ChoiceChip(
                    label: Text(option),
                    selected: _picked[index].contains(option),
                    onSelected: (_) => _toggle(index, option, question.multiSelect),
                  ),
              ],
            ),
          ],
          const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(onPressed: () => unawaited(widget.onAnswer(widget.ask, null)), child: Text(l10n.commonCancel)),
              if (needsConfirm) ...[
                const SizedBox(width: 8),
                FilledButton(onPressed: _complete ? _submit : null, child: Text(l10n.agentBackendAnswer)),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

class _ModelPill extends StatelessWidget {
  const _ModelPill({required this.model, required this.options, required this.onPick});

  final String? model;
  final List<AgentOption> options;
  final ValueChanged<String> onPick;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final current = options.where((o) => o.id == model).firstOrNull?.label ?? model ?? '';
    return GlassSurface(
      tier: GlassTier.pill,
      stadium: true,
      grouped: true,
      padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
      onTap: () => unawaited(
        showAppSheet<void>(
          context,
          isScrollControlled: true,
          builder: (sheet) => SafeArea(
            top: false,
            child: ConstrainedBox(
              constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(sheet).height * 0.7),
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    SheetTitleBar(sheet.l10n.agentBackendModel),
                    SheetGroup(
                      margin: const EdgeInsets.fromLTRB(SheetTitleBar.inset, 0, SheetTitleBar.inset, 12),
                      children: [
                        for (final option in options)
                          SettingsTile(
                            title: option.label,
                            subtitle: option.description,
                            trailing: option.id == model
                                ? Icon(AppIcons.selected, size: 20, color: Theme.of(sheet).colorScheme.primary)
                                : const SizedBox(width: 20),
                            onTap: () {
                              Navigator.of(sheet).pop();
                              if (option.id != model) onPick(option.id);
                            },
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 140),
            child: Text(current, maxLines: 1, overflow: TextOverflow.ellipsis, style: theme.textTheme.labelLarge),
          ),
          Icon(AppIcons.dropdown, size: 16, color: DshColors.of(context).textTertiary),
        ],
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
