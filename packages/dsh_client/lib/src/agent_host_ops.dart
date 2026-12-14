part of 'agent_backends_api.dart';

/// A Host CLI login, independent of any live agent session.
class AgentBackendAuthView {
  const AgentBackendAuthView({required this.backend, required this.method, required this.command, required this.canLogin,
    this.requiresTerminal = false, this.auth, this.loginId, this.state, this.url, this.code, this.error});

  factory AgentBackendAuthView.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    return AgentBackendAuthView(
      backend: asString(map['backend']) ?? '', method: asString(map['method']) ?? '', command: asString(map['command']) ?? '',
      canLogin: asBool(map['login']) ?? false, requiresTerminal: asBool(map['requiresTerminal']) ?? false,
      auth: asString(map['auth']), loginId: asString(map['loginId']), state: asString(map['state']),
      url: asString(map['url']), code: asString(map['code']), error: asString(map['error']),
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
