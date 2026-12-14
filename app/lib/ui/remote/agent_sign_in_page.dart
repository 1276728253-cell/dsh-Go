// 「登录 Codex」: how an external agent's CLI signs in on the Host. The ways it
// can are rows of one card, as 模型渠道 lists its accounts; the current one
// has the check. What a way needs next opens under the card: Codex's device
// code, the command Claude Code or agy runs on the Host, or why it failed.
//
// ```
//   登录 Codex
//   已用账号登录
//     登录方式
//   ╭──────────────────────────────────╮
//   │ ◯ 用账号登录                     ✓ │
//   │   已登录                           │
//   │ ⚿ 用 API Key                    › │
//   ╰──────────────────────────────────╯
//   ╭ ⇄ 换个账号 ──────────────────────╮
//   ╭ ● 在浏览器里登录，然后输入这串代码 ──╮
//   │        ( ABCD-EFGH ⧉ )           │
//   ╰─────────── 取消  [打开登录页] ──────╯
// ```

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../feel/feel.dart';
import '../../l10n/l10n.dart';
import '../../state/agent_backend_state.dart';
import '../../state/agent_settings_state.dart';
import '../../state/connection_state.dart';
import '../common/app_dialog.dart';
import '../common/expand_reveal.dart';
import '../common/list_page_row.dart';
import '../common/smooth_size.dart';
import '../common/status_chip.dart';
import '../features/feature_kit.dart';
import '../features/feature_widgets.dart';
import '../features/schedule_editor/schedule_pickers.dart' show SelectedMark;
import '../providers/providers_page.dart' show LoginCapsule;
import '../shell/page_frame.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import 'agent_api_keys_page.dart';

/// How new chats with [backend] sign in, in a few words, with its dot: the
/// API key they run on, the account, or neither. [auth] overrides detection.
({String text, StatusTone tone}) agentSignInSummary(
  L10n l10n,
  AgentBackendInfo backend, {
  AgentApiKeys? keys,
  String? auth,
}) {
  final key = keys?.current;
  if (key != null || (keys == null && backend.apiKey != null)) {
    final tail = key?.keyTail;
    return (
      text: ['API Key${tail == null ? '' : ' …$tail'}', key?.name ?? backend.apiKey!.name].join(' · '),
      tone: StatusTone.ok,
    );
  }
  return switch (auth ?? backend.auth) {
    'ok' => (text: l10n.agentSignInAccount, tone: StatusTone.ok),
    'missing' => (text: l10n.agentSignInMissing, tone: StatusTone.warn),
    _ => (text: l10n.agentSignInUnknown, tone: StatusTone.idle),
  };
}

/// Claude, Codex and agy (a Gemini key) can run on an API key instead of their account.
bool agentTakesKeys(String backend) => backend == 'claude' || backend == 'codex' || backend == 'acp:agy';

/// Where [backend]'s API keys come from, under the rows that lead to them.
String agentApiKeyHint(L10n l10n, String backend) => switch (backend) {
  'claude' => l10n.agentApiKeyClaudeHint,
  'acp:agy' => l10n.agentApiKeyGeminiHint,
  _ => l10n.agentApiKeyCodexHint,
};

class AgentSignInPage extends ConsumerStatefulWidget {
  const AgentSignInPage({super.key, required this.backendId, this.choose = false});

  static Route<void> route(String backendId, {bool choose = false}) => MaterialPageRoute<void>(
    builder: (_) => AgentSignInPage(backendId: backendId, choose: choose),
  );

  final String backendId;

  /// Opened to start using the agent (from the host sheet): once it can run,
  /// it becomes the chat's agent and the page closes; 「仍然使用」 does so at once.
  final bool choose;

  @override
  ConsumerState<AgentSignInPage> createState() => _AgentSignInPageState();
}

/// What opens under the card.
enum _Flow { none, starting, waiting, onHost, signedIn, failed }

class _AgentSignInPageState extends ConsumerState<AgentSignInPage> {
  static const _pollEvery = Duration(seconds: 2);

  AgentChannel? _channel;
  var _checking = true;
  String? _checkError;

  /// The Host's sign-in for this CLI; null when it has none (most ACP agents:
  /// detection is all there is).
  AgentBackendAuthView? _view;

