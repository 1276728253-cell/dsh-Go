part of 'agent_backends_api.dart';

/// A Host CLI login, independent of any live agent session.
class AgentBackendAuthView {
  const AgentBackendAuthView({required this.backend, required this.method, required this.command, required this.canLogin,
    this.requiresTerminal = false, this.auth, this.loginId, this.state, this.url, this.code, this.error, this.tail = const []});

  factory AgentBackendAuthView.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentBackendAuthView(
      backend: asString(map['backend']) ?? '', method: asString(map['method']) ?? '', command: asString(map['command']) ?? '',
      canLogin: asBool(map['login']) ?? false, requiresTerminal: asBool(map['requiresTerminal']) ?? false,
      auth: asString(map['auth']), loginId: asString(map['loginId']), state: asString(map['state']),
      url: asString(map['url']), code: asString(map['code']), error: asString(map['error']), tail: asStringList(map['tail']),
    );
  }

  final String backend;
  final String method;
  final String command;
  final bool canLogin;
  final bool requiresTerminal;
  final String? auth;
  final String? loginId;
  final String? state;
  final String? url;
  final String? code;
  /// The login job's error code, separate from a failed channel request.
  final String? error;

  /// A failed login's last output lines, cleaned of credentials by the Host.
  final List<String> tail;
}

/// An API key Claude Code or Codex can run on instead of an account sign-in.
/// The Host never sends the key back: [keyTail] is its last four characters.
class AgentApiKey {
  const AgentApiKey({required this.id, required this.name, this.baseUrl, this.model, this.keyTail});

  factory AgentApiKey.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentApiKey(id: asString(map['id']) ?? '', name: asString(map['name']) ?? '', baseUrl: asString(map['baseUrl']),
      model: asString(map['model']), keyTail: asString(map['keyTail']));
  }

  final String id;
  final String name;
  final String? baseUrl;
  final String? model;
  final String? keyTail;
}

/// A backend's saved API keys; [active] null: new sessions use the account sign-in.
class AgentApiKeys {
  const AgentApiKeys({required this.backend, this.active, this.keys = const []});

  factory AgentApiKeys.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentApiKeys(backend: asString(map['backend']) ?? '', active: asString(map['active']),
      keys: asListOrEmpty(map['keys']).map(AgentApiKey.fromJson).toList(growable: false));
  }

  final String backend;
  final String? active;
  final List<AgentApiKey> keys;

  AgentApiKey? get current => keys.where((key) => key.id == active).firstOrNull;
}

class AgentCustomAgent {
  const AgentCustomAgent({required this.id, required this.label, required this.command, required this.args});

  factory AgentCustomAgent.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentCustomAgent(id: asString(map['id']) ?? '', label: asString(map['label']) ?? '',
      command: asString(map['command']) ?? '', args: asStringList(map['args']));
  }

  final String id;
  final String label;
  final String command;
  final List<String> args;
}

class AgentInstallResult {
  const AgentInstallResult({required this.ok, this.tail = const []});

  factory AgentInstallResult.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentInstallResult(ok: map['ok'] == true, tail: asStringList(map['tail']));
  }

  final bool ok;
  final List<String> tail;
}

/// Subscribe before installing; [requestId] is the Host's echoed channel request id.
class AgentInstallProgress {
  const AgentInstallProgress({required this.backend, required this.stage, this.requestId, this.manager, this.text, this.registry});

  factory AgentInstallProgress.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentInstallProgress(backend: asString(map['backend']) ?? '', stage: asString(map['stage']) ?? '',
      requestId: asInt(map['requestId']), manager: asString(map['manager']), text: asString(map['text']), registry: asString(map['registry']));
  }

  final String backend;
  final String stage;
  final int? requestId;
  final String? manager;
  final String? text;
  final String? registry;
}

/// What a session leaves for another agent: facts kept in its log, never a
/// generated summary. Empty lists where the log had nothing of that kind.
class AgentHandoff {
  const AgentHandoff({
    this.goal,
    this.userMessages = const [],
    this.completed = const [],
    this.todo = const [],
    this.changedFiles = const [],
    this.checks = const [],
  });

  factory AgentHandoff.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    List<Map<String, Object?>> rows(String name) => asListOrEmpty(map[name]).map(asMapOrEmpty).toList();
    List<String> texts(String name, String field) => [
      for (final row in rows(name))
        if (asString(row[field]) case final text? when text.trim().isNotEmpty) text,
    ];
    return AgentHandoff(
      goal: rows('goals').map((g) => asString(g['objective'])).nonNulls.firstOrNull,
      userMessages: texts('userMessages', 'text'),
      completed: texts('completed', 'text'),
      todo: texts('todo', 'text'),
      changedFiles: {
        for (final file in rows('files'))
          if (file['kind'] != 'read' && file['kind'] != 'search') ?asString(file['path']),
      }.toList(),
      checks: [
        for (final check in rows('verifications'))
          if (asString(check['title']) case final title? when title.isNotEmpty)
            (title: title, exitCode: asInt(check['exitCode']), failed: asBool(check['isError']) ?? false),
      ],
    );
  }

  final String? goal;
  final List<String> userMessages;
  final List<String> completed;
  final List<String> todo;
  final List<String> changedFiles;

  /// Commands it ran and how they exited (an exit code is not a passed test).
  final List<({String title, int? exitCode, bool failed})> checks;
}

/// What an open session has loaded on the Host: its MCP servers, skills,
/// subagents and instruction files (`inventory`). Older Hosts answer
/// `agent-backends/unknown-op` or `agent-backends/unsupported`.
class AgentInventory {
  const AgentInventory({
    this.mcpServers = const [],
    this.skills = const [],
    this.subagents = const [],
    this.instructionFiles = const [],
  });

  factory AgentInventory.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    // A row without its name (a file without its path) is left out.
    List<T> rows<T>(String name, String id, T Function(JsonMap row, String id) read) => [
      for (final row in asListOrEmpty(map[name]).map(asMapOrEmpty))
        if (asString(row[id]) case final value? when value.isNotEmpty) read(row, value),
    ];
    return AgentInventory(
      mcpServers: rows('mcpServers', 'name', (row, name) => (
        name: name,
        status: asString(row['status']) ?? 'pending',
        toolCount: asInt(row['toolCount']),
        scope: asString(row['scope']),
      )),
      skills: rows('skills', 'name', (row, name) => (
        name: name,
        description: asString(row['description']),
        scope: asString(row['scope']),
      )),
      subagents: rows('subagents', 'name', (row, name) => (name: name, description: asString(row['description']))),
      instructionFiles: rows('instructionFiles', 'path', (row, path) => (
        path: path,
        scope: asString(row['scope']) ?? 'project',
        exists: asBool(row['exists']) ?? false,
      )),
    );
  }

  /// [status]: `connected`, `failed`, `pending`, `needs-auth` or `disabled`;
  /// [scope]: `project`, `user` or `local`, when the agent tells.
  final List<({String name, String status, int? toolCount, String? scope})> mcpServers;
  final List<({String name, String? description, String? scope})> skills;
  final List<({String name, String? description})> subagents;

  /// CLAUDE.md / AGENTS.md the session reads; [scope] `project` or `user`. One
  /// that does not exist yet is created by saving it.
  final List<({String path, String scope, bool exists})> instructionFiles;
}
