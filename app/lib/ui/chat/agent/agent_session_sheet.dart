// An external agent's session controls: the header's model capsule, the
// permission-mode capsule above the composer, and the sheet both open
// (model, thinking effort, permissions, context, usage limits, cost, account).

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../feel/feel.dart';
import '../../../l10n/l10n.dart';
import '../../../state/agent_backend_state.dart';
import '../../common/app_dialog.dart';
import '../../common/app_sheet.dart';
import '../../common/segmented_pill.dart';
import '../../common/sheet_title_bar.dart';
import '../../common/smooth_size.dart';
import '../../features/feature_format.dart' show formatWhen;
import '../../remote/agent_settings_page.dart';
import '../../settings/settings_widgets.dart' show InfoRow, SettingsTile;
import '../../theme/app_icons.dart';
import '../../theme/theme.dart';
import '../model_sheet.dart' show effortLabel;
import '../usage_sheet.dart' show UsageBar, UsageFigure, contextTone, formatPercent, formatTokens;
import 'agent_handoff_sheet.dart';

/// The section [showAgentSessionSheet] opens at.
enum AgentSheetFocus { model, mode, context }

/// A rate-limit window's name: 「5 小时」「7 天 · Opus」; unknown ones as sent.
String agentRateWindowLabel(L10n l10n, String name) => switch (name) {
  'five_hour' => l10n.agentControlWindowFiveHour,
  'seven_day' => l10n.agentControlWindowWeekly,
  'seven_day_opus' => l10n.agentControlWindowWeeklyOpus,
  'seven_day_sonnet' => l10n.agentControlWindowWeeklySonnet,
  _ => name,
};

/// A model id the backend gave no label for, without its vendor path and
/// release date: `anthropic/claude-sonnet-4-5-20250929` → `claude-sonnet-4-5`.
String? agentShortModel(String? id) => id?.split('/').last.replaceFirst(RegExp(r'-\d{8}$'), '');

enum _ModeTone { plain, plan, risky }

_ModeTone _toneOf(String mode) => switch (mode) {
  'plan' => _ModeTone.plan,
  'bypassPermissions' || 'full-access' || 'danger-full-access' => _ModeTone.risky,
  _ => _ModeTone.plain,
};

/// What a mode does, for Claude Code's and Codex's own modes when the backend
/// sent no description.
String? agentModeHint(L10n l10n, String backend, String mode) => switch ((backend, mode)) {
  ('claude', 'default') => l10n.agentControlModeDefault,
  ('claude', 'acceptEdits') => l10n.agentControlModeAcceptEdits,
  ('claude', 'plan') => l10n.agentControlModePlan,
  ('claude', 'auto') => l10n.agentControlModeAuto,
  ('claude', 'dontAsk') => l10n.agentControlModeDontAsk,
  ('claude', 'bypassPermissions') => l10n.agentControlModeBypass,
  ('codex', 'read-only') => l10n.agentControlModeReadOnly,
  ('codex', 'auto') => l10n.agentControlModeWorkspace,
  ('codex', 'full-access' || 'danger-full-access') => l10n.agentControlModeFullAccess,
  ('codex', 'plan') => l10n.agentControlModeCodexPlan,
  ('codex', 'custom') => l10n.agentControlModeCustom,
  _ => null,
};

/// `$0.42`; under a cent `<$0.01`.
String agentMoney(({double amount, String currency}) cost) {
  final symbol = switch (cost.currency) {
    'USD' => r'$',
    'CNY' => '¥',
    'EUR' => '€',
    final code => '$code ',
  };
  if (cost.amount > 0 && cost.amount < 0.01) return '<${symbol}0.01';
  return '$symbol${cost.amount.toStringAsFixed(2)}';
}

/// The header's right capsule: 「Opus 4.5 · 高 ⌄」, the glass, type and
/// insets of DSH's [ModelChip]. A tap opens the session sheet.
class AgentSessionPill extends ConsumerWidget {
  const AgentSessionPill({super.key, required this.view});

