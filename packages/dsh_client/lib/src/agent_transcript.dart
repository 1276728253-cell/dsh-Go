/// Folds an external agent session's events (dsh-TUI's `AgentEvent`
/// vocabulary, as the bridge relays them) into the same [ChatItem]s a DSH
/// session renders as, plus the asks that wait on the person.
///
/// Feed the attach snapshot to [AgentTranscript.reset] and every later batch
/// to [AgentTranscript.apply]. Durable facts (`user.message`,
/// `assistant.message`, `tool.call` / `tool.result`) replace the streamed
/// draft of the same attempt, so a replay and the live stream converge.
library;

import 'json.dart';
import 'models.dart';
import 'transcript.dart';

/// A permission the backend is waiting on.
class AgentPermissionAsk {
  const AgentPermissionAsk({
    required this.requestId,
    required this.toolName,
    required this.options,
    this.callId,
    this.title,
    this.description,
    this.command,
  });

  factory AgentPermissionAsk.fromJson(JsonMap json) => AgentPermissionAsk(
    requestId: asString(json['requestId']) ?? '',
    toolName: asString(json['displayName']) ?? asString(json['toolName']) ?? '',
    callId: asString(json['callId']),
    title: asString(json['title']),
    description: asString(json['description']) ?? asString(json['reason']),
    command: asString(json['command']),
    options: [
      for (final option in asListOrEmpty(json['options']).map(asMapOrEmpty))
        (
          id: asString(option['id']) ?? '',
          kind: asString(option['kind']) ?? 'reject',
          label: asString(option['label']),
        ),
    ],
  );

  final String requestId;
  final String toolName;
  final String? callId;
  final String? title;
  final String? description;

  /// One line of what would run (a command, a file, a URL).
  final String? command;

  /// The backend's own choices: `kind` is `allow-once` / `allow-always` / `reject`.
  final List<({String id, String kind, String? label})> options;
}

/// A structured question the backend is waiting on.
class AgentQuestionAsk {
  const AgentQuestionAsk({required this.requestId, required this.questions});

  factory AgentQuestionAsk.fromJson(JsonMap json) => AgentQuestionAsk(
    requestId: asString(json['requestId']) ?? '',
    questions: [
      for (final question in asListOrEmpty(json['questions']).map(asMapOrEmpty))
        (
          text: asString(question['question']) ?? '',
          options: [
            for (final option in asListOrEmpty(question['options']).map(asMapOrEmpty)) asString(option['label']) ?? '',
          ],
          multiSelect: asBool(question['multiSelect']) ?? false,
        ),
    ],
  );

  final String requestId;
  final List<({String text, List<String> options, bool multiSelect})> questions;
}

class AgentTranscript {
  final _order = <String>[];
  final _items = <String, ChatItem>{};
  final _attemptRow = <String, String>{};
  final _toolRow = <String, String>{};
  final _permissions = <String, AgentPermissionAsk>{};
  final _questions = <String, AgentQuestionAsk>{};
  final _userIds = <String>{};
  var _noticeSeq = 0;

  /// `idle` / `running` / `requires-action` / `disposed`.
  String status = 'idle';
  String? model;
  String? title;
  String? mode;
  List<({String content, String status})> todos = const [];
  int? contextUsed;
  int? contextMax;

  List<ChatItem> get items => [for (final key in _order) _items[key]!];
  List<AgentPermissionAsk> get permissions => _permissions.values.toList(growable: false);
  List<AgentQuestionAsk> get questions => _questions.values.toList(growable: false);
  bool get running => status == 'running' || status == 'requires-action';

  /// Whether the backend has recorded this input (by its client message id).
  bool hasUserMessage(String clientMessageId) => _userIds.contains(clientMessageId);

  void reset(List<JsonMap> events) {
    _order.clear();
    _items.clear();
    _attemptRow.clear();
    _toolRow.clear();
    _permissions.clear();
    _questions.clear();
    _userIds.clear();
    status = 'idle';
    apply(events);
  }

  void apply(List<JsonMap> events) {
    for (final event in events) {
      _apply(event);
    }
  }

  void _put(String key, ChatItem item) {
    if (!_items.containsKey(key)) _order.add(key);
    _items[key] = item;
  }

  void _remove(String key) {
    if (_items.remove(key) != null) _order.remove(key);
  }

