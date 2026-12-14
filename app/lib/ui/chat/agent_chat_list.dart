import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../l10n/l10n.dart';
import '../../state/chat_state.dart' show CommandNotice, PendingPrompt, SendMode;
import '../../state/settings_state.dart';
import '../common/bleed.dart';
import '../theme/theme.dart';
import 'agent/agent_cards.dart';
import 'agent/agent_images.dart';
import 'chat_rows.dart';
import 'widgets/approval_card.dart';
import 'widgets/assistant_message.dart';
import 'widgets/change_card.dart';
import 'widgets/command_row.dart';
import 'widgets/notice_row.dart';
import 'widgets/question_card.dart';
import 'widgets/stream_motion.dart';
import 'widgets/tool_row.dart';
import 'widgets/turn_footnote.dart';
import 'widgets/turn_process.dart';
import 'widgets/user_bubble.dart';

/// An external agent's conversation drawn like a DSH one: the same rows
/// ([deriveRows]: tool groups, folded turns, footnotes, change cards) and the
/// same rhythm (turn 24, in-turn 8, adjacent process rows 0, cards 12).
class AgentChatList extends ConsumerStatefulWidget {
  const AgentChatList({
    super.key,
    required this.items,
    required this.turns,
    required this.running,
    this.transcript,
    this.approvals = const [],
    this.questions = const [],
    this.pending,
    this.onRespond,
    this.onAllowAlways,
    this.onAnswer,
    this.onDismissQuestion,
    this.onOpenSubagent,
    this.readOnly = false,
    this.scrollable = true,
    this.topPadding = 0,
    this.bottomPadding = 0,
  });

  final List<ChatItem> items;
  final List<TurnTrace> turns;
  final bool running;

  /// Compactions, command output and images come from here.
  final AgentTranscript? transcript;
  final List<ApprovalRequest> approvals;
  final List<UserQuestionRequest> questions;
  final PendingPrompt? pending;
  final ApprovalResponder? onRespond;
  final ApprovalAllowAll? onAllowAlways;
  final QuestionResponder? onAnswer;
  final Future<void> Function(UserQuestionRequest request)? onDismissQuestion;
  final SubagentOpener? onOpenSubagent;

  /// A subagent's lane: nothing to answer from here.
  final bool readOnly;

  /// False: a plain column for a page that scrolls itself.
  final bool scrollable;
  final double topPadding;
  final double bottomPadding;

  @override
  ConsumerState<AgentChatList> createState() => _AgentChatListState();
}

class _AgentChatListState extends ConsumerState<AgentChatList> {
  final _seen = <String>{};
  final _settling = <String>{};
  bool _seeded = false;
  List<ChatRow> _rows = const [];

  Future<void> _noRespond(ApprovalRequest _, ApprovalDecision _) async {}