  var _flow = _Flow.none;

  /// The running login: its id cancels it, and polls follow it.
  Future<AgentBackendAuthView>? _login;
  AgentBackendAuthView? _job;
  String? _problem;
  List<String> _tail = const [];

  /// Going back to the account from a key.
  var _busy = false;
  Timer? _timer;
  Timer? _copiedTimer;
  var _copied = false;

  String get _id => widget.backendId;

  /// The command that signs it in on the Host; an older Host has no status for Claude Code.
  String? get _command => switch (_view?.command) {
    final command? when command.isNotEmpty => command,
    _ => _id == 'claude' ? 'claude login' : null,
  };

  @override
  void initState() {
    super.initState();
    final connection = ref.read(activeConnectionProvider).value;
    if (connection == null) {
      _checking = false;
    } else {
      _channel = connection.client.openAgentChannel();
      unawaited(_check());
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _copiedTimer?.cancel();
    final channel = _channel;
    if (channel != null) unawaited(_release(channel, _running ? _login : null));
    super.dispose();
  }

  bool get _running => _flow == _Flow.starting || _flow == _Flow.waiting;

  /// A login left running keeps the Host refusing new ones until its code expires.
  Future<void> _release(AgentChannel channel, Future<AgentBackendAuthView>? login) async {
    try {
      final id = (await login)?.loginId;
      if (id != null) await channel.cancelBackendLogin(_id, id);
    } on DshException {
      // It had already ended.
    } finally {
      await channel.dispose();
    }
  }

  Future<AgentBackendAuthView?> _status() async {
    try {
      return await _channel!.backendAuthStatus(_id);
    } on DshRemoteException catch (error) {
      if (error.code != 'agent-backends/unsupported') rethrow;
      return null;
    }
  }

  Future<void> _check() async {
    setState(() {
      _checking = true;
      _checkError = null;
    });
    try {
      final view = await _status();
      if (mounted) {
        setState(() {
          _view = view;
          _checking = false;
        });
      }
    } on DshException catch (error) {
      if (mounted) {
        setState(() {
          _checking = false;
          _checkError = error.message;
        });
      }
    }
  }

  /// How the account stands: the Host's answer when it knows, else
  /// detection's, which while a key is on describes the key's route instead.
  String? _auth(AgentBackendInfo backend, {required bool keyActive}) => switch (_view?.auth) {
    'ok' || 'missing' => _view!.auth,
    _ => keyActive ? null : backend.auth,
  };

  void _changed() {
    ref.invalidate(agentApiKeysProvider(_id));
    ref.read(agentBackendsRefreshProvider.notifier).refresh();
  }

  Future<void> _start({bool force = false}) async {
    _timer?.cancel();
    setState(() {
      _flow = _Flow.starting;
      _problem = null;
      _tail = const [];
    });
    final login = _login = _channel!.loginBackend(_id, force: force);
    try {
      _apply(await login);
    } on DshRemoteException catch (error) {
      if (!mounted) return;
      switch (error.code) {
        case 'agent-backends/auth-already-signed-in':
          _signedIn();
        case 'agent-backends/auth-interactive-required':
          setState(() => _flow = _Flow.onHost);
        default:
          _failWith(error);
      }
    } on DshException catch (error) {
      _failWith(error);
    }
  }

  Future<void> _poll() async {
    try {
      _apply(await _channel!.backendAuthStatus(_id, loginId: _job!.loginId));
    } on DshRemoteException catch (error) {
      _failWith(error);
    } on DshException {
      // A dropped link: the channel reconnects on the next poll, the login goes on meanwhile.
      if (mounted) _timer = Timer(_pollEvery, _poll);
    }
  }

  void _apply(AgentBackendAuthView job) {
    if (!mounted || !_running) return;
    final l10n = context.l10n;
    switch (job.state) {
      case 'starting' || 'waiting':
        setState(() {
          _job = job;
          _flow = job.state == 'waiting' ? _Flow.waiting : _Flow.starting;
        });
        _timer = Timer(_pollEvery, _poll);
      case 'completed':
        _signedIn();
      case 'cancelled':
        setState(() => _flow = _Flow.none);
      case _ when job.error == 'auth-output-unsupported':
        // This Codex prints its device prompt differently: sign in on the Host instead.
        setState(() => _flow = _Flow.onHost);
      case 'timed-out':
        _fail(l10n.agentLoginExpired);
      default:
        _fail(l10n.agentLoginFailed, job.tail.isNotEmpty ? job.tail : [?job.error]);
    }
  }

  Future<void> _cancel() async {
    _timer?.cancel();
    final login = _login;
    setState(() => _flow = _Flow.none);
    try {
      final id = (await login)?.loginId;
      if (id != null) await _channel!.cancelBackendLogin(_id, id);
    } on DshException {
      // It had already ended.
    }
  }

  void _signedIn() {
    Feel.finished();
    _changed();
    setState(() => _flow = _Flow.signedIn);
    unawaited(_status().then((view) => mounted ? setState(() => _view = view) : null, onError: (_) {}));
    if (widget.choose) _timer = Timer(const Duration(seconds: 1), _choose);
  }

  void _failWith(DshException error) {
    if (!mounted) return;
    final l10n = context.l10n;
    if (error is DshRemoteException && error.code == 'agent-backends/auth-busy') {
      _fail(l10n.agentLoginBusy);
    } else {
      _fail(l10n.agentLoginFailed, [if (error.message.isNotEmpty) error.message]);
    }
  }

  void _fail(String problem, [List<String> tail = const []]) => setState(() {
    _flow = _Flow.failed;
    _problem = problem;
    _tail = tail;
  });

  /// The account, from a key or not yet signed in: switch to it, then sign it
  /// in when the Host can tell it is not.
  Future<void> _useAccount({required bool keyActive}) async {
    if (keyActive) {
      setState(() => _busy = true);
      try {
        await _channel!.useApiKey(_id, null);
      } on DshException catch (error) {
        if (!mounted) return;
        setState(() => _busy = false);
        ScaffoldMessenger.maybeOf(context)
            ?.showSnackBar(SnackBar(content: Text(context.l10n.agentApiKeySwitchFailed(error.message))));
        return;
      }
      if (!mounted) return;
      _changed();
      setState(() => _busy = false);
      if (_view?.canLogin != true || _view?.auth != 'missing') {
        Feel.finished();
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(context.l10n.agentSignInUsesAccount)));
        if (widget.choose) _choose();
        return;
      }
    }
    if (_view?.canLogin == true) {
      await _start();
    } else {
      Feel.tick();
      setState(() => _flow = _Flow.onHost);
    }
  }

  /// Codex signs the current account out before the new one is in.
  Future<void> _switchAccount(String label) async {
    final l10n = context.l10n;
    final ok = await showAppDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text(l10n.agentSignInSwitchTitle),
        content: Text(l10n.agentSignInSwitchBody(label)),
        actions: [
          TextButton(onPressed: () => Navigator.pop(dialog, false), child: Text(l10n.commonCancel)),
          FilledButton(onPressed: () => Navigator.pop(dialog, true), child: Text(l10n.agentSignInSwitchConfirm)),
        ],
      ),
    );
    if (ok == true && mounted) await _start(force: true);
  }

  Future<void> _openKeys() async {
    await Navigator.of(context).push(AgentApiKeysPage.route(_id));
    if (!mounted || !widget.choose) return;
    final keys = await ref.read(agentApiKeysProvider(_id).future).catchError((_) => null);
    if (mounted && keys?.active != null) _choose();
  }

  void _choose() {
    if (!mounted) return;
    final navigator = Navigator.of(context);
    unawaited(ref.read(agentBackendChoiceProvider.notifier).select(_id));
    navigator.pop();
  }

  void _copyCode() {
    unawaited(Clipboard.setData(ClipboardData(text: _job!.code!)));
    setState(() => _copied = true);
    _copiedTimer?.cancel();
    _copiedTimer = Timer(const Duration(milliseconds: 1500), () => setState(() => _copied = false));
  }

  void _openPage() {
    // The page asks for the code next: have it ready to paste.
    _copyCode();
    unawaited(launchUrl(Uri.parse(_job!.url!), mode: LaunchMode.externalApplication).catchError((_) => false));
  }

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final snapshot = ref.watch(agentBackendsProvider);
    final backend = snapshot.value?.backends.where((b) => b.id == _id).firstOrNull;
    final keysAsync = agentTakesKeys(_id) ? ref.watch(agentApiKeysProvider(_id)) : null;
    final keys = keysAsync?.value;
    final label = backend?.label ?? _id;
    final summary = backend == null || _checking
        ? null
        : agentSignInSummary(l10n, backend, keys: keys, auth: _auth(backend, keyActive: false));
    return AppPage.list(
      title: l10n.agentLoginTitle(label),
      subtitle: summary == null ? null : Text(summary.text),
      children: [
        if (_channel == null)
          const FeatureOffline()
        else if (backend == null)
          snapshot.isLoading
              ? const FeatureLoading()
              : FeatureMessage(icon: AppIcons.unsupported, title: l10n.agentSettingsGone)
        else if (_checking)
          QuietSpinner(label: l10n.agentLoginChecking)
        else if (_checkError case final error?)
          FeatureMessage(
            icon: AppIcons.error,
            title: l10n.agentLoginFailed,
            body: error,
            action: (l10n.commonRetry, () => unawaited(_check())),
          )
        else
          ..._body(context, backend, keys),
      ],
    );
  }

  List<Widget> _body(BuildContext context, AgentBackendInfo backend, AgentApiKeys? keys) {
    final l10n = context.l10n;
    final label = backend.label;
    final view = _view;
    final keyActive = keys?.active != null || (keys == null && backend.apiKey != null);
    final auth = _auth(backend, keyActive: keyActive);
    final accountOk = auth == 'ok';
    final command = _command;
    // agy pastes a code back into its own prompt: only a terminal on the Host will do.
    final terminal = view?.requiresTerminal == true;
    final account = !terminal && (view?.canLogin == true || command != null);
    final idle = !_busy && !_running;
    const gap = SizedBox(height: 24);

    final methods = <Widget>[
      if (account)
        ListPageRow(
          icon: AppIcons.account,
          title: l10n.agentApiKeyUseAccount,
          subtitle: accountOk
              ? l10n.agentApiKeyAccountSignedIn
              : view?.canLogin == true
              ? l10n.agentApiKeyAccountBrowser
              : l10n.agentSignInRunOnHost(command!),
          // A check when new chats use it; 「登录」 when it is known to need one.
          trailing: _busy
              ? const AgentRowSpinner()
              : accountOk
              ? (keyActive ? null : const SelectedMark())
              : keyActive && auth == null
              ? null
              : LoginCapsule(onPressed: idle ? () => unawaited(_useAccount(keyActive: keyActive)) : null),
          chevron: false,
          onTap: idle && (keyActive || !accountOk) ? () => unawaited(_useAccount(keyActive: keyActive)) : null,
        ),
      if (terminal)
        ListPageRow(
          icon: AppIcons.terminal,
          title: l10n.agentSignInTerminal,
          subtitle: accountOk ? l10n.agentApiKeyAccountSignedIn : l10n.agentSignInTerminalOnce,
          // agy on a Gemini key: the key row has the check.
          trailing: accountOk && !keyActive ? const SelectedMark() : null,
        ),
      if (agentTakesKeys(_id))
        ListPageRow(
          icon: AppIcons.apiKey,
          title: _id == 'acp:agy' ? l10n.agentApiKeyUseGemini : l10n.agentApiKeyUse,
          subtitle: keyActive ? agentSignInSummary(l10n, backend, keys: keys).text : agentApiKeyHint(l10n, _id),
          trailing: keyActive ? const SelectedMark() : null,
          chevron: true,
          onTap: idle ? () => unawaited(_openKeys()) : null,
        ),
      // No sign-in the Host runs: what detection could tell.
      if (!account && !terminal && !agentTakesKeys(_id))
        ListPageRow(
          icon: accountOk ? AppIcons.success : AppIcons.info,
          iconColor: accountOk ? Theme.of(context).colorScheme.primary : null,
          title: switch (auth) {
            'ok' => l10n.agentApiKeyAccountSignedIn,
            'missing' => l10n.agentSignInMissing,
            _ => l10n.agentSignInUnknown,
          },
          subtitle: auth == 'missing' ? backend.hint ?? l10n.agentBackendLoginHint(label) : null,
          titleMaxLines: 2,
          subtitleMaxLines: 4,
        ),
    ];

    final switchable = accountOk && !terminal && (view?.canLogin == true || command != null);
    return [
      ListPageCard(title: l10n.agentSignInMethods, children: methods),
      if (agentTakesKeys(_id)) FeatureNote(l10n.agentApiKeyNewChatsOnly),
      if (switchable) ...[
        gap,
        ListPageCard(
          children: [
            ListPageRow(
              icon: AppIcons.swap,
              title: l10n.agentSignInSwitchAccount,
              subtitle: view?.canLogin == true ? l10n.agentSignInSwitchCodex : l10n.agentSignInRunOnHost(command!),
              chevron: false,
              onTap: !idle
                  ? null
                  : view?.canLogin == true
                  ? () => unawaited(_switchAccount(label))
                  : () => setState(() => _flow = _Flow.onHost),
            ),
          ],
        ),
      ],
      SmoothSize(
        duration: AppMotion.of(context, AppMotion.standard),
        curve: AppMotion.std,
        alignment: Alignment.topCenter,
        child: AnimatedSwitcher(
          duration: AppMotion.of(context, AppMotion.quick),
          layoutBuilder: (current, previous) =>
              Stack(alignment: Alignment.topCenter, children: [...previous, ?current]),
          child: KeyedSubtree(
            key: ValueKey(terminal ? _Flow.onHost : _flow),
            child: switch (terminal ? _Flow.onHost : _flow) {
              _Flow.none => const SizedBox(width: double.infinity),
              final flow => Padding(
                padding: const EdgeInsets.only(top: 16),
                child: ListPageCard(
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
                      child: _flowBody(context, flow, label, terminal, accountOk),
                    ),
                  ],
                ),
              ),
            },
          ),
        ),
      ),
      if (widget.choose)
        Padding(
          padding: const EdgeInsets.only(top: 24),
          child: Center(
            child: TextButton(onPressed: _choose, child: Text(l10n.agentBackendUseAnyway)),
          ),
        ),
    ];
  }

  Widget _flowBody(BuildContext context, _Flow flow, String label, bool terminal, bool accountOk) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final message = theme.textTheme.bodyMedium?.copyWith(color: scheme.onSurfaceVariant);
    Widget actions(List<Widget> children) => Padding(
      padding: const EdgeInsets.only(top: 14),
      child: Row(mainAxisAlignment: MainAxisAlignment.end, spacing: 8, children: children),
    );
    final cancel = TextButton(onPressed: () => unawaited(_cancel()), child: Text(l10n.commonCancel));
    return switch (flow) {
      _Flow.none => const SizedBox.shrink(),
      _Flow.starting => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const AgentRowSpinner(),
              const SizedBox(width: 12),
              Expanded(child: Text(l10n.agentLoginStarting, style: message)),
            ],
          ),
          actions([cancel]),
        ],
      ),
      _Flow.waiting => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              const AnimatedStatusDot(tone: StatusTone.busy, size: 7),
              const SizedBox(width: 10),
              Expanded(child: Text(l10n.agentLoginEnterCode, style: message)),
            ],
          ),
          const SizedBox(height: 18),
          Center(
            child: _CodePill(
              code: _job!.code!,
              copied: _copied,
              onTap: () {
                Feel.tick();
                _copyCode();
              },
            ),
          ),
          const SizedBox(height: 8),
          Text(
            _copied ? l10n.commonCopied : l10n.agentLoginTapToCopy,
            textAlign: TextAlign.center,
            style: theme.textTheme.labelSmall?.copyWith(color: _copied ? scheme.primary : colors.textTertiary),
          ),
          actions([
            cancel,
            FilledButton.icon(
              onPressed: _openPage,
              icon: const Icon(AppIcons.openExternal, size: 18),
              label: Text(l10n.agentLoginOpenPage),
            ),
          ]),
        ],
      ),
      _Flow.onHost => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            terminal
                ? l10n.agentSignInTerminalHint(label)
                : accountOk
                ? l10n.agentSignInSwitchOnHost
                : l10n.agentLoginOnHost(label),
            style: message,
          ),
          if (_command case final command?) ...[const SizedBox(height: 14), AgentCommandBox(command: command)],
        ],
      ),
      _Flow.signedIn => Row(
        children: [
          Icon(AppIcons.success, size: 20, color: scheme.primary),
          const SizedBox(width: 10),
          Expanded(
            child: Text(l10n.agentLoginSignedIn(label), style: message?.copyWith(color: scheme.onSurface)),
          ),
        ],
      ),
      _Flow.failed => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(AppIcons.error, size: 20, color: colors.danger),
              const SizedBox(width: 10),
              Expanded(
                child: Text(_problem!, style: message?.copyWith(color: scheme.onSurface)),
              ),
            ],
          ),
          if (_tail.isNotEmpty) _TailBlock(lines: _tail),
          actions([
            TextButton(onPressed: () => setState(() => _flow = _Flow.none), child: Text(l10n.commonClose)),
            if (_view?.canLogin == true)
              FilledButton(onPressed: () => unawaited(_start()), child: Text(l10n.commonRetry)),
          ]),
        ],
      ),
    };
  }
}