  void _notice(String kind, String text) {
    final seq = --_noticeSeq;
    _put('n$seq', NoticeChatItem(seq: seq, kind: kind, text: text));
  }

  DateTime _time(JsonMap event) => asEpochMs(event['time']) ?? DateTime.now();

  void _apply(JsonMap event) {
    switch (asString(event['type'])) {
      case 'session.ready':
        model = asString(event['model']);
        contextMax = asInt(event['contextWindow']) ?? contextMax;
        final ready = asString(event['title']);
        if (ready != null && ready.isNotEmpty) title = ready;
      case 'session.title':
        title = asString(event['title']);
      case 'session.status':
        status = asString(event['status']) ?? status;
      case 'model.changed':
        model = asString(event['model']);
      case 'mode.changed':
        mode = asString(event['modeId']);
      case 'turn.start':
        if (status == 'idle') status = 'running';
      case 'turn.end':
        _turnEnd(event);
      case 'user.message':
        _userMessage(event);
      case 'assistant.attempt.start':
        _draft(asString(event['attemptId']) ?? '');
      case 'assistant.delta':
        _delta(event);
      case 'assistant.message':
        _assistantMessage(event);
      case 'assistant.attempt.end':
        final attempt = asString(event['attemptId']) ?? '';
        final row = _attemptRow[attempt];
        if (row != null && event['outcome'] != 'committed' && (_items[row] as AssistantChatItem?)?.streaming == true) {
          _remove(row);
          _attemptRow.remove(attempt);
        }
      case 'tool.call':
        _toolCall(event);
      case 'tool.output':
        _toolOutput(event);
      case 'tool.result':
        _toolResult(event);
      case 'permission.request':
        final ask = AgentPermissionAsk.fromJson(asMapOrEmpty(event['request']));
        _permissions[ask.requestId] = ask;
        _setTool(ask.callId, (tool) => _tool(tool, status: ToolStatus.awaitingApproval));
      case 'permission.settled':
        final ask = _permissions.remove(asString(event['requestId']));
        final rejected = event['outcome'] == 'rejected' || event['outcome'] == 'cancelled';
        _setTool(
          ask?.callId,
          (tool) => tool.status == ToolStatus.awaitingApproval
              ? _tool(tool, status: rejected ? ToolStatus.denied : ToolStatus.running)
              : tool,
        );
      case 'question.request':
        final ask = AgentQuestionAsk.fromJson(asMapOrEmpty(event['request']));
        _questions[ask.requestId] = ask;
      case 'question.settled':
        _questions.remove(asString(event['requestId']));
      case 'todo.write':
        todos = [
          for (final item in asListOrEmpty(event['items']).map(asMapOrEmpty))
            (content: asString(item['content']) ?? '', status: asString(item['status']) ?? 'pending'),
        ];
      case 'context.usage':
        contextUsed = asInt(event['used']);
        contextMax = asInt(event['max']) ?? contextMax;
      case 'context.capacity':
        contextMax = asInt(event['contextWindow']);
      case 'notice':
        final level = asString(event['level']);
        if (level == 'error' || level == 'warning') {
          _notice(level == 'error' ? 'error' : 'retry', asString(event['text']) ?? '');
        }
    }
  }

  void _turnEnd(JsonMap event) {
    if (status == 'running' || status == 'requires-action') status = 'idle';
    for (final key in _attemptRow.values.toList()) {
      final item = _items[key];
      if (item is AssistantChatItem && item.streaming) {
        _put(key, _assistant(item, streaming: false, interrupted: true));
      }
    }
    final reason = asMapOrEmpty(event['reason']);
    switch (asString(reason['kind'])) {
      case 'error':
        _notice('error', asString(reason['message']) ?? '');
      case 'interrupted' || 'aborted':
        _notice('interrupted', '');
      case 'blocked':
        _notice('blocked', asString(reason['detail']) ?? '');
      case 'other':
        _notice(asString(reason['label']) == 'max-tokens' ? 'max-tokens' : 'error', asString(reason['label']) ?? '');
    }
  }

  void _userMessage(JsonMap event) {
    final source = asString(event['source']) ?? 'user';
    if (source == 'injected') return;
    final id = asString(event['id']) ?? '';
    _userIds.add(id);
    final seq = asInt(event['seq']) ?? 0;
    _put(
      'u:$id',
      UserChatItem(
        seq: seq,
        time: _time(event),
        text: asString(event['text']) ?? '',
        images: const [],
        files: const [],
        requestId: id,
        sourceKind: source,
      ),
    );
  }

