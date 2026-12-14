// Agent 设置: one external agent on the active Host, laid out as a 模型渠道
// detail page. How it signs in and the API keys it can run on, what new chats
// with it start with, what its open conversation has loaded, and its version.
//
// ```
//   [✳]  Claude Agent
//        ● 可用 · 2.0.30
//     账号与登录
//   ╭ ◯ 登录            API Key …wxyz · DeepSeek ● › ╮
//   ╰ ⚿ API 配置                     已保存 2 个 Key › ╯
//     新对话默认值
//   ╭ ▣ 模型                                   默认 › ╮
//   │ ◌ 思考深度                                 高 › │
//   ╰ ⛨ 权限模式                             计划模式 › ╯
//     扩展与指令                    (agent_inventory_pages.dart)
//   ╭ ⧉ MCP 服务器                             3 个 › ╮
//   │ ✦ 技能与子代理                             5 个 › │
//   ╰ ▤ 指令文件                                1 个 › ╯
//   ╭ ⓘ 版本                                 2.0.30 ╮
//   ╰ ↻ 检查更新                                      ╯
// ```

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
import '../chat/agent/agent_mode_sheet.dart' show agentModeHint;
import '../chat/agent/agent_model_sheet.dart' show agentShortModel;
import '../chat/model_sheet.dart' show effortLabel;
import '../common/list_page_row.dart';
import '../common/page_hero.dart';
import '../common/status_chip.dart';
import '../common/think_glyph.dart';
import '../features/feature_widgets.dart';
import '../features/schedule_editor/schedule_pickers.dart';
import '../providers/provider_widgets.dart' show ProviderDot;
import '../shell/page_frame.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import 'agent_api_keys_page.dart';
import 'agent_custom_page.dart';
import 'agent_inventory_pages.dart';
import 'agent_sign_in_page.dart';

/// The host sheet's dot and word for [backend].
(StatusTone, String) agentBackendStatus(L10n l10n, AgentBackendInfo backend, {bool installing = false}) => installing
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

/// The agents the Host can install (again) itself; agy only on Linux, which
/// the Host says when asked.
const _installable = {'claude', 'codex', 'acp:pi', 'acp:agy'};

class AgentSettingsPage extends ConsumerStatefulWidget {
  const AgentSettingsPage({super.key, required this.backendId});

  static Route<void> route(String backendId) =>
      MaterialPageRoute<void>(builder: (_) => AgentSettingsPage(backendId: backendId));

  final String backendId;

  @override
  ConsumerState<AgentSettingsPage> createState() => _AgentSettingsPageState();
}

class _AgentSettingsPageState extends ConsumerState<AgentSettingsPage> {
  var _installing = false;

  /// The installer's latest line while it runs.
  String? _progress;

  String get _id => widget.backendId;

  void _push(Route<void> route) => unawaited(Navigator.of(context).push(route));