/// A row's quiet spinner, where its check or menu goes while it works.
class AgentRowSpinner extends StatelessWidget {
  const AgentRowSpinner({super.key});

  @override
  Widget build(BuildContext context) => SizedBox.square(
    dimension: 18,
    child: CircularProgressIndicator(strokeWidth: 2, color: DshColors.of(context).textTertiary),
  );
}

/// A failed sign-in's last lines from the Host, folded away under 「详细信息」.
class _TailBlock extends StatefulWidget {
  const _TailBlock({required this.lines});

  final List<String> lines;

  @override
  State<_TailBlock> createState() => _TailBlockState();
}

class _TailBlockState extends State<_TailBlock> {
  var _open = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 6, left: 30 - 6),
          child: TextButton.icon(
            style: TextButton.styleFrom(
              foregroundColor: colors.textTertiary,
              padding: const EdgeInsets.symmetric(horizontal: 6),
              minimumSize: const Size(0, 32),
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              visualDensity: VisualDensity.compact,
              textStyle: theme.textTheme.bodySmall,
            ),
            iconAlignment: IconAlignment.end,
            onPressed: () => setState(() => _open = !_open),
            icon: AnimatedRotation(
              turns: _open ? 0.5 : 0,
              duration: AppMotion.of(context, AppMotion.collapse),
              curve: AppMotion.collapseCurve,
              child: const Icon(AppIcons.expand, size: 16),
            ),
            label: Text(context.l10n.agentSignInDetails),
          ),
        ),
        ExpandReveal(
          open: _open,
          child: Padding(
            padding: const EdgeInsets.only(top: 6),
            child: DecoratedBox(
              decoration: ShapeDecoration(
                color: theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.6),
                shape: AppShape.card,
              ),
              child: SizedBox(
                width: double.infinity,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
                  child: SelectableText(widget.lines.join('\n'), style: AppType.monoSmall(color: colors.textTertiary)),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

/// The one-time code, large enough to read across to another screen.
class _CodePill extends StatelessWidget {
  const _CodePill({required this.code, required this.copied, required this.onTap});

  final String code;
  final bool copied;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: scheme.surfaceContainerHighest.withValues(alpha: 0.6),
      shape: const StadiumBorder(),
      child: InkWell(
        customBorder: const StadiumBorder(),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(24, 12, 18, 12),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Text(
                    code,
                    style: AppType.mono(
                      size: 26,
                      weight: FontWeight.w600,
                      color: scheme.onSurface,
                      height: 1.2,
                    ).copyWith(letterSpacing: 2),
                  ),
                ),
              ),
              const SizedBox(width: 12),
              Icon(
                copied ? AppIcons.done : AppIcons.copy,
                size: 18,
                color: copied ? scheme.primary : DshColors.of(context).textTertiary,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// A Host-side command in a copyable mono box.
class AgentCommandBox extends StatelessWidget {
  const AgentCommandBox({super.key, required this.command});

  final String command;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Material(
      color: scheme.surfaceContainerHighest.withValues(alpha: 0.6),
      shape: AppShape.card,
      child: InkWell(
        customBorder: AppShape.card,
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