  final AgentChatView view;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final caps = view.capabilities;
    final model = view.model;
    if (model == null && caps.models.isEmpty) return const SizedBox.shrink();
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final label =
        caps.models.where((o) => o.id == model).firstOrNull?.label ?? agentShortModel(model) ?? l10n.viewModelSelect;
    final effort = switch (view.effort) {
      final id? => effortLabel(id, caps.efforts.where((o) => o.id == id).firstOrNull?.label),
      null => null,
    };
    final em = MediaQuery.textScalerOf(context).scale(13);
    void open() => unawaited(showAgentSessionSheet(context));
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

/// The permission mode above the composer: 「⛨ 默认 ›」, as high as DSH's
/// permission pill. Plan mode reads in the accent; the modes that skip
/// approvals wear the warning tone of DSH's 「⚠ 完全权限 ›」. A tap opens the
/// sheet at its modes.
class AgentModeCapsule extends ConsumerWidget {
  const AgentModeCapsule({super.key, required this.view});

  final AgentChatView view;

  static const height = 34.0;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final option = view.capabilities.modes.where((o) => o.id == view.mode).firstOrNull;
    if (option == null) return const SizedBox.shrink();
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dsh = DshColors.of(context);
    final tone = _toneOf(option.id);
    final (icon, glyph, text, chevron) = switch (tone) {
      _ModeTone.risky => (
        AppIcons.permissionRisky,
        dsh.onWarningContainer,
        dsh.onWarningContainer,
        dsh.onWarningContainer,
      ),
      _ModeTone.plan => (AppIcons.planMode, scheme.primary, scheme.primary, dsh.textTertiary),
      _ModeTone.plain => (AppIcons.permissions, scheme.onSurfaceVariant, scheme.onSurface, dsh.textTertiary),
    };
    void open() => unawaited(showAgentSessionSheet(context, focus: AgentSheetFocus.mode));
    final content = SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 16, color: glyph),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                option.label,
                maxLines: 1,
                softWrap: false,
                overflow: TextOverflow.ellipsis,
                style: theme.textTheme.labelMedium?.copyWith(color: text),
              ),
            ),
            const SizedBox(width: 4),
            SizedBox.square(dimension: 16, child: Icon(AppIcons.disclosure, size: 14, color: chevron)),
          ],
        ),
      ),
    );
    final capsule = tone == _ModeTone.risky
        ? Material(
            color: Color.alphaBlend(dsh.warningContainer.withValues(alpha: 0.94), scheme.surface),
            shape: StadiumBorder(side: BorderSide(color: dsh.warning.withValues(alpha: 0.35), width: 0.5)),
            clipBehavior: Clip.antiAlias,
            child: InkWell(onTap: open, child: content),
          )
        : GlassSurface(tier: GlassTier.chrome, stadium: true, onTap: open, child: content);
    return Semantics(
      button: true,
      label: l10n.agentControlModeSemantics(option.label),
      onTap: open,
      excludeSemantics: true,
      child: SmoothSize(
        duration: AppMotion.of(context, AppMotion.standard),
        curve: AppMotion.std,
        alignment: Alignment.centerLeft,
        child: AnimatedSwitcher(
          duration: AppMotion.of(context, AppMotion.quick),
          layoutBuilder: (current, previous) =>
              Stack(alignment: Alignment.centerLeft, children: [...previous, ?current]),
          child: KeyedSubtree(key: ValueKey(option.id), child: capsule),
        ),
      ),
    );
  }
}

/// The session sheet; [focus] scrolls that section into view.
Future<void> showAgentSessionSheet(BuildContext context, {AgentSheetFocus? focus}) async {
  // The sheet closes with true to hand the session over to another agent.
  final handoff = await showAppSheet<bool>(
    context,
    isScrollControlled: true,
    builder: (_) => _SessionSheet(focus: focus),
  );
  if (handoff == true && context.mounted) await showAgentHandoffSheet(context);
}

