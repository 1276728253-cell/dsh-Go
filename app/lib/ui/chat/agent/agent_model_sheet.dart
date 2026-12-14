// An external agent's model and thinking depth: the header's model capsule
// and the sheet it opens, DSH's model sheet with the agent's own models.
//
// ```
//                    ───
//   选择模型                               (×)
//     Claude Agent
//   ╭─────────────────╮  ╭─────────────────╮
//   │ Opus 4.5     (✓)│  │ Sonnet 4.5   ( )│
//   │ 最强，适合复杂任务 │  │ 日常编码        │
//   ╰─────────────────╯  ╰─────────────────╯
//     思考深度
//   (( 默认 )  低    中    高    最高   )
//               Agent 设置 ›
// ```
//
// A model applies at once and the sheet stays; a depth applies and the sheet
// closes once the thumb has landed, as DSH's does.

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../feel/feel.dart';
import '../../../l10n/l10n.dart';
import '../../../state/agent_backend_state.dart';
import '../../common/app_sheet.dart';
import '../../common/segmented_pill.dart';
import '../../common/sheet_title_bar.dart';
import '../../common/smooth_size.dart';
import '../../remote/agent_settings_page.dart';
import '../../theme/app_icons.dart';
import '../../theme/theme.dart';
import '../model_sheet.dart' show ModelCardGrid, effortLabel;

/// A model id the backend gave no label for, without its vendor path and
/// release date: `anthropic/claude-sonnet-4-5-20250929` → `claude-sonnet-4-5`.
String? agentShortModel(String? id) => id?.split('/').last.replaceFirst(RegExp(r'-\d{8}$'), '');

/// The header's right capsule: 「Opus 4.5 · 高 ⌄」, the glass, type and
/// insets of DSH's ModelChip. A tap opens [showAgentModelSheet].
class AgentModelChip extends ConsumerWidget {
  const AgentModelChip({super.key, required this.view});

