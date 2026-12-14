import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../feel/feel.dart';
import '../../l10n/l10n.dart';
import '../../state/agent_backend_state.dart';
import '../../state/connection_state.dart';
import '../common/app_sheet.dart';
import '../common/sheet_title_bar.dart';
import '../common/status_chip.dart';
import '../settings/settings_widgets.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';

/// 「Agent 引擎」 in the host sheet: DSH, or an agent CLI the Host has
/// (Claude Code, Codex, Antigravity…), each with what detection found.
/// Absent when the Host cannot run external agents.
class AgentBackendSection extends ConsumerStatefulWidget {
  const AgentBackendSection({super.key});

  @override
  ConsumerState<AgentBackendSection> createState() => _AgentBackendSectionState();
}

class _AgentBackendSectionState extends ConsumerState<AgentBackendSection> {
  String? _installing;

  /// The installer's latest output line, shown under the row while it runs.
  String? _progress;
  bool _showMore = false;

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final snapshot = ref.watch(agentBackendsProvider);
    if (snapshot case AsyncData(value: null)) return const SizedBox.shrink();
    final choice = ref.watch(agentBackendChoiceProvider);
    final backends = snapshot.value?.backends ?? const <AgentBackendInfo>[];
    // Native adapters always show (they explain how to get them); ACP agents
    // only once installed, the rest fold under 「更多」.
    final shown = [
      for (final b in backends)
        if (!b.acp || b.installed || b.id == choice) b,
    ];
    final more = [
      for (final b in backends)
        if (!shown.contains(b)) b,
    ];