/// ```
///                    ───
///   Claude Code
///     模型
///   ╭──────────────────────────────────╮
///   │ Opus 4.5                       ✓ │
///   │ Sonnet 4.5                       │
///   ╰──────────────────────────────────╯
///     思考深度
///   (( 默认 )  低    中    高    最高   )
///     权限模式
///   ╭──────────────────────────────────╮
///   │ 默认                           ✓ │
///   │ 改文件、跑命令前都先问你             │
///   ╰──────────────────────────────────╯
///     上下文 · 用量限制 · 本会话花费 · 账号 · 更多
///     版本 2.0.30 · ~/code/app
/// ```
///
/// Only what the session supports shows. Picks apply at once and the sheet
/// stays; compacting and 生成 AGENTS.md close it.
class _SessionSheet extends ConsumerStatefulWidget {
  const _SessionSheet({this.focus});

  final AgentSheetFocus? focus;

  @override
  ConsumerState<_SessionSheet> createState() => _SessionSheetState();
}

class _SessionSheetState extends ConsumerState<_SessionSheet> {
  static const _margin = EdgeInsets.symmetric(horizontal: SheetTitleBar.inset);

  final _anchors = {for (final focus in AgentSheetFocus.values) focus: GlobalKey()};
  late final AgentChatController _controller = ref.read(agentChatProvider.notifier);
  Future<AgentContextUsage?>? _usage;
  Future<Map<String, Object?>?>? _account;

