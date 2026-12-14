import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../feel/feel.dart';
import '../../l10n/l10n.dart';
import '../../state/agent_backend_state.dart';
import '../bots/bot_sheets.dart' show confirmDelete;
import '../common/app_sheet.dart';
import '../common/sheet_title_bar.dart';
import '../common/smooth_size.dart';
import '../common/status_chip.dart';
import '../settings/settings_widgets.dart';
import '../theme/app_icons.dart';
import '../theme/theme.dart';
import 'agent_api_key_form.dart';

/// Signs [backend]'s CLI in on the Host, or sets it up on an API key. True
/// when the caller should go on with it: it is signed in, runs on a key, or
/// the user chose 「仍然使用」 ([offerUse]).
Future<bool?> showAgentLogin(
  BuildContext context, {
  required DshClient client,
  required AgentBackendInfo backend,
  bool offerUse = false,
}) => showAppSheet<bool>(
  context,
  // The API key form needs room above the keyboard.
  isScrollControlled: true,
  builder: (_) => AgentLoginSheet(client: client, backend: backend, offerUse: offerUse),
);

enum _Step { checking, choose, apiKey, switched, signedIn, onHost, ready, starting, waiting, failed }

/// Claude Code and Codex first offer a choice: the account, or an API key.
/// Codex's account signs in with a device code shown here; Claude Code and
/// agy only on the Host, so the sheet gives the command to run there.
class AgentLoginSheet extends ConsumerStatefulWidget {
  const AgentLoginSheet({super.key, required this.client, required this.backend, this.offerUse = false});

  final DshClient client;
  final AgentBackendInfo backend;
  final bool offerUse;

  @override
  ConsumerState<AgentLoginSheet> createState() => _AgentLoginSheetState();
}

class _AgentLoginSheetState extends ConsumerState<AgentLoginSheet> {
  static const _pollEvery = Duration(seconds: 2);

  late final _channel = widget.client.openAgentChannel();
  var _step = _Step.checking;

  /// The Host's latest answer: the command, and while waiting the link and code.
  AgentBackendAuthView? _view;

  /// The backend's saved API keys; null until loaded, or for a backend without them.
  AgentApiKeys? _keys;

  /// A switch or removal under way on the choice step, and how the last one failed.
  var _busy = false;
  String? _choiceError;

  /// The reply that started the current login; its id cancels it.
  Future<AgentBackendAuthView>? _login;
  String? _problem;
  String? _detail;
  Timer? _timer;
  Timer? _copiedTimer;
  var _copied = false;

  String get _id => widget.backend.id;
  bool get _takesKeys => _id == 'claude' || _id == 'codex';

  /// How the account stands; Claude Code's only from detection (the Host has no sign-in op for it).
  String? get _accountAuth => _view?.auth ?? widget.backend.auth;

  @override
  void initState() {
    super.initState();
    unawaited(_takesKeys ? _loadChoices() : _check());
  }

  @override
  void dispose() {
    _timer?.cancel();
    _copiedTimer?.cancel();
    unawaited(_release(_step == _Step.starting || _step == _Step.waiting ? _login : null));
    super.dispose();
  }

  /// A login left running keeps the Host refusing new ones until its code expires.
  Future<void> _release(Future<AgentBackendAuthView>? login) async {
    try {
      final id = (await login)?.loginId;
      if (id != null) await _channel.cancelBackendLogin(_id, id);
    } on DshException {
      // It had already ended.
    } finally {
      await _channel.dispose();
    }
  }

  /// The Host signs in only Codex and agy; the rest go by what detection found (null).
  Future<AgentBackendAuthView?> _status() async {
    try {
      return await _channel.backendAuthStatus(_id);
    } on DshRemoteException catch (error) {
      if (error.code != 'agent-backends/unsupported') rethrow;
      return null;
    }
  }

  Future<void> _loadChoices() async {
    try {
      final keys = await _channel.apiKeys(_id);
      final view = await _status();
      if (!mounted) return;
      setState(() {
        _keys = keys;
        _view = view;
        _step = _Step.choose;
      });
    } on DshRemoteException catch (error) {
      // A Host from before API keys: the account sign-in only.
      if (error.code == 'agent-backends/unknown-op') return _check();
      _failWith(error);
    } on DshException catch (error) {
      _failWith(error);
    }
  }