    return SheetGroup(
      title: l10n.agentBackendGroup,
      margin: const EdgeInsets.fromLTRB(SheetTitleBar.inset, 0, SheetTitleBar.inset, 12),
      children: [
        _row(
          context,
          leading: const _Monogram.icon(AppIcons.engine),
          title: l10n.agentBackendDsh,
          subtitle: l10n.agentBackendDshSubtitle,
          selected: choice == null,
          onTap: () => _choose(null),
        ),
        if (snapshot.isLoading && backends.isEmpty)
          SettingsTile(
            leading: const SizedBox.square(dimension: 16, child: CircularProgressIndicator.adaptive(strokeWidth: 2)),
            title: l10n.agentBackendDetecting,
          )
        else if (snapshot.hasError && backends.isEmpty)
          SettingsTile(
            icon: AppIcons.refresh,
            tinted: false,
            title: l10n.agentBackendDetectFailed,
            onTap: () => ref.read(agentBackendsRefreshProvider.notifier).refresh(),
          ),
        for (final backend in shown) _backendRow(context, backend, choice),
        if (more.isNotEmpty && !_showMore)
          SettingsTile(
            leading: const _Monogram.icon(AppIcons.add),
            title: l10n.agentBackendMore,
            subtitle: more.map((b) => b.label).join(' · '),
            onTap: () => setState(() => _showMore = true),
          ),
        if (_showMore)
          for (final backend in more) _backendRow(context, backend, choice),
      ],
    );
  }

  Widget _backendRow(BuildContext context, AgentBackendInfo backend, String? choice) {
    final l10n = context.l10n;
    final installing = _installing == backend.id;
    final (tone, state) = installing
        ? (StatusTone.busy, l10n.agentBackendInstalling)
        : !backend.installed
        ? (StatusTone.idle, l10n.agentBackendNotInstalled)
        : backend.installVersion != null
        ? (StatusTone.warn, l10n.agentBackendInstallComponent)
        : backend.stale
        ? (StatusTone.warn, l10n.agentBackendStale)
        : backend.signInMissing
        ? (StatusTone.warn, l10n.agentBackendNeedsLogin)
        : (StatusTone.ok, l10n.agentBackendReady);
    final subtitle = installing && _progress != null
        ? _progress!
        : [if (backend.version != null) backend.version!, if (backend.acp) l10n.agentBackendAcp].join(' · ');
    return _row(
      context,
      leading: _Monogram(backend),
      title: backend.label,
      subtitle: subtitle.isEmpty ? null : subtitle,
      status: (tone, state),
      selected: choice == backend.id,
      onTap: installing ? null : () => _tap(backend),
    );
  }

  Widget _row(
    BuildContext context, {
    required Widget leading,
    required String title,
    String? subtitle,
    (StatusTone, String)? status,
    required bool selected,
    VoidCallback? onTap,
  }) {
    final scheme = Theme.of(context).colorScheme;
    return Semantics(
      selected: selected,
      inMutuallyExclusiveGroup: true,
      child: SettingsTile(
        leading: leading,
        title: title,
        subtitle: subtitle,
        onTap: onTap,
        value: status == null
            ? null
            : Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  AnimatedStatusDot(tone: status.$1, size: 7),
                  const SizedBox(width: 6),
                  Text(status.$2),
                ],
              ),
        trailing: selected ? Icon(AppIcons.selected, size: 20, color: scheme.primary) : const SizedBox(width: 20),
      ),
    );
  }

  Future<void> _choose(String? backend) async {
    final navigator = Navigator.of(context);
    await ref.read(agentBackendChoiceProvider.notifier).select(backend);
    if (navigator.mounted) navigator.pop();
  }

  Future<void> _tap(AgentBackendInfo backend) async {
    final l10n = context.l10n;
    if (backend.installVersion != null) {
      await _install(backend);
      return;
    }
    if (!backend.installed) {
      await _explain(backend.label, l10n.agentBackendHowToInstall(backend.label), backend.hint);
      return;
    }
    if (backend.signInMissing && !backend.loginInSession) {
      final go = await _explain(
        backend.label,
        l10n.agentBackendLoginHint(backend.label),
        backend.hint,
        action: l10n.agentBackendUseAnyway,
      );
      if (go != true) return;
    }
    await _choose(backend.id);
  }

  Future<void> _install(AgentBackendInfo backend) async {
    final connection = ref.read(activeConnectionProvider).value;
    if (connection == null) return;
    setState(() {
      _installing = backend.id;
      _progress = null;
    });
    final channel = connection.client.openAgentChannel();
    final progress = channel.installProgress.listen((update) {
      final line = update.text?.trim();
      if (update.backend != backend.id || line == null || line.isEmpty || !mounted) return;
      setState(() => _progress = line.length > 64 ? '${line.substring(0, 63)}…' : line);
    });
    String? failure;
    try {
      final result = await channel.installBackend(backend.id);
      if (!result.ok) failure = result.tail.isEmpty ? '' : result.tail.last;
    } catch (error) {
      failure = error is DshException ? error.message : '$error';
    } finally {
      unawaited(progress.cancel());
      unawaited(channel.dispose());
    }
    if (!mounted) return;
    setState(() {
      _installing = null;
      _progress = null;
    });
    ref.read(agentBackendsRefreshProvider.notifier).refresh();
    final l10n = context.l10n;
    if (failure == null) Feel.finished();
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(
        content: Text(
          failure == null ? l10n.agentBackendInstalled(backend.label) : l10n.agentBackendInstallFailed(failure),
        ),
      ),
    );
  }

  /// What to do about a backend, with the Host-side command to copy.
  Future<bool?> _explain(String title, String message, String? command, {String? action}) {
    final l10n = context.l10n;
    return showAppSheet<bool>(
      context,
      builder: (sheet) {
        final theme = Theme.of(sheet);
        return SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(SheetTitleBar.inset + 4, 0, SheetTitleBar.inset + 4, 12),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SheetTitleBar(title),
                Text(
                  message,
                  style: theme.textTheme.bodyMedium?.copyWith(color: Theme.of(sheet).colorScheme.onSurfaceVariant),
                ),
                if (command != null && command.isNotEmpty) ...[
                  const SizedBox(height: 14),
                  _CommandBox(command: command),
                ],
                const SizedBox(height: 18),
                Row(
                  mainAxisAlignment: MainAxisAlignment.end,
                  children: [
                    TextButton(
                      onPressed: () => Navigator.of(sheet).pop(false),
                      child: Text(action == null ? l10n.commonClose : l10n.commonCancel),
                    ),
                    if (action != null) ...[
                      const SizedBox(width: 8),
                      FilledButton(onPressed: () => Navigator.of(sheet).pop(true), child: Text(action)),
                    ],
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

/// The hint's command in a copyable mono box.
class _CommandBox extends StatelessWidget {
  const _CommandBox({required this.command});

  final String command;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: scheme.surfaceContainerHighest.withValues(alpha: 0.6),
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: () {
          Feel.tick();
          unawaited(Clipboard.setData(ClipboardData(text: command)));
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(context.l10n.commonCopied)));
        },
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
          child: Row(
            children: [
              Expanded(child: SelectableText(command, style: AppType.monoSmall())),
              const SizedBox(width: 8),
              Icon(AppIcons.copy, size: 18, color: DshColors.of(context).textTertiary),
            ],
          ),
        ),
      ),
    );
  }
}

/// A quiet two-letter badge for an agent (no brand marks), or an icon.
class _Monogram extends StatelessWidget {
  const _Monogram(AgentBackendInfo this.backend) : icon = null;
  const _Monogram.icon(IconData this.icon) : backend = null;

  final AgentBackendInfo? backend;
  final IconData? icon;

  static String lettersFor(AgentBackendInfo backend) => switch (backend.id) {
    'claude' => 'CC',
    'codex' => 'CX',
    'acp:agy' => 'AG',
    'acp:pi' => 'π',
    _ => backend.label.replaceAll(RegExp(r'[^A-Za-z]'), '').padRight(2).substring(0, 2).trim().toUpperCase(),
  };

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return Container(
      width: 30,
      height: 30,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: scheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: scheme.outlineVariant.withValues(alpha: 0.5), width: 0.5),
      ),
      child: icon != null
          ? Icon(icon, size: 17, color: scheme.onSurfaceVariant)
          : Text(
              lettersFor(backend!),
              style: AppType.tabular(
                theme.textTheme.labelMedium!.copyWith(
                  color: scheme.onSurfaceVariant,
                  fontWeight: FontWeight.w600,
                  letterSpacing: 0.2,
                ),
              ),
            ),
    );
  }
}