  @override
  void initState() {
    super.initState();
    final caps = ref.read(agentChatProvider).capabilities;
    if (caps.context) _usage = _controller.contextUsage();
    if (caps.account) _account = _controller.account();
    if (widget.focus case final focus?) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        final target = _anchors[focus]!.currentContext;
        if (target != null && target.mounted) unawaited(Scrollable.ensureVisible(target));
      });
    }
  }

  Future<void> _compact() async {
    final l10n = context.l10n;
    final ok = await showAppDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text(l10n.agentControlCompactTitle),
        content: Text(l10n.agentControlCompactBody),
        actions: [
          TextButton(onPressed: () => Navigator.pop(dialog, false), child: Text(l10n.commonCancel)),
          FilledButton(onPressed: () => Navigator.pop(dialog, true), child: Text(l10n.agentControlCompactConfirm)),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    Feel.tick();
    Navigator.of(context).pop();
    unawaited(_controller.compact());
  }

  void _init() {
    Feel.tick();
    Navigator.of(context).pop();
    unawaited(_controller.init());
  }

  Widget _section(String title, {AgentSheetFocus? anchor, required List<Widget> children}) => Column(
    key: anchor == null ? null : _anchors[anchor],
    crossAxisAlignment: CrossAxisAlignment.stretch,
    mainAxisSize: MainAxisSize.min,
    children: [
      SheetSectionLabel(title),
      SheetGroup(margin: _margin, children: children),
    ],
  );

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final view = ref.watch(agentChatProvider);
    final caps = view.capabilities;
    final transcript = view.transcript;
    final title =
        ref.watch(
          agentBackendsProvider.select(
            (s) => s.value?.backends.where((b) => b.id == view.backendId).firstOrNull?.label,
          ),
        ) ??
        view.backendId;
    final showContext = transcript.contextMax != null || caps.context || caps.compact;
    final info = [
      if (transcript.backendVersion case final version?) '${l10n.commonVersion} $version',
      if ((transcript.cwd ?? view.session?.cwd) case final cwd? when cwd.isNotEmpty) cwd,
    ];
    final efforts = caps.efforts;

    final sections = [
      if (caps.models.isNotEmpty)
        _section(
          l10n.agentControlModel,
          anchor: AgentSheetFocus.model,
          children: [
            for (final option in caps.models)
              _OptionTile(
                option: option,
                selected: option.id == view.model,
                onPick: () => unawaited(_controller.setModel(option.id)),
              ),
          ],
        ),
      if (efforts.isNotEmpty)
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            SheetSectionLabel(l10n.viewModelEffort),
            Padding(
              padding: _margin,
              child: SegmentedPill<String?>(
                height: 40,
                segments: [
                  PillSegment(null, l10n.commonDefault),
                  for (final e in efforts) PillSegment(e.id, effortLabel(e.id, e.label)),
                ],
                selected: efforts.any((e) => e.id == view.effort) ? view.effort : null,
                onChanged: (effort) => unawaited(_controller.setEffort(effort)),
              ),
            ),
          ],
        ),
      if (caps.modes.isNotEmpty)
        _section(
          l10n.agentControlMode,
          anchor: AgentSheetFocus.mode,
          children: [
            for (final option in caps.modes)
              _OptionTile(
                option: option,
                hint: agentModeHint(l10n, view.backendId, option.id),
                selected: option.id == view.mode,
                onPick: () => unawaited(_controller.setMode(option.id)),
              ),
          ],
        ),
      if (showContext)
        _section(
          l10n.activityUsageContext,
          anchor: AgentSheetFocus.context,
          children: [
            FutureBuilder<AgentContextUsage?>(
              future: _usage,
              builder: (context, snapshot) => _ContextCard(
                used: transcript.contextUsed ?? snapshot.data?.used,
                max: transcript.contextMax ?? snapshot.data?.max,
                categories: snapshot.data?.categories ?? const [],
              ),
            ),
            if (caps.compact)
              SettingsTile(
                icon: AppIcons.compact,
                tinted: false,
                title: l10n.agentControlCompact,
                subtitle: transcript.compacting != null ? l10n.agentControlCompacting : l10n.agentControlCompactHint,
                chevron: false,
                onTap: transcript.compacting != null ? null : () => unawaited(_compact()),
              ),
          ],
        ),
      if (transcript.rateLimits.isNotEmpty)
        _section(
          l10n.agentControlLimits,
          // The limits are what the context focus is after when there is no context to show.
          anchor: showContext ? null : AgentSheetFocus.context,
          children: [for (final window in transcript.rateLimits) _LimitRow(window: window)],
        ),
      if (transcript.cost case final cost?)
        SheetGroup(
          margin: _margin,
          children: [InfoRow(label: l10n.agentControlCost, value: agentMoney(cost))],
        ),
      if (_account case final account?)
        _section(
          l10n.agentControlAccount,
          children: [
            _AccountRows(
              future: account,
              keyName: ref
                  .read(agentBackendsProvider)
                  .value
                  ?.backends
                  .where((b) => b.id == view.backendId)
                  .firstOrNull
                  ?.apiKey
                  ?.name,
            ),
          ],
        ),
      _section(
        l10n.commonMore,
        children: [
          if (view.session != null)
            SettingsTile(
              icon: AppIcons.swap,
              tinted: false,
              title: l10n.agentHandoffTitle,
              subtitle: l10n.agentHandoffHint,
              onTap: () {
                Feel.tick();
                Navigator.of(context).pop(true);
              },
            ),
          if (caps.init)
            SettingsTile(
              icon: AppIcons.instructions,
              tinted: false,
              title: l10n.agentControlInit(view.backendId == 'claude' ? 'CLAUDE.md' : 'AGENTS.md'),
              subtitle: l10n.agentControlInitHint,
              chevron: false,
              onTap: view.running ? null : _init,
            ),
          SettingsTile(
            icon: AppIcons.settings,
            tinted: false,
            title: l10n.agentSettingsTitle,
            subtitle: l10n.agentSettingsEntryHint,
            onTap: () {
              final navigator = Navigator.of(context);
              navigator.pop();
              unawaited(navigator.push(AgentSettingsPage.route(view.backendId)));
            },
          ),
        ],
      ),
    ];

    return SafeArea(
      top: false,
      child: SingleChildScrollView(
        padding: const EdgeInsets.only(bottom: 20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            SheetTitleBar(title),
            for (final (index, section) in sections.indexed) ...[if (index > 0) const SizedBox(height: 16), section],
            if (info.isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(SheetTitleBar.inset + 8, 16, SheetTitleBar.inset + 8, 0),
                child: Text(
                  info.join(' · '),
                  style: AppType.tabular(
                    theme.textTheme.bodySmall!.copyWith(color: DshColors.of(context).textTertiary),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// A model or a mode: its name, what it does, a check on the current one.
class _OptionTile extends StatelessWidget {
  const _OptionTile({required this.option, required this.selected, required this.onPick, this.hint});

  final AgentOption option;
  final bool selected;
  final VoidCallback onPick;

  /// What it does, when the backend sent no description.
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final description = option.description;
    return SettingsTile(
      title: option.label,
      subtitle: description != null && description.isNotEmpty ? description : hint,
      trailing: AnimatedSwitcher(
        duration: AppMotion.of(context, AppMotion.quick),
        child: selected
            ? Icon(AppIcons.selected, key: const ValueKey(true), size: 20, color: Theme.of(context).colorScheme.primary)
            : const SizedBox(key: ValueKey(false), width: 20),
      ),
      onTap: selected
          ? null
          : () {
              Feel.tick();
              onPick();
            },
    );
  }
}

/// 「34%      68K / 200K」, the bar, then what fills it when the backend can
/// tell (loaded once the sheet opens).
class _ContextCard extends StatelessWidget {
  const _ContextCard({required this.used, required this.max, required this.categories});

  final int? used;
  final int? max;
  final List<({String name, int tokens})> categories;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dsh = DshColors.of(context);
    final (used, max) = (this.used, this.max);
    final small = theme.textTheme.bodySmall!;
    if (used == null || max == null || max <= 0) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
        child: Text(l10n.activityUsageWaiting, style: theme.textTheme.bodyMedium?.copyWith(color: dsh.textTertiary)),
      );
    }
    final fraction = (used / max).clamp(0.0, 1.0);
    final parts = [
      for (final c in categories)
        if (c.tokens > 0) c,
    ];
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              UsageFigure(
                formatPercent(fraction),
                style: theme.textTheme.headlineMedium!.copyWith(fontWeight: FontWeight.w500, height: 1.2),
                color: fraction >= 0.6 ? contextTone(context, fraction) : scheme.onSurface,
              ),
              const Spacer(),
              Text(
                '${formatTokens(used)} / ${formatTokens(max)}',
                style: AppType.tabular(small.copyWith(color: scheme.onSurfaceVariant)),
              ),
            ],
          ),
          const SizedBox(height: 10),
          UsageBar(fraction: fraction, color: contextTone(context, fraction)),
          SmoothSize(
            duration: AppMotion.of(context, AppMotion.standard),
            curve: AppMotion.std,
            alignment: Alignment.topCenter,
            child: parts.isEmpty
                ? const SizedBox(width: double.infinity)
                : Padding(
                    padding: const EdgeInsets.only(top: 10),
                    child: Column(
                      children: [
                        for (final part in parts)
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 2),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Text(
                                    agentContextCategory(l10n, part.name),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: small.copyWith(color: scheme.onSurfaceVariant),
                                  ),
                                ),
                                const SizedBox(width: 12),
                                Text(
                                  formatTokens(part.tokens),
                                  style: AppType.tabular(small.copyWith(color: dsh.textTertiary)),
                                ),
                              ],
                            ),
                          ),
                      ],
                    ),
                  ),
          ),
        ],
      ),
    );
  }
}

