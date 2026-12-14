import 'dart:async';
import 'dart:convert';

import 'package:dsh_app/remote/secret_store.dart';
import 'package:dsh_app/state/market_stats.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _target = 'plugin:@dsh-go/media';
const _baseReactions = {'useful': 120, 'adapted': 88};
const _stableReactions = {..._baseReactions, 'stable': 1};
final _snapshot = MarketStatsSnapshot(
  generatedAt: DateTime.utc(2026, 12, 10, 8),
  plugins: const {'@dsh-go/media': ItemEngagementStats(downloads: 1280, likes: 312, reactions: _baseReactions)},
);

http.Response _likeReply({required bool liked, required int likes, int downloads = 1290}) =>
    http.Response(jsonEncode({'target': _target, 'liked': liked, 'downloads': downloads, 'likes': likes}), 200);

http.Response _reactionReply(List<String> tags, Map<String, int> counts) =>
    http.Response(jsonEncode({'target': _target, 'tags': tags, 'reactions': counts}), 200);

http.Response _limited() => http.Response('{"error":"rate_limited"}', 429);

Future<void> _expectRejected(Future<void> operation) => expectLater(
  operation,
  throwsA(isA<MarketApiException>().having((error) => error.isRateLimited, 'isRateLimited', isTrue)),
);

class _PendingReply {
  _PendingReply(this.path);

  final String path;
  final request = Completer<http.Request>();
  final response = Completer<http.Response>();

  Future<void> arrived(Map<String, Object?> body) async {
    final value = await request.future.timeout(const Duration(seconds: 5));
    expect(value.method, 'PUT');
    expect(value.url.path, path);
    expect(jsonDecode(value.body), {'target': _target, ...body});
  }
}

class _Harness {
  _Harness() {
    httpClient = MockClient((request) {
      final queue = _waiting[request.url.path];
      if (queue == null || queue.isEmpty) throw StateError('Unexpected request: ${request.url}');
      final next = queue.removeAt(0);
      next.request.complete(request);
      return next.response.future;
    });
    container = ProviderContainer(
      overrides: [
        marketStatsProvider.overrideWithValue(AsyncData(_snapshot)),
        marketVoterIdentityStoreProvider.overrideWithValue(MemorySecretStore()),
        marketApiHttpClientProvider.overrideWithValue(httpClient),
        marketStatsClockProvider.overrideWithValue(() => now),
      ],
    );
    addTearDown(dispose);
  }

  DateTime now = DateTime.utc(2026, 12, 10, 8, 5);
  final _waiting = <String, List<_PendingReply>>{};
  final _allReplies = <_PendingReply>[];
  late final MockClient httpClient;
  late final ProviderContainer container;
  bool _disposed = false;

  MarketEngagementController get controller => container.read(marketEngagementProvider.notifier);
  MarketEngagementState get state => container.read(marketEngagementProvider);
  ItemEngagementStats get stats => container.read(marketItemStatsProvider(_target));

  void tick() => now = now.add(const Duration(seconds: 1));

  _PendingReply plan(String action) {
    final pending = _PendingReply('/api/market/v1/$action');
    (_waiting[pending.path] ??= []).add(pending);
    _allReplies.add(pending);
    return pending;
  }

