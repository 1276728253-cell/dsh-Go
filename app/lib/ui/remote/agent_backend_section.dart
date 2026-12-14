import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../feel/feel.dart';
import '../../l10n/l10n.dart';
import '../../state/agent_backend_state.dart';
import '../../state/agent_settings_state.dart';
import '../../state/connection_state.dart';
import '../chat/agent/agent_mark.dart';
import '../common/app_sheet.dart';
import '../common/sheet_title_bar.dart';
import '../common/status_chip.dart';
import '../settings/settings_widgets.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import 'agent_custom_page.dart';
import 'agent_settings_page.dart';
import 'agent_sign_in_page.dart';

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
    // Native adapters and agy always show (they explain how to get them);
    // other ACP agents only once installed, the rest fold under 「更多」.
    final shown = [
      for (final b in backends)
        if (!b.acp || b.id == 'acp:agy' || b.installed || b.id == choice) b,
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
          leading: const AgentMark.dsh(),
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
            leading: const AgentMark.icon(AppIcons.add),
            title: l10n.agentBackendMore,
            subtitle: more.map((b) => b.label).join(' · '),
            onTap: () => setState(() => _showMore = true),
          ),
        if (_showMore)
          for (final backend in more) _backendRow(context, backend, choice),
        if ((_showMore || more.isEmpty) && backends.isNotEmpty)
          SettingsTile(
            leading: const AgentMark.icon(AppIcons.configure),
            title: l10n.agentCustomTitle,
            subtitle: l10n.agentCustomEntryHint,
            onTap: () => _open(AgentCustomAgentsPage.route()),
          ),
      ],
    );
  }

  Widget _backendRow(BuildContext context, AgentBackendInfo backend, String? choice) {
    final l10n = context.l10n;
    final installing = _installing == backend.id;
    final (tone, state) = agentBackendStatus(l10n, backend, installing: installing);
    final subtitle = installing && _progress != null
        ? _progress!
        : [
            if (backend.version != null) backend.version!,
            if (backend.acp) l10n.agentBackendAcp,
            if (backend.apiKey case final key?) 'API Key · ${key.name}',
          ].join(' · ');
    return _row(
      context,
      leading: AgentMark(id: backend.id, label: backend.label),
      title: backend.label,
      subtitle: subtitle.isEmpty ? null : subtitle,
      status: (tone, state),
      selected: choice == backend.id,
      onTap: installing ? null : () => _tap(backend),
      // Its settings without choosing it.
      onSettings: installing || !backend.installed ? null : () => _open(AgentSettingsPage.route(backend.id)),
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
    VoidCallback? onSettings,
  }) {
    final scheme = Theme.of(context).colorScheme;
    final check = selected ? Icon(AppIcons.selected, size: 20, color: scheme.primary) : const SizedBox(width: 20);
    return Semantics(
      selected: selected,
      inMutuallyExclusiveGroup: true,
      onLongPressHint: onSettings == null ? null : context.l10n.agentSettingsTitle,
      child: SettingsTile(
        leading: leading,
        title: title,
        subtitle: subtitle,
        onTap: onTap,
        onLongPress: onSettings,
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
        trailing: onSettings == null
            ? check
            : Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  IconButton(
                    tooltip: context.l10n.agentSettingsTitle,
                    visualDensity: VisualDensity.compact,
                    color: DshColors.of(context).textTertiary,
                    icon: const Icon(AppIcons.settings, size: 18),
                    onPressed: onSettings,
                  ),
                  check,
                ],
              ),
      ),
    );
  }

  /// Leaves the sheet for a page.
  void _open(Route<void> route) {
    final navigator = Navigator.of(context);
    navigator.pop();
    unawaited(navigator.push(route));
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
    // Signing in first; the page chooses it once it can run, or on 「仍然使用」.
    if (backend.signInMissing) return _open(AgentSignInPage.route(backend.id, choose: true));
    await _choose(backend.id);
  }

  Future<void> _install(AgentBackendInfo backend) async {
    final connection = ref.read(activeConnectionProvider).value;
    if (connection == null) return;
    setState(() {
      _installing = backend.id;
      _progress = null;
    });
    String? failure;
    try {
      failure = await installAgentBackend(
        connection.client,
        backend.id,
        onLine: (line) {
          if (mounted) setState(() => _progress = line.length > 64 ? '${line.substring(0, 63)}…' : line);
        },
      );
    } catch (error) {
      failure = error is DshException ? error.message : '$error';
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
  Future<void> _explain(String title, String message, String? command) {
    return showAppSheet<void>(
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
                  AgentCommandBox(command: command),
                ],
                const SizedBox(height: 18),
                Align(
                  alignment: AlignmentDirectional.centerEnd,
                  child: TextButton(onPressed: () => Navigator.of(sheet).pop(), child: Text(sheet.l10n.commonClose)),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}
