/// Observed bridge cancellation targets and queue receipts.
library;

import 'errors.dart';
import 'json.dart';

bool _validToken(int? value) => value != null && value > 0 && value <= 9007199254740991;
bool _validInstance(String? value) => value != null && value.isNotEmpty && value.length <= 128;

/// One observed generation of one live Host session, never a display turn number.
class AgentCancelTarget {
  factory AgentCancelTarget({required String instanceId, required int turnToken}) {
    if (!_validInstance(instanceId) || !_validToken(turnToken)) {
      throw ArgumentError('Cancellation requires a nonempty instanceId and a positive safe integer turnToken');
    }
    return AgentCancelTarget._(instanceId, turnToken);
  }

  const AgentCancelTarget._(this.instanceId, this.turnToken);

  static AgentCancelTarget? tryFromJson(Object? json) {
    final map = asMapOrEmpty(json);
    final instance = asString(map['instanceId']);
    final token = asInt(map['turnToken']);
    if (!_validInstance(instance) || !_validToken(token)) return null;
    return AgentCancelTarget._(instance!, token!);
  }

  final String instanceId;
  final int turnToken;

  JsonMap toJson() => {'instanceId': instanceId, 'turnToken': turnToken};

  @override
  bool operator ==(Object other) =>
      other is AgentCancelTarget && instanceId == other.instanceId && turnToken == other.turnToken;

  @override
  int get hashCode => Object.hash(instanceId, turnToken);
}

/// The bridge's current turn observation. [turn] is display metadata only.
class AgentActiveTurn {
  const AgentActiveTurn({required this.turn, required this.turnToken});

  static AgentActiveTurn? tryFromJson(Object? json) {
    final map = asMapOrEmpty(json);
    final turn = asInt(map['turn']);
    final token = asInt(map['turnToken']);
    if (turn == null || !_validToken(token)) return null;
    return AgentActiveTurn(turn: turn, turnToken: token!);
  }

  final int turn;
  final int turnToken;
}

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
    final target = AgentCancelTarget.tryFromJson(map['target']);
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
  final AgentCancelTarget? target;

  /// `confirmed`, `skipped`, `unknown` or `failed`; none synthesizes `turn.end`.
  final String outcome;

  /// Only confirmed describes a live queue snapshot. Missing stays unknown.
  final List<String>? stillQueued;
  final String? reason;
  final JsonMap? error;

  JsonMap toJson() => {
    'cancelId': cancelId,
    'target': target?.toJson(),
    'outcome': outcome,
    'stillQueued': ?stillQueued,
    'reason': ?reason,
    'error': ?error,
  };
}