  String _draft(String attempt) {
    final existing = _attemptRow[attempt];
    if (existing != null) return existing;
    final key = 'a:$attempt';
    _attemptRow[attempt] = key;
    _put(key, AssistantChatItem(id: 'd$attempt', rowKey: key, text: '', reasoning: '', streaming: true));
    return key;
  }

  void _delta(JsonMap event) {
    final delta = asMapOrEmpty(event['delta']);
    final kind = asString(delta['kind']);
    if (kind != 'text' && kind != 'reasoning') return;
    final key = _draft(asString(event['attemptId']) ?? '');
    final item = _items[key]! as AssistantChatItem;
    if (!item.streaming) return;
    final text = asString(delta['text']) ?? '';
    _put(
      key,
      _assistant(
        item,
        text: kind == 'text' ? item.text + text : null,
        reasoning: kind == 'reasoning' ? item.reasoning + text : null,
      ),
    );
  }

  void _assistantMessage(JsonMap event) {
    final attempt = asString(event['attemptId']) ?? '';
    final key = _draft(attempt);
    final blocks = asListOrEmpty(event['blocks']).map(asMapOrEmpty);
    String join(String type) => blocks.where((b) => b['type'] == type).map((b) => asString(b['text']) ?? '').join();
    final seq = asInt(event['seq']);
    _put(
      key,
      AssistantChatItem(
        id: 'a${seq ?? attempt}',
        rowKey: key,
        seq: seq,
        time: _time(event),
        text: join('text'),
        reasoning: join('reasoning'),
        interrupted: event['interrupted'] == true,
        model: asString(event['model']),
      ),
    );
  }

  void _toolCall(JsonMap event) {
    final callId = asString(event['callId']) ?? '';
    final seq = asInt(event['seq']);
    final key = 'tool:$callId';
    _toolRow[callId] = key;
    final previous = _items[key] as ToolChatItem?;
    _put(
      key,
      ToolChatItem(
        callId: callId,
        name: asString(event['name']) ?? '',
        arguments: asString(event['argsJson']) ?? '{}',
        status: previous?.status ?? ToolStatus.running,
        seq: seq,
        callSeq: seq,
        resultParts: previous?.resultParts ?? const [],
      ),
    );
  }

  void _toolOutput(JsonMap event) {
    _setTool(asString(event['callId']), (tool) {
      if (tool.status != ToolStatus.running) return tool;
      final text = tool.resultText + (asString(event['text']) ?? '');
      final tail = text.length > 4096 ? text.substring(text.length - 4096) : text;
      return _tool(tool, parts: [TextPart(tail)]);
    });
  }

  void _toolResult(JsonMap event) {
    final failed = event['isError'] == true;
    final text = asString(failed ? event['errorText'] : event['text']) ?? asString(event['text']) ?? '';
    _setTool(
      asString(event['callId']),
      (tool) => _tool(
        tool,
        status: failed
            ? (tool.status == ToolStatus.denied ? ToolStatus.denied : ToolStatus.failed)
            : ToolStatus.succeeded,
        parts: text.isEmpty ? const [] : [TextPart(text)],
      ),
    );
  }

  void _setTool(String? callId, ToolChatItem Function(ToolChatItem tool) change) {
    final key = callId == null ? null : _toolRow[callId];
    final tool = key == null ? null : _items[key];
    if (tool is ToolChatItem) _put(key!, change(tool));
  }

  static ToolChatItem _tool(ToolChatItem tool, {ToolStatus? status, List<Part>? parts}) => ToolChatItem(
    callId: tool.callId,
    name: tool.name,
    arguments: tool.arguments,
    status: status ?? tool.status,
    seq: tool.seq,
    callSeq: tool.callSeq,
    resultParts: parts ?? tool.resultParts,
  );

  static AssistantChatItem _assistant(
    AssistantChatItem item, {
    String? text,
    String? reasoning,
    bool? streaming,
    bool? interrupted,
  }) => AssistantChatItem(
    id: item.id,
    rowKey: item.rowKey,
    seq: item.seq,
    time: item.time,
    text: text ?? item.text,
    reasoning: reasoning ?? item.reasoning,
    streaming: streaming ?? item.streaming,
    interrupted: interrupted ?? item.interrupted,
    model: item.model,
  );
}
