// 「用 API Key」: Claude Code or Codex runs on a key (official, or a compatible
// vendor's endpoint) instead of an account. The Host keeps the key; nothing
// here stores it, and after saving only its last characters come back.

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/material.dart';

import '../../l10n/l10n.dart';
import '../../state/providers_state.dart' show normalizeProviderKey;
import '../common/capsule_chip.dart';
import '../common/field_paste.dart';
import '../providers/provider_widgets.dart' show FormFieldBlock, FormSmallButton;
import '../theme/app_icons.dart';
import '../theme/theme.dart';

/// Where a key can point. Base URLs and models are the ones each vendor's own
/// Claude Code / Codex guide sets; [name] is how the Host lists the key.
typedef _Preset = ({String name, String baseUrl, String model});

const _claudeOfficial = (name: 'Anthropic', baseUrl: 'https://api.anthropic.com', model: '');
const _claudeVendors = <_Preset>[
  (name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash[1m]'),
  (name: 'Kimi', baseUrl: 'https://api.moonshot.cn/anthropic', model: 'kimi-k3[1m]'),
  (name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/anthropic', model: 'glm-5.4[1m]'),
];
// Codex only speaks the Responses API, which few relays serve.
const _codexOfficial = (name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: '');

class AgentApiKeyForm extends StatefulWidget {
  const AgentApiKeyForm({
    super.key,
    required this.channel,
    required this.backend,
    required this.saved,
    required this.onSaved,
    required this.onBack,
  });

  final AgentChannel channel;

  /// `claude` or `codex`.
  final String backend;

  /// What the Host already has: a key saved under the same name is replaced.
  final AgentApiKeys saved;
  final ValueChanged<AgentApiKeys> onSaved;
  final VoidCallback onBack;

  @override
  State<AgentApiKeyForm> createState() => _AgentApiKeyFormState();
}

class _AgentApiKeyFormState extends State<AgentApiKeyForm> with FieldPaste {
  late final _official = widget.backend == 'claude' ? _claudeOfficial : _codexOfficial;
  late final _vendors = widget.backend == 'claude' ? _claudeVendors : const <_Preset>[];

  /// Null: 自定义.
  _Preset? _preset;
  final _url = TextEditingController();
  final _key = TextEditingController();
  final _model = TextEditingController();
  var _obscure = true;
  var _saving = false;
  String? _urlError;
  String? _keyError;
  String? _error;

  @override
  void initState() {
    super.initState();
    _fill(_official);
  }

  @override
  void dispose() {
    _url.dispose();
    _key.dispose();
    _model.dispose();
    super.dispose();
  }

  void _fill(_Preset? preset) {
    _preset = preset;
    _url.text = preset?.baseUrl ?? '';
    _model.text = preset?.model ?? '';
    _urlError = null;
    _error = null;
  }

  void _pick(_Preset? preset) {
    if (!_saving) setState(() => _fill(preset));
  }

  /// A custom endpoint is listed under its host.
  String get _name => switch (_preset?.name ?? Uri.tryParse(_url.text.trim())?.host) {
    final name? when name.isNotEmpty => name,
    _ => _url.text.trim(),
  };

  Future<void> _paste() async {
    final text = normalizeProviderKey(await readClipboard(say: (message) => setState(() => _keyError = message)) ?? '');
    if (text.isEmpty || !mounted) return;
    _key.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
    setState(() => _keyError = null);
  }

  Future<void> _save() async {
    final l10n = context.l10n;
    final key = normalizeProviderKey(_key.text);
    final url = _url.text.trim();
    final model = _model.text.trim();
    setState(() {
      _keyError = key.isEmpty ? l10n.agentApiKeyMissing : null;
      _urlError = url.isEmpty ? l10n.agentApiKeyUrlInvalid : null;
      _error = null;
    });
    if (key.isEmpty || url.isEmpty) return;
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() => _saving = true);
    try {
      final saved = await widget.channel.saveApiKey(
        widget.backend,
        name: _name,
        baseUrl: url,
        key: key,
        model: model.isEmpty ? null : model,
      );
      widget.onSaved(saved);
    } on DshException catch (error) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        switch (error) {
          case DshRemoteException(code: 'agent-backends/api-key-url-invalid'):
            _urlError = l10n.agentApiKeyUrlInvalid;
          case DshRemoteException(code: 'agent-backends/api-key-invalid'):
            _keyError = l10n.agentApiKeyInvalid;
          default:
            _error = l10n.agentApiKeySaveFailed(error.message);
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = context.l10n;
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final custom = _preset == null;
    final replaces = widget.saved.keys.where((key) => key.name == _name && key.keyTail != null).firstOrNull;
    final mono = AppType.mono(size: 15, color: custom ? scheme.onSurface : scheme.onSurfaceVariant, height: 1.4);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        FormFieldBlock(
          label: l10n.agentApiKeyProvider,
          child: Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              CapsuleChoiceChip(
                label: l10n.agentApiKeyOfficial,
                selected: _preset == _official,
                onSelected: () => _pick(_official),
              ),
              for (final vendor in _vendors)
                CapsuleChoiceChip(label: vendor.name, selected: _preset == vendor, onSelected: () => _pick(vendor)),
              CapsuleChoiceChip(label: l10n.agentApiKeyCustom, selected: custom, onSelected: () => _pick(null)),
            ],
          ),
        ),
        FormFieldBlock(
          label: 'Base URL',
          error: _urlError,
          helper: custom
              ? (widget.backend == 'codex' ? l10n.agentApiKeyCustomCodexHint : l10n.agentApiKeyCustomClaudeHint)
              : null,
          child: TextField(
            controller: _url,
            readOnly: !custom,
            enabled: !_saving,
            style: mono,
            autocorrect: false,
            enableSuggestions: false,
            keyboardType: TextInputType.url,
            textInputAction: TextInputAction.next,
            onChanged: (_) => setState(() => _urlError = null),
            decoration: InputDecoration(
              hintText: widget.backend == 'codex' ? 'https://api.example.com/v1' : 'https://api.example.com',
              error: _urlError == null ? null : const SizedBox.shrink(),
            ),
          ),
        ),
        FormFieldBlock(
          label: 'API Key',
          error: _keyError,
          helper: replaces == null ? l10n.agentApiKeyStaysOnHost : l10n.agentApiKeyReplaces('…${replaces.keyTail}'),
          trailing: FormSmallButton(label: l10n.commonPaste, onPressed: _saving ? null : () => unawaited(_paste())),
          child: TextField(
            controller: _key,
            enabled: !_saving,
            obscureText: _obscure,
            obscuringCharacter: '•',
            autocorrect: false,
            enableSuggestions: false,
            enableIMEPersonalizedLearning: false,
            keyboardType: TextInputType.visiblePassword,
            onChanged: (_) {
              if (_keyError != null) setState(() => _keyError = null);
            },
            decoration: InputDecoration(
              hintText: 'sk-…',
              error: _keyError == null ? null : const SizedBox.shrink(),
              suffixIcon: IconButton(
                tooltip: _obscure ? l10n.engineFieldShow : l10n.commonHide,
                icon: Icon(_obscure ? AppIcons.showSecret : AppIcons.hideSecret, size: 20),
                onPressed: () => setState(() => _obscure = !_obscure),
              ),
            ),
          ),
        ),
        FormFieldBlock(
          label: l10n.agentApiKeyModel,
          helper: l10n.agentApiKeyModelHint,
          child: TextField(
            controller: _model,
            enabled: !_saving,
            style: AppType.mono(size: 15, color: scheme.onSurface, height: 1.4),
            autocorrect: false,
            enableSuggestions: false,
            onSubmitted: (_) {
              if (!_saving) unawaited(_save());
            },
            decoration: const InputDecoration(hintText: '—'),
          ),
        ),
        if (_error case final error?)
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
            child: Semantics(
              liveRegion: true,
              child: Text(error, style: theme.textTheme.bodySmall?.copyWith(color: colors.danger)),
            ),
          ),
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.end,
            spacing: 8,
            children: [
              TextButton(onPressed: _saving ? null : widget.onBack, child: Text(l10n.commonBack)),
              FilledButton(
                onPressed: _saving ? null : _save,
                child: Text(_saving ? l10n.agentApiKeySaving : l10n.commonSave),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