  Future<void> _check() async {
    AgentBackendAuthView? view;
    try {
      view = await _status();
    } on DshException catch (error) {
      _failWith(error);
      return;
    }
    if (!mounted) return;
    final auth = view?.auth ?? widget.backend.auth;
    if (auth == 'ok' && widget.backend.signInMissing) ref.read(agentBackendsRefreshProvider.notifier).refresh();
    setState(() {
      _view = view;
      _step = auth == 'ok'
          ? _Step.signedIn
          : view?.canLogin == true
          ? _Step.ready
          : _Step.onHost;
    });
  }

  Future<void> _start() async {
    setState(() => _step = _Step.starting);
    final login = _login = _channel.loginBackend(_id);
    try {
      _apply(await login);
    } on DshRemoteException catch (error) {
      if (!mounted) return;
      switch (error.code) {
        case 'agent-backends/auth-already-signed-in':
          _signedIn();
        case 'agent-backends/auth-interactive-required':
          setState(() => _step = _Step.onHost);
        default:
          _failWith(error);
      }
    } on DshException catch (error) {
      _failWith(error);
    }
  }

  Future<void> _poll() async {
    try {
      _apply(await _channel.backendAuthStatus(_id, loginId: _view!.loginId));
    } on DshRemoteException catch (error) {
      _failWith(error);
    } on DshException {
      // A dropped link: the channel reconnects on the next poll, the login goes on meanwhile.
      if (mounted) _timer = Timer(_pollEvery, _poll);
    }
  }

  void _apply(AgentBackendAuthView view) {
    if (!mounted) return;
    final l10n = context.l10n;
    switch (view.state) {
      case 'starting' || 'waiting':
        setState(() {
          _view = view;
          _step = view.state == 'waiting' ? _Step.waiting : _Step.starting;
        });
        _timer = Timer(_pollEvery, _poll);
      case 'completed':
        _signedIn();
      case _ when view.error == 'auth-output-unsupported':
        // This Codex prints its device prompt differently: sign in on the Host instead.
        setState(() {
          _view = view;
          _step = _Step.onHost;
        });
      case 'timed-out':
        _fail(l10n.agentLoginExpired);
      default:
        _fail(l10n.agentLoginFailed, view.error);
    }
  }

  /// A switch or removal from the choice step; a failure stays on that step.
  Future<AgentApiKeys?> _change(Future<AgentApiKeys> Function() change) async {
    setState(() {
      _busy = true;
      _choiceError = null;
    });
    try {
      final keys = await change();
      if (!mounted) return null;
      ref.read(agentBackendsRefreshProvider.notifier).refresh();
      setState(() {
        _keys = keys;
        _busy = false;
      });
      return keys;
    } on DshException catch (error) {
      if (mounted) {
        setState(() {
          _busy = false;
          _choiceError = context.l10n.agentApiKeySwitchFailed(error.message);
        });
      }
      return null;
    }
  }

  /// New sessions go back to the account: its own sign-in flow follows.
  Future<void> _useAccount() async {
    if (_keys?.active != null && await _change(() => _channel.useApiKey(_id, null)) == null) return;
    if (!mounted) return;
    setState(() => _step = _Step.checking);
    await _check();
  }

  Future<void> _useKey(AgentApiKey key) async {
    if (key.id != _keys?.active && await _change(() => _channel.useApiKey(_id, key.id)) == null) return;
    if (mounted) _switched();
  }

  Future<void> _remove(AgentApiKey key) async {
    final l10n = context.l10n;
    final sure = await confirmDelete(
      context,
      title: l10n.agentApiKeyRemoveTitle(key.name),
      body: l10n.agentApiKeyRemoveBody,
    );
    if (!sure || !mounted) return;
    if (await _change(() => _channel.removeApiKey(_id, key.id)) != null) Feel.thud();
  }

  void _saved(AgentApiKeys keys) {
    _keys = keys;
    ref.read(agentBackendsRefreshProvider.notifier).refresh();
    _switched();
  }

  void _switched() {
    Feel.finished();
    setState(() => _step = _Step.switched);
    _timer = Timer(const Duration(milliseconds: 1200), () => Navigator.of(context).pop(true));
  }

  void _signedIn() {
    Feel.finished();
    ref.read(agentBackendsRefreshProvider.notifier).refresh();
    setState(() => _step = _Step.signedIn);
    _timer = Timer(const Duration(seconds: 1), () => Navigator.of(context).pop(true));
  }

  void _failWith(DshException error) {
    if (!mounted) return;
    final l10n = context.l10n;
    if (error is DshRemoteException && error.code == 'agent-backends/auth-busy') {
      _fail(l10n.agentLoginBusy);
    } else {
      _fail(l10n.agentLoginFailed, error.message);
    }
  }