  Future<void> _install(AgentBackendInfo backend) async {
    final connection = ref.read(activeConnectionProvider).value;
    if (connection == null || _installing) return;
    setState(() {
      _installing = true;
      _progress = null;
    });
    String? failure;
    try {
      failure = await installAgentBackend(
        connection.client,
        _id,
        onLine: (line) {
          if (mounted) setState(() => _progress = line);
        },
      );
    } catch (error) {
      failure = switch (error) {
        DshRemoteException(code: 'agent-backends/unsupported') => appL10n.agentSettingsUpdateUnsupported(backend.label),
        DshException(:final message) => message,
        _ => '$error',
      };
    }
    if (!mounted) return;
    setState(() {
      _installing = false;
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

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final snapshot = ref.watch(agentBackendsProvider);
    final backend = snapshot.value?.backends.where((b) => b.id == _id).firstOrNull;
    if (backend == null) {
      return AppPage.list(
        title: l10n.agentSettingsTitle,
        children: [
          if (ref.watch(activeConnectionProvider).value == null)
            const FeatureOffline()
          else if (snapshot.isLoading)
            const FeatureLoading()
          else if (snapshot.hasError)
            FeatureMessage.error(
              title: l10n.agentBackendDetectFailed,
              error: snapshot.error!,
              onRetry: () => ref.read(agentBackendsRefreshProvider.notifier).refresh(),
            )
          else
            FeatureMessage(
              icon: AppIcons.unsupported,
              title: snapshot.value == null ? l10n.agentSettingsUnavailable : l10n.agentSettingsGone,
            ),
        ],
      );
    }

    final keys = agentTakesKeys(_id) ? ref.watch(agentApiKeysProvider(_id)).value : null;
    final signIn = agentSignInSummary(l10n, backend, keys: keys);
    final (tone, state) = agentBackendStatus(l10n, backend, installing: _installing);
    final keyHint = agentApiKeyHint(l10n, _id);
    const gap = SizedBox(height: 24);

    return AppPage(
      title: backend.label,
      hero: PageHero(
        leading: AgentMark(id: _id, label: backend.label, size: 56),
        title: backend.label,
        subtitle: Row(
          children: [
            ProviderDot(tone),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                [state, ?backend.version, if (backend.acp) l10n.agentBackendAcp].join(' · '),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
      ),
      slivers: [
        SliverList.list(
          children: [
            ListPageCard(
              title: l10n.agentSettingsSignInGroup,
              children: [
                ListPageRow(
                  icon: AppIcons.account,
                  title: l10n.agentSettingsSignIn,
                  subtitle: signIn.text,
                  trailing: ProviderDot(signIn.tone),
                  chevron: true,
                  onTap: () => _push(AgentSignInPage.route(_id)),
                ),
                if (agentTakesKeys(_id))
                  ListPageRow(
                    icon: AppIcons.apiKey,
                    title: l10n.agentSettingsApi,
                    subtitle: keys == null || keys.keys.isEmpty
                        ? keyHint
                        : l10n.agentSettingsKeysSaved(keys.keys.length),
                    onTap: () => _push(AgentApiKeysPage.route(_id)),
                  ),
              ],
            ),
            gap,
            _NewChatDefaults(backendId: _id, label: backend.label),
            AgentInventoryCard(backendId: _id),
            ListPageCard(
              children: [
                ListPageRow(icon: AppIcons.info, title: l10n.commonVersion, value: backend.version ?? '—'),
                // Only a missing or too-old agent: installing pins DSH Go's version, which
                // would take a newer one the host already has back down.
                if (_installable.contains(_id) && (_installing || !backend.installed || backend.stale))
                  ListPageRow(
                    icon: AppIcons.refresh,
                    title: _installing
                        ? l10n.agentSettingsUpdating
                        : backend.installed
                        ? l10n.agentSettingsUpdate
                        : l10n.agentSettingsInstall,
                    subtitle: _progress ?? l10n.agentSettingsUpdateHint,
                    trailing: _installing ? const AgentRowSpinner() : null,
                    chevron: false,
                    onTap: _installing ? null : () => unawaited(_install(backend)),
                  ),
              ],
            ),
            if (_id.startsWith('acp:custom-')) ...[
              gap,
              ListPageCard(
                children: [
                  ListPageRow(
                    icon: AppIcons.configure,
                    title: l10n.agentCustomTitle,
                    subtitle: l10n.agentCustomEntryHint,
                    onTap: () => _push(AgentCustomAgentsPage.route()),
                  ),
                ],
              ),
            ],
          ],
        ),
      ],
    );
  }
}

/// 新对话默认值: the model, thinking depth and permission mode a new chat
/// with this agent starts on, picked from what its last session offered.
/// Left out once a session has shown the agent offers none of them.
class _NewChatDefaults extends ConsumerWidget {
  const _NewChatDefaults({required this.backendId, required this.label});

  final String backendId;
  final String label;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = context.l10n;
    final defaults = ref.watch(agentChatDefaultsProvider(backendId));
    final controller = ref.read(agentChatDefaultsProvider(backendId).notifier);
    if (defaults.learned && defaults.models.isEmpty && defaults.modes.isEmpty && defaults.efforts.isEmpty) {
      return const SizedBox.shrink();
    }

    // The choice sheet: 「默认」 first ('' stands for it; null is a dismissed sheet).
    Future<void> pick({
      required String title,
      required List<AgentOption> options,
      required String? current,
      required String Function(AgentOption option) labelOf,
      String? Function(AgentOption option)? hintOf,
      required void Function(String? picked) onPicked,
    }) async {
      final picked = await showChoiceSheet<String>(
        context,
        title: title,
        selected: current ?? '',
        choices: [
          Choice('', l10n.commonDefault, subtitle: l10n.agentSettingsDefaultChoice(label)),
          for (final option in options)
            Choice(
              option.id,
              labelOf(option),
              subtitle: switch (option.description) {
                final description? when description.isNotEmpty => description,
                _ => hintOf?.call(option),
              },
            ),
        ],
      );
      if (picked == null || picked == (current ?? '')) return;
      Feel.tick();
      onPicked(picked.isEmpty ? null : picked);
    }

    String valueOf(String? id, List<AgentOption> options, String Function(String id, String? label) name) =>
        id == null ? l10n.commonDefault : name(id, options.where((o) => o.id == id).firstOrNull?.label);

    final iconColor = Theme.of(context).colorScheme.onSurfaceVariant;
    return Padding(
      padding: const EdgeInsets.only(bottom: 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ListPageCard(
            title: l10n.agentSettingsDefaults,
            children: [
              if (!defaults.learned)
                ListPageRow(
                  icon: AppIcons.model,
                  iconColor: DshColors.of(context).textTertiary,
                  title: l10n.agentSettingsDefaultsUnknown,
                  subtitle: l10n.agentSettingsDefaultsLater,
                ),
              if (defaults.models.isNotEmpty)
                ListPageRow(
                  icon: AppIcons.model,
                  title: l10n.agentControlModel,
                  value: valueOf(defaults.model, defaults.models, (id, name) => name ?? agentShortModel(id) ?? id),
                  onTap: () => pick(
                    title: l10n.agentControlModel,
                    options: defaults.models,
                    current: defaults.model,
                    labelOf: (o) => o.label,
                    onPicked: (model) => unawaited(controller.pick(model: model)),
                  ),
                ),
              if (defaults.efforts.isNotEmpty)
                ListPageRow(
                  leading: ThinkGlyph(size: 20, color: iconColor),
                  title: l10n.engineFieldReasoningEffort,
                  value: valueOf(defaults.effort, defaults.efforts, effortLabel),
                  onTap: () => pick(
                    title: l10n.engineFieldReasoningEffort,
                    options: defaults.efforts,
                    current: defaults.effort,
                    labelOf: (o) => effortLabel(o.id, o.label),
                    onPicked: (effort) => unawaited(controller.pick(effort: effort)),
                  ),
                ),
              if (defaults.modes.isNotEmpty)
                ListPageRow(
                  icon: AppIcons.permissions,
                  title: l10n.agentControlMode,
                  value: valueOf(defaults.mode, defaults.modes, (id, name) => name ?? id),
                  onTap: () => pick(
                    title: l10n.agentControlMode,
                    options: defaults.modes,
                    current: defaults.mode,
                    labelOf: (o) => o.label,
                    hintOf: (o) => agentModeHint(l10n, backendId, o.id),
                    onPicked: (mode) => unawaited(controller.pick(mode: mode)),
                  ),
                ),
            ],
          ),
          FeatureNote(l10n.agentSettingsDefaultsHint(label)),
        ],
      ),
    );
  }
}