  Future<Map<String, Object?>> observed() async {
    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getString(marketEngagementMeKey);
    return {
      'liked': state.isLiked(_target),
      'tags': state.reactionsFor(_target),
      'likePending': state.isLikePending(_target),
      'reactionsPending': state.isReactionsPending(_target),
      'downloads': stats.downloads,
      'likes': stats.likes,
      'reactions': stats.reactions,
      'recordedAt': state.overrides[_target]?.recordedAt.toIso8601String(),
      'saved': saved == null ? null : jsonDecode(saved),
    };
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    container.dispose();
    for (final pending in _allReplies) {
      if (!pending.response.isCompleted) pending.response.complete(http.Response('{}', 200));
    }
    httpClient.close();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('a rejected like preserves a concurrent reaction ACK and saves the rolled-back choice', () async {
    final h = _Harness();
    await h.controller.ensureLoaded();

    final like = h.plan('like');
    final rejected = _expectRejected(h.controller.toggleLike(_target));
    await like.arrived({'liked': true});
    expect(h.state.isLikePending(_target), isTrue);
    expect(h.stats.likes, 313);

    h.tick();
    final reaction = h.plan('reactions');
    final accepted = h.controller.setReactions(_target, ['stable']);
    await reaction.arrived({
      'tags': ['stable'],
    });
    h.tick();
    reaction.response.complete(_reactionReply(['stable'], _stableReactions));
    await accepted;
    final acknowledgedAt = h.now;
    expect(h.state.reactionsFor(_target), ['stable']);
    expect(h.state.isLikePending(_target), isTrue);

    h.tick();
    like.response.complete(_limited());
    await rejected;

    // One observation retains both the visible counters and persisted choices
    // in a failing baseline report, instead of stopping at the first mismatch.
    expect(await h.observed(), {
      'liked': false,
      'tags': ['stable'],
      'likePending': false,
      'reactionsPending': false,
      'downloads': 1280,
      'likes': 312,
      'reactions': _stableReactions,
      'recordedAt': acknowledgedAt.toIso8601String(),
      'saved': {
        'v': 1,
        'likes': <String>[],
        'reactions': {
          _target: ['stable'],
        },
      },
    });
  });

  test('a rejected reaction preserves a concurrent unlike ACK; two failures leave no optimism', () async {
    final h = _Harness();
    await h.controller.ensureLoaded();

    // A real prior ACK establishes a non-null previous overlay.
    final firstLike = h.plan('like');
    final first = h.controller.toggleLike(_target);
    await firstLike.arrived({'liked': true});
    firstLike.response.complete(_likeReply(liked: true, likes: 315));
    await first;

    h.tick();
    final reaction = h.plan('reactions');
    final rejected = _expectRejected(h.controller.setReactions(_target, ['stable']));
    await reaction.arrived({
      'tags': ['stable'],
    });
    expect(h.state.isReactionsPending(_target), isTrue);

    h.tick();
    final unlike = h.plan('like');
    final accepted = h.controller.toggleLike(_target);
    await unlike.arrived({'liked': false});
    h.tick();
    unlike.response.complete(_likeReply(liked: false, likes: 314, downloads: 1291));
    await accepted;
    final acknowledgedAt = h.now;
    expect(h.state.isLiked(_target), isFalse);
    expect(h.state.isReactionsPending(_target), isTrue);

    h.tick();
    reaction.response.complete(_limited());
    await rejected;
    expect(await h.observed(), {
      'liked': false,
      'tags': <String>[],
      'likePending': false,
      'reactionsPending': false,
      'downloads': 1291,
      'likes': 314,
      'reactions': _baseReactions,
      'recordedAt': acknowledgedAt.toIso8601String(),
      'saved': {'v': 1, 'likes': <String>[], 'reactions': <String, Object?>{}},
    });

    // Reload the actual saved choices, then exercise both pending failures on
    // this same target. No controller state or saved payload is injected.
    h.dispose();
    final fresh = _Harness();
    await fresh.controller.ensureLoaded();
    expect(fresh.state.isLiked(_target), isFalse);
    expect(fresh.state.reactionsFor(_target), isEmpty);
    final failedLike = fresh.plan('like');
    final likeRejected = _expectRejected(fresh.controller.toggleLike(_target));
    await failedLike.arrived({'liked': true});
    final failedReaction = fresh.plan('reactions');
    final reactionRejected = _expectRejected(fresh.controller.setReactions(_target, ['stable']));
    await failedReaction.arrived({
      'tags': ['stable'],
    });
    failedLike.response.complete(_limited());
    await likeRejected;
    failedReaction.response.complete(_limited());
    await reactionRejected;
    expect(fresh.state.overrides.containsKey(_target), isFalse);
    expect(await fresh.observed(), {
      'liked': false,
      'tags': <String>[],
      'likePending': false,
      'reactionsPending': false,
      'downloads': 1280,
      'likes': 312,
      'reactions': _baseReactions,
      'recordedAt': null,
      'saved': {'v': 1, 'likes': <String>[], 'reactions': <String, Object?>{}},
    });
  });

  test('uncontended rejection restores absent or identical prior overlays and their timestamps', () async {
    final h = _Harness();
    await h.controller.ensureLoaded();
    final emptyLike = h.plan('like');
    final emptyRejected = _expectRejected(h.controller.toggleLike(_target));
    await emptyLike.arrived({'liked': true});
    emptyLike.response.complete(_limited());
    await emptyRejected;
    expect(h.state.overrides.containsKey(_target), isFalse);
    expect(h.stats.likes, 312);

    h.tick();
    final like = h.plan('like');
    final liked = h.controller.toggleLike(_target);
    await like.arrived({'liked': true});
    like.response.complete(_likeReply(liked: true, likes: 315));
    await liked;
    h.tick();
    final reaction = h.plan('reactions');
    final reacted = h.controller.setReactions(_target, ['stable']);
    await reaction.arrived({
      'tags': ['stable'],
    });
    reaction.response.complete(_reactionReply(['stable'], _stableReactions));
    await reacted;
    final prior = h.state.overrides[_target]!;
    final priorTime = prior.recordedAt;

    h.tick();
    final unlike = h.plan('like');
    final unlikeRejected = _expectRejected(h.controller.toggleLike(_target));
    await unlike.arrived({'liked': false});
    unlike.response.complete(_limited());
    await unlikeRejected;
    expect(h.state.overrides[_target], same(prior));
    expect(h.state.overrides[_target]?.recordedAt, priorTime);

    h.tick();
    final secondReaction = h.plan('reactions');
    final tagsRejected = _expectRejected(h.controller.setReactions(_target, ['stable', 'useful']));
    await secondReaction.arrived({
      'tags': ['stable', 'useful'],
    });
    secondReaction.response.complete(_limited());
    await tagsRejected;
    expect(h.state.overrides[_target], same(prior));
    expect(h.state.overrides[_target]?.recordedAt, priorTime);
    expect(h.state.isLiked(_target), isTrue);
    expect(h.state.reactionsFor(_target), ['stable']);
    expect(h.state.pendingLikes, isEmpty);
    expect(h.state.pendingReactions, isEmpty);
  });
}