/// 「5 小时            86% · 重置于 今天 18:00」 over a thin bar; from 80% on
/// the bar and the figure turn the warning tone.
class _LimitRow extends StatelessWidget {
  const _LimitRow({required this.window});

  final AgentRateWindow window;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final dsh = DshColors.of(context);
    final used = window.utilization.clamp(0.0, 1.0);
    final high = used >= 0.8;
    final detail = [
      formatPercent(used),
      if (window.resetsAt case final at?) l10n.agentControlLimitResets(formatWhen(at)),
    ].join(' · ');
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              Expanded(
                child: Text(
                  agentRateWindowLabel(l10n, window.name),
                  style: theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.onSurface),
                ),
              ),
              const SizedBox(width: 12),
              Text(
                detail,
                style: AppType.tabular(
                  theme.textTheme.bodySmall!.copyWith(color: high ? dsh.warning : theme.colorScheme.onSurfaceVariant),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          UsageBar(fraction: used, color: high ? dsh.warning : theme.colorScheme.primary),
        ],
      ),
    );
  }
}

/// The account the agent runs as, read when the sheet opens.
class _AccountRows extends StatelessWidget {
  const _AccountRows({required this.future, this.keyName});

  final Future<Map<String, Object?>?> future;

  /// The API key the agent runs on, by the name it was saved under.
  final String? keyName;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    Widget note(String text) => Padding(
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
      child: Text(text, style: theme.textTheme.bodyMedium?.copyWith(color: DshColors.of(context).textTertiary)),
    );
    return FutureBuilder<Map<String, Object?>?>(
      future: future,
      builder: (context, snapshot) {
        final Widget body;
        if (snapshot.connectionState != ConnectionState.done) {
          body = note(l10n.agentControlAccountLoading);
        } else {
          final data = snapshot.data ?? const <String, Object?>{};
          final rows = [
            for (final (key, label) in [
              ('organization', l10n.agentControlAccountOrganization),
              ('subscription', l10n.agentControlAccountPlan),
              ('provider', l10n.agentControlAccountProvider),
              ('tokenSource', l10n.agentControlAccountSignIn),
              ('apiKeySource', l10n.agentControlAccountApiKey),
            ])
              if (data[key] case final String value when value.isNotEmpty)
                if (_accountValue(l10n, key, value, keyName) case final shown?) InfoRow(label: label, value: shown),
          ];
          body = rows.isEmpty
              ? note(l10n.agentControlAccountUnavailable)
              : Column(mainAxisSize: MainAxisSize.min, children: rows);
        }
        return SmoothSize(
          duration: AppMotion.of(context, AppMotion.standard),
          curve: AppMotion.std,
          alignment: Alignment.topCenter,
          child: body,
        );
      },
    );
  }
}