  final AgentChatView view;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final caps = view.capabilities;
    final model = view.model;
    if (model == null && caps.models.isEmpty && caps.efforts.isEmpty) return const SizedBox.shrink();
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final label =
        caps.models.where((o) => o.id == model).firstOrNull?.label ?? agentShortModel(model) ?? l10n.viewModelSelect;
    final effort = switch (view.effort) {
      final id? => effortLabel(id, caps.efforts.where((o) => o.id == id).firstOrNull?.label),
      null => null,
    };
    final em = MediaQuery.textScalerOf(context).scale(13);
    void open() => unawaited(showAgentModelSheet(context));
    return GlassSurface(
      tier: GlassTier.chrome,
      style: DshThemeStyle.of(context).headerGlass(theme.colorScheme),
      stadium: true,
      grouped: true,
      onTap: open,
      child: Semantics(
        label: [
          l10n.viewModelLabel(label),
          if (effort != null) l10n.viewModelEffortLabel(effort),
        ].join(l10n.viewListSeparator),
        button: true,
        onTap: open,
        excludeSemantics: true,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 44),
          child: Padding(
            // ModelChip's 12 + the 5 before its words; the chevron's glyph
            // carries its own air on the right.
            padding: const EdgeInsets.fromLTRB(17, 0, 8, 0),
            child: SmoothSize(
              duration: AppMotion.of(context, AppMotion.standard),
              curve: AppMotion.std,
              alignment: Alignment.centerRight,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Flexible(
                    child: AnimatedSwitcher(
                      duration: AppMotion.of(context, AppMotion.quick),
                      layoutBuilder: (current, previous) =>
                          Stack(alignment: Alignment.centerLeft, children: [...previous, ?current]),
                      child: ConstrainedBox(
                        key: ValueKey('$label\u0000$effort'),
                        constraints: BoxConstraints(maxWidth: em * 10),
                        child: Text.rich(
                          TextSpan(
                            children: [
                              TextSpan(text: label),
                              if (effort != null)
                                TextSpan(
                                  text: ' · $effort',
                                  style: TextStyle(
                                    color: theme.colorScheme.onSurfaceVariant,
                                    fontWeight: FontWeight.w400,
                                  ),
                                ),
                            ],
                          ),
                          maxLines: 1,
                          softWrap: false,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.labelMedium?.copyWith(fontSize: 13),
                        ),
                      ),
                    ),
                  ),
                  Icon(AppIcons.expand, size: 16, color: theme.colorScheme.onSurfaceVariant),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

Future<void> showAgentModelSheet(BuildContext context) =>
    showAppSheet<void>(context, isScrollControlled: true, builder: (_) => const _ModelSheet());

class _ModelSheet extends ConsumerStatefulWidget {
  const _ModelSheet();

  @override
  ConsumerState<_ModelSheet> createState() => _ModelSheetState();
}

class _ModelSheetState extends ConsumerState<_ModelSheet> {
  late final AgentChatController _controller = ref.read(agentChatProvider.notifier);

  /// Picked here and not yet switched (the check moves at once).
  String? _model;

  /// Picked here and not yet applied; `(null,)` is the agent's default.
  (String?,)? _effort;

  /// Closes the sheet once the depth's thumb has landed.
  Timer? _close;

  @override
  void dispose() {
    _close?.cancel();
    super.dispose();
  }

  Future<void> _pickModel(String id) async {
    Feel.tick();
    setState(() => _model = id);
    await _controller.setModel(id);
    if (mounted) setState(() => _model = null);
  }

  Future<void> _pickEffort(String? effort) async {
    setState(() => _effort = (effort,));
    _close?.cancel();
    final settle = AppMotion.reduced(context) ? Duration.zero : AppMotion.standard + const Duration(milliseconds: 120);
    _close = Timer(settle, () {
      if (mounted) Navigator.of(context).maybePop();
    });
    await _controller.setEffort(effort);
    if (mounted) setState(() => _effort = null);
  }

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final view = ref.watch(agentChatProvider);
    final caps = view.capabilities;
    final agent =
        ref.watch(
          agentBackendsProvider.select(
            (s) => s.value?.backends.where((b) => b.id == view.backendId).firstOrNull?.label,
          ),
        ) ??
        view.backendId;
    // An agent that picks its model itself still shows which one it runs.
    final models = caps.models.isNotEmpty
        ? caps.models
        : [if (view.model case final id?) AgentOption(id: id, label: agentShortModel(id) ?? id)];
    final model = _model ?? view.model;
    final efforts = caps.efforts;
    final effort = _effort == null ? view.effort : _effort!.$1;
    const inset = SheetTitleBar.inset;

    return SafeArea(
      top: false,
      child: SingleChildScrollView(
        padding: const EdgeInsets.only(bottom: 20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            SheetTitleBar(l10n.viewModelSelect),
            if (models.isNotEmpty) ...[
              SheetSectionLabel(agent),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: inset),
                child: ModelCardGrid<String>(
                  entries: [
                    for (final option in models)
                      (
                        value: option.id,
                        key: ValueKey(option.id),
                        name: option.label,
                        description: switch (option.description?.trim()) {
                          final text? when text.isNotEmpty => text,
                          _ => null,
                        },
                      ),
                  ],
                  selected: model == null ? null : ValueKey(model),
                  onPick: caps.models.isEmpty
                      ? null
                      : (id) {
                          if (id != model) unawaited(_pickModel(id));
                        },
                ),
              ),
            ],
            if (efforts.isNotEmpty) ...[
              if (models.isNotEmpty) const SizedBox(height: 16),
              SheetSectionLabel(l10n.viewModelEffort),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: inset),
                child: SegmentedPill<String?>(
                  height: 40,
                  segments: [
                    PillSegment(null, l10n.commonDefault),
                    for (final e in efforts) PillSegment(e.id, effortLabel(e.id, e.label)),
                  ],
                  selected: efforts.any((e) => e.id == effort) ? effort : null,
                  onChanged: (next) => unawaited(_pickEffort(next)),
                ),
              ),
            ],
            const SizedBox(height: 12),
            // As 「管理模型 ›」 under DSH's: the agent's settings, over the sheet.
            Center(
              child: TextButton(
                onPressed: () => unawaited(Navigator.of(context).push(AgentSettingsPage.route(view.backendId))),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(l10n.agentSettingsTitle),
                    const SizedBox(width: 2),
                    const Icon(AppIcons.disclosure, size: 14),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