  void _fail(String problem, [String? detail]) => setState(() {
    _step = _Step.failed;
    _problem = problem;
    _detail = detail == null || detail.isEmpty ? null : detail;
  });

  void _markCopied() {
    unawaited(Clipboard.setData(ClipboardData(text: _view!.code!)));
    setState(() => _copied = true);
    _copiedTimer?.cancel();
    _copiedTimer = Timer(const Duration(milliseconds: 1500), () => setState(() => _copied = false));
  }

  void _openPage() {
    // The page asks for the code next: have it ready to paste.
    _markCopied();
    unawaited(launchUrl(Uri.parse(_view!.url!), mode: LaunchMode.externalApplication).catchError((_) => false));
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      top: false,
      child: SingleChildScrollView(
        padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SheetTitleBar(context.l10n.agentLoginTitle(widget.backend.label)),
            Padding(
              padding: const EdgeInsets.fromLTRB(kSheetGutter, 0, kSheetGutter, 12),
              child: SmoothSize(
                duration: AppMotion.of(context, AppMotion.standard),
                curve: AppMotion.std,
                alignment: Alignment.topCenter,
                child: AnimatedSwitcher(
                  duration: AppMotion.of(context, AppMotion.quick),
                  layoutBuilder: (current, previous) =>
                      Stack(alignment: Alignment.topCenter, children: [...previous, ?current]),
                  child: KeyedSubtree(key: ValueKey(_step), child: _body(context)),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _body(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final name = widget.backend.label;
    final message = theme.textTheme.bodyMedium?.copyWith(color: scheme.onSurfaceVariant);
    void close([bool? result]) => Navigator.of(context).pop(result);

    Widget column(List<Widget> children, List<Widget> actions) => Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        ...children,
        if (actions.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 18),
            child: Row(mainAxisAlignment: MainAxisAlignment.end, spacing: 8, children: actions),
          ),
      ],
    );

    Widget pending(String text) => Row(
      children: [
        const SizedBox.square(dimension: 16, child: CircularProgressIndicator.adaptive(strokeWidth: 2)),
        const SizedBox(width: 12),
        Expanded(child: Text(text, style: message)),
      ],
    );

    final cancel = TextButton(onPressed: close, child: Text(l10n.commonCancel));
    final useAnyway = TextButton(onPressed: () => close(true), child: Text(l10n.agentBackendUseAnyway));
    // Back to the choice between the account and an API key, once it was shown.
    final back = _keys == null
        ? null
        : TextButton(onPressed: () => setState(() => _step = _Step.choose), child: Text(l10n.commonBack));
    Widget done(String text) => column(
      [
        Row(
          children: [
            Icon(AppIcons.success, size: 20, color: scheme.primary),
            const SizedBox(width: 10),
            Expanded(
              child: Text(text, style: theme.textTheme.bodyMedium?.copyWith(color: scheme.onSurface)),
            ),
          ],
        ),
      ],
      [TextButton(onPressed: () => close(true), child: Text(l10n.commonDone))],
    );

    switch (_step) {
      case _Step.checking:
        return column([pending(l10n.agentLoginChecking)], const []);
      case _Step.choose:
        final keys = _keys!;
        final current = keys.current;
        final accountOk = _accountAuth == 'ok';
        final check = Icon(AppIcons.selected, size: 20, color: scheme.primary);
        final note = _choiceError ?? l10n.agentApiKeyNewChatsOnly;
        return column(
          [
            Text(
              current != null
                  ? l10n.agentApiKeyInUse([if (current.keyTail case final tail?) '…$tail', current.name].join(' · '))
                  : accountOk
                  ? l10n.agentApiKeyAccountInUse
                  : l10n.agentApiKeyChoose(name),
              style: message,
            ),
            const SizedBox(height: 14),
            SheetGroup(
              margin: EdgeInsets.zero,
              children: [
                SettingsTile(
                  icon: AppIcons.account,
                  tinted: false,
                  title: l10n.agentApiKeyUseAccount,
                  subtitle: accountOk
                      ? l10n.agentApiKeyAccountSignedIn
                      : _id == 'claude'
                      ? l10n.agentApiKeyAccountOnHost
                      : l10n.agentApiKeyAccountBrowser,
                  trailing: current == null && accountOk ? check : null,
                  onTap: _busy ? null : _useAccount,
                ),
                for (final key in keys.keys)
                  SettingsTile(
                    icon: AppIcons.apiKey,
                    tinted: false,
                    title: key.name,
                    subtitle: ['API Key${key.keyTail == null ? '' : ' …${key.keyTail}'}', ?key.model].join(' · '),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (key.id == keys.active) check,
                        IconButton(
                          tooltip: l10n.commonDelete,
                          icon: Icon(AppIcons.delete, size: 18, color: colors.textTertiary),
                          onPressed: _busy ? null : () => _remove(key),
                        ),
                      ],
                    ),
                    onTap: _busy ? null : () => _useKey(key),
                  ),
                SettingsTile(
                  icon: keys.keys.isEmpty ? AppIcons.apiKey : AppIcons.add,
                  tinted: false,
                  title: keys.keys.isEmpty ? l10n.agentApiKeyUse : l10n.agentApiKeyAdd,
                  subtitle: _id == 'claude' ? l10n.agentApiKeyClaudeHint : l10n.agentApiKeyCodexHint,
                  onTap: _busy ? null : () => setState(() => _step = _Step.apiKey),
                ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 10, 4, 0),
              child: Semantics(
                liveRegion: _choiceError != null,
                child: Text(
                  note,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: _choiceError != null ? colors.danger : colors.textTertiary,
                  ),
                ),
              ),
            ),
          ],
          [if (widget.offerUse) useAnyway, TextButton(onPressed: close, child: Text(l10n.commonClose))],
        );
      case _Step.apiKey:
        return AgentApiKeyForm(
          channel: _channel,
          backend: _id,
          saved: _keys!,
          onSaved: _saved,
          onBack: () => setState(() => _step = _Step.choose),
        );
      case _Step.switched:
        return done(l10n.agentApiKeySwitched(_keys?.current?.name ?? name));
      case _Step.starting:
        return column([pending(l10n.agentLoginStarting)], [cancel]);
      case _Step.signedIn:
        return done(l10n.agentLoginSignedIn(name));
      case _Step.ready:
        return column(
          [Text(l10n.agentLoginBrowserHint(name), style: message)],
          [
            if (back != null) back else if (widget.offerUse) useAnyway,
            FilledButton(onPressed: _start, child: Text(l10n.agentLoginWithBrowser)),
          ],
        );
      case _Step.waiting:
        return column(
          [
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
                code: _view!.code!,
                copied: _copied,
                onTap: () {
                  Feel.tick();
                  _markCopied();
                },
              ),
            ),
            const SizedBox(height: 8),
            Text(
              _copied ? l10n.commonCopied : l10n.agentLoginTapToCopy,
              textAlign: TextAlign.center,
              style: theme.textTheme.labelSmall?.copyWith(color: _copied ? scheme.primary : colors.textTertiary),
            ),
          ],
          [
            cancel,
            FilledButton.icon(
              onPressed: _openPage,
              icon: const Icon(AppIcons.openExternal, size: 18),
              label: Text(l10n.agentLoginOpenPage),
            ),
          ],
        );
      case _Step.onHost:
        // The Host's sign-in op has no Claude entry; Claude signs in through a
        // browser callback on the Host itself.
        final command = _view?.command ?? (_id == 'claude' ? 'claude login' : null);
        final text = command != null
            ? l10n.agentLoginOnHost(name)
            : widget.backend.signInMissing
            ? l10n.agentBackendLoginHint(name)
            // Most ACP agents say nothing about their sign-in until a session asks.
            : l10n.agentLoginUnknown(name);
        return column(
          [
            Text(text, style: message),
            if (command != null) ...[const SizedBox(height: 14), AgentCommandBox(command: command)],
          ],
          [
            back ?? TextButton(onPressed: close, child: Text(widget.offerUse ? l10n.commonCancel : l10n.commonClose)),
            if (widget.offerUse && back == null)
              FilledButton(onPressed: () => close(true), child: Text(l10n.agentBackendUseAnyway)),
          ],
        );
      case _Step.failed:
        return column(
          [
            Text(_problem!, style: theme.textTheme.bodyMedium?.copyWith(color: scheme.onSurface)),
            if (_detail case final detail?) ...[
              const SizedBox(height: 6),
              Text(detail, style: AppType.monoSmall(color: colors.textTertiary)),
            ],
          ],
          [
            cancel,
            // A failed first look retries the look; a failed login starts a new one.
            FilledButton(
              onPressed: _view == null || (_takesKeys && _keys == null)
                  ? () {
                      setState(() => _step = _Step.checking);
                      unawaited(_takesKeys && _keys == null ? _loadChoices() : _check());
                    }
                  : _start,
              child: Text(l10n.commonRetry),
            ),
          ],
        );
    }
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