/// An account field as the agent reports it, in the reader's words: how it
/// signs in, the provider. Null hides a field that says there is none.
String? _accountValue(L10n l10n, String key, String value, String? keyName) => switch ((key, value)) {
  (_, 'none') => null,
  ('tokenSource', 'channel') => keyName == null ? l10n.agentAccountViaKey : l10n.agentAccountViaKeyNamed(keyName),
  ('tokenSource', 'claude.ai' || 'chatgpt' || 'dsh-auth') => l10n.agentAccountViaAccount,
  (_, 'api-key' || 'ANTHROPIC_API_KEY' || 'OPENAI_API_KEY' || 'CODEX_API_KEY') => l10n.agentAccountViaKey,
  ('provider', 'firstParty') => 'Anthropic',
  ('provider', 'openai') => 'OpenAI',
  _ => value,
};

/// Claude Code's context categories in the reader's language; others as sent.
String agentContextCategory(L10n l10n, String name) {
  const suffix = ' (deferred)';
  final deferred = name.endsWith(suffix);
  final base = deferred ? name.substring(0, name.length - suffix.length) : name;
  final label = switch (base) {
    'System prompt' => l10n.agentContextSystemPrompt,
    'System tools' => l10n.agentContextSystemTools,
    'MCP tools' => l10n.agentContextMcpTools,
    'Custom agents' => l10n.agentContextCustomAgents,
    'Memory files' => l10n.agentContextMemoryFiles,
    'Skills' => l10n.agentContextSkills,
    'Messages' => l10n.agentContextMessages,
    'Autocompact buffer' => l10n.agentContextAutocompact,
    'Free space' => l10n.agentContextFree,
    _ => null,
  };
  if (label == null) return name;
  return deferred ? l10n.agentContextDeferred(label) : label;
}