  List<CommandNotice> _commands() {
    final transcript = widget.transcript;
    if (transcript == null) return const [];
    return [
      for (final c in transcript.compactions)
        CommandNotice(
          id: 'compact-${c.seq}',
          name: 'compact',
          seq: c.seq,
          done: c.done,
          success: c.ok,
          text:
              c.error ??
              c.summary ??
              (c.preTokens != null && c.postTokens != null
                  ? context.l10n.agentCompactedTokens(c.preTokens!, c.postTokens!)
                  : null),
        ),
      for (final o in transcript.outputs)
        CommandNotice(
          id: 'out-${o.seq}',
          name: o.label.replaceFirst(RegExp(r'^/'), '').isEmpty ? '!' : o.label.replaceFirst(RegExp(r'^/'), ''),
          seq: o.seq,
          done: true,
          text: o.text,
        ),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final fold = ref.watch(settingsProvider.select((s) => s.foldCompletedTurns));
    final previous = {for (final row in _rows) row.key};
    _rows = deriveRows(
      items: widget.items,
      approvals: widget.approvals,
      questions: widget.readOnly ? const [] : widget.questions,
      pending: [?widget.pending],
      running: widget.running,
      commands: _commands(),
      turns: widget.turns,
      foldTurns: fold,
    );
    // A turn that ends in front of the reader settles into its fold once.
    for (final row in _rows) {
      if (row is TurnProcessRow && _seeded && !previous.contains(row.key)) _settling.add(row.key);
    }
    final fresh = <String, int>{};
    var order = 0;
    for (final row in _rows) {
      if (_seen.add(row.key) && _seeded) fresh[row.key] = order++;
    }
    _seeded = true;

    if (!widget.scrollable) {
      return Padding(
        padding: EdgeInsets.only(top: widget.topPadding, bottom: widget.bottomPadding),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (final (index, row) in _rows.indexed)
              _frame(row, gapBefore(row, index == 0 ? null : _rows[index - 1]), fresh[row.key]),
          ],
        ),
      );
    }
    final rows = _rows.reversed.toList(growable: false);
    return ListView.builder(
      reverse: true,
      padding: EdgeInsets.only(top: widget.topPadding, bottom: widget.bottomPadding),
      itemCount: rows.length,
      itemBuilder: (context, index) {
        final row = rows[index];
        final before = index + 1 < rows.length ? rows[index + 1] : null;
        return _frame(row, gapBefore(row, before), fresh[row.key]);
      },
    );
  }

  Widget _frame(ChatRow row, double gap, int? fresh) {
    return KeyedSubtree(
      key: ValueKey<String>(row.key),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: AppSpace.readingWidth),
          child: Container(
            width: double.infinity,
            padding: EdgeInsets.fromLTRB(16, gap, 16, 0),
            child: StreamFadeIn(
              enabled: fresh != null,
              index: fresh ?? 0,
              rise: row is UserRow || row is PendingRow,
              child: _row(row),
            ),
          ),
        ),
      ),
    );
  }

  Widget _withImages(Widget child, String key, {bool end = false}) {
    final images = widget.transcript?.imagesOf(key) ?? const [];
    if (images.isEmpty) return child;
    return Column(
      crossAxisAlignment: end ? CrossAxisAlignment.end : CrossAxisAlignment.start,
      children: [
        child,
        const SizedBox(height: 8),
        AgentImageStrip(images: images, alignEnd: end),
      ],
    );
  }

  Widget _row(ChatRow row) {
    final respond = widget.readOnly ? _noRespond : (widget.onRespond ?? _noRespond);
    return switch (row) {
      UserRow(:final item) => _withImages(UserBubble(text: item.text), 'u${item.seq}', end: true),
      PendingRow(:final prompt) => UserBubble(
        text: prompt.text,
        pendingLabel: switch (prompt.mode) {
          SendMode.steer => context.l10n.agentSendSteer,
          SendMode.queue => context.l10n.agentQueued,
          _ => context.l10n.chatSending,
        },
      ),
      AssistantRow(:final item, :final showActions, :final footnote) => _withImages(
        AssistantMessage(
          item: item,
          showActions: showActions,
          footnote: footnote == null ? null : TurnFootnote(trace: footnote),
        ),
        item.rowKey ?? item.id,
      ),
      TurnFootnoteRow(:final trace) => Bleed(
        horizontal: 8,
        child: Align(
          alignment: Alignment.centerLeft,
          child: TurnFootnote(trace: trace),
        ),
      ),
      ToolCallRow(:final item, :final card) => _withImages(
        ToolRow(
          item: item,
          card: card,
          onRespond: respond,
          onAllowAll: widget.readOnly || !(item.pendingApproval?.offersAllowAlways ?? false)
              ? null
              : widget.onAllowAlways,
          onOpenSubagent: widget.onOpenSubagent,
        ),
        item.key,
      ),
      ToolGroupRow(:final tools, :final live) => ToolGroup(
        tools: tools,
        live: live,
        onRespond: respond,
        onAllowAll: widget.readOnly ? null : widget.onAllowAlways,
        onOpenSubagent: widget.onOpenSubagent,
      ),
      final TurnProcessRow row => TurnProcess(
        row: row,
        settle: _settling.remove(row.key),
        buildRow: _row,
        gapBefore: gapBefore,
      ),
      NoticeRowData(:final item) => NoticeRow(item: item),
      ChangeCardRow(:final files) => ChangeCard(files: files),
      ArtifactCardRow() => const SizedBox.shrink(),
      CommandNoticeRow(:final notice) => CommandRow(notice: notice),
      ApprovalRow(:final request) => ApprovalCard(
        request: request,
        onRespond: respond,
        onAllowAll: widget.readOnly || !request.offersAllowAlways ? null : widget.onAllowAlways,
      ),
      QuestionRow(:final request) => agentQuestionCard(
        request: request,
        onAnswer: widget.onAnswer ?? (_, _) async {},
        onDismiss: widget.onDismissQuestion ?? (_) async {},
      ),
    };
  }

  /// Same spacing as the DSH list (`ChatList._gapBefore` with the default shapes).
  static double gapBefore(ChatRow row, ChatRow? previous) {
    if (previous == null) return 0;
    bool isUser(ChatRow? r) => r is UserRow || r is PendingRow;
    bool isProcess(ChatRow? r) => switch (r) {
      ToolCallRow() || ToolGroupRow() || CommandNoticeRow() => true,
      AssistantRow(:final item) => item.text.trimLeft().isEmpty && (item.reasoning.trim().isNotEmpty || item.streaming),
      NoticeRowData(:final item) => item.kind != 'error',
      _ => false,
    };
    if (isUser(row)) return isUser(previous) ? 8 : 24;
    if (isProcess(row) && isProcess(previous)) return 0;
    if (row is ApprovalRow || row is QuestionRow || row is ChangeCardRow || row is ArtifactCardRow) return AppSpace.md;
    if (row is TurnFootnoteRow) return AppSpace.xs;
    return 8;
  }
}
