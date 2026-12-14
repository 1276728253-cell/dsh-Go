part of 'agent_backends_api.dart';

AgentTurnTarget? _cancelTurnOf(Object? instance, Object? token) {
  final instanceId = asString(instance);
  final turnToken = asInt(token);
  if (instanceId == null || instanceId.isEmpty || instanceId.length > 128 ||
      turnToken == null || turnToken < 1 || turnToken > 9007199254740991) {
    return null;
  }
  return (instanceId: instanceId, turnToken: turnToken);
}

JsonMap _cancelTargetJson(AgentTurnTarget target) => {
  'instanceId': target.instanceId,
  'turnToken': target.turnToken,
};

/// A queue receipt, not evidence that the target's turn has ended.
class AgentCancelReceipt {
  const AgentCancelReceipt({
    required this.cancelId,
    required this.target,
    required this.outcome,
    this.stillQueued,
    this.reason,
    this.error,
  });

  factory AgentCancelReceipt.fromJson(Object? json) {
    final map = asMapOrEmpty(json);
    final id = asString(map['cancelId']);
    final rawTarget = asMap(map['target']);
    final target = _cancelTurnOf(rawTarget?['instanceId'], rawTarget?['turnToken']);
    final outcome = asString(map['outcome']);
    final queued = asList(map['stillQueued']);
    if (id == null ||
        id.isEmpty ||
        !const {'confirmed', 'skipped', 'unknown', 'failed'}.contains(outcome) ||
        (map['target'] != null && target == null) ||
        (map['stillQueued'] != null && (queued == null || queued.any((item) => item is! String)))) {
      throw const DshProtocolException('agent-backends: invalid cancellation receipt');
    }
    final error = asMap(map['error']);
    return AgentCancelReceipt(
      cancelId: id,
      target: target,
      outcome: outcome!,
      stillQueued: queued == null ? null : List<String>.unmodifiable(queued.cast<String>()),
      reason: asString(map['reason']),
      error: error == null ? null : Map<String, Object?>.unmodifiable(error),
    );
  }

  final String cancelId;
  final AgentTurnTarget? target;

  /// `confirmed`, `skipped`, `unknown` or `failed`; none synthesizes `turn.end`.
  final String outcome;

  /// Only confirmed describes a live queue snapshot. Missing stays unknown.
  final List<String>? stillQueued;
  final String? reason;
  final JsonMap? error;

  JsonMap toJson() {
    final target = this.target;
    return {
      'cancelId': cancelId,
      'target': target == null ? null : _cancelTargetJson(target),
      'outcome': outcome,
      'stillQueued': ?stillQueued,
      'reason': ?reason,
      'error': ?error,
    };
  }
}
