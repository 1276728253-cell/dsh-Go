import 'dart:async';
import 'dart:convert';

import 'package:dsh_app/remote/secret_store.dart';
import 'package:dsh_app/state/market_stats.dart';
import 'package:dsh_app/usage/usage_stats.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _target = 'plugin:@dsh-go/media';
const _reactions = {'useful': 2};
final _snapshot = MarketStatsSnapshot(
  generatedAt: DateTime.utc(2026, 12, 10, 8),
  plugins: const {'@dsh-go/media': ItemEngagementStats(downloads: 100, likes: 5, reactions: _reactions)},
);

// An explicit normal preference fixture. The production reportInstall still
// runs its original _isAnonymousStatsEnabled check; HTTP stays in MockClient.
class _EnabledUsageStats extends UsageStatsController {
  @override
  UsageStatsState build() => const UsageStatsState(loaded: true, enabled: true);
}

http.Response _installReply({required int downloads, required int likes}) =>
    http.Response(jsonEncode({'target': _target, 'downloads': downloads, 'likes': likes, 'counted': true}), 200);

http.Response _likeReply({required int downloads, required int likes}) =>
    http.Response(jsonEncode({'target': _target, 'liked': true, 'downloads': downloads, 'likes': likes}), 200);

class _HeldReply {
  _HeldReply(this.action, this.value);

  final String action;
  // Fixed before release: release changes only transport completion order,
  // not the already chosen ordinary server response counts.
  final http.Response value;
  final request = Completer<http.Request>();
  final response = Completer<http.Response>();

  String get path => '/api/market/v1/$action';

  Future<void> arrived() async {
    final received = await request.future.timeout(const Duration(seconds: 5));
    expect(received.method, action == 'install' ? 'POST' : 'PUT');
    expect(received.url.path, path);
    expect(jsonDecode(received.body), {'target': _target, if (action == 'like') 'liked': true});
  }

  void release() => response.complete(value);
}

class _Harness {
  _Harness() {
    httpClient = MockClient((request) {
      final queue = _waiting[request.url.path];
      if (queue == null || queue.isEmpty) throw StateError('Unexpected request: ${request.url}');
      final held = queue.removeAt(0);
      held.request.complete(request);
      return held.response.future;
    });
    container = ProviderContainer(
      overrides: [
        marketStatsProvider.overrideWithValue(AsyncData(_snapshot)),
        marketVoterIdentityStoreProvider.overrideWithValue(MemorySecretStore()),
        marketApiHttpClientProvider.overrideWithValue(httpClient),
        marketStatsClockProvider.overrideWithValue(() => now),
        usageStatsProvider.overrideWith(_EnabledUsageStats.new),
      ],
    );
    addTearDown(dispose);
  }

  DateTime now = DateTime.utc(2026, 12, 10, 8, 5);
  final _waiting = <String, List<_HeldReply>>{};
  final _allReplies = <_HeldReply>[];
  late final MockClient httpClient;
  late final ProviderContainer container;

  MarketEngagementController get controller => container.read(marketEngagementProvider.notifier);
  MarketEngagementState get state => container.read(marketEngagementProvider);
  ItemEngagementStats get stats => container.read(marketItemStatsProvider(_target));

  void tick() => now = now.add(const Duration(seconds: 1));

  _HeldReply plan(String action, http.Response reply) {
    final held = _HeldReply(action, reply);
    (_waiting[held.path] ??= []).add(held);
    _allReplies.add(held);
    return held;
  }

  Map<String, Object?> observed() => {
    'liked': state.isLiked(_target),
    'likePending': state.isLikePending(_target),
    'downloads': stats.downloads,
    'likes': stats.likes,
    'reactions': stats.reactions,
  };

  void dispose() {
    container.dispose();
    for (final held in _allReplies) {
      if (!held.response.isCompleted) held.release();
    }
    httpClient.close();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('a delayed install ACK keeps the already confirmed like count', () async {
    final h = _Harness();
    await h.controller.ensureLoaded();

    // Bodies represent Worker processing order: install (101, 5), then like (101, 6).
    // Delivery order is the reverse; both bodies stay fixed throughout.
    final install = h.plan('install', _installReply(downloads: 101, likes: 5));
    final reporting = h.controller.reportInstall(_target);
    await install.arrived();
    h.tick();
    final like = h.plan('like', _likeReply(downloads: 101, likes: 6));
    final liking = h.controller.toggleLike(_target);
    await like.arrived();
    expect(h.state.isLikePending(_target), isTrue);
    expect(h.stats.likes, 6);

    h.tick();
    like.release();
    await liking;
    expect(h.state.isLikePending(_target), isFalse);
    expect(h.stats.likes, 6);
    h.tick();
    install.release();
    await reporting;

    expect(h.observed(), {'liked': true, 'likePending': false, 'downloads': 101, 'likes': 6, 'reactions': _reactions});
  });

  test('a delayed like ACK keeps the already confirmed install count', () async {
    final h = _Harness();
    await h.controller.ensureLoaded();

    // Bodies represent Worker processing order: like (100, 6), then install (101, 6).
    // An install report can start while this like response is still pending.
    final like = h.plan('like', _likeReply(downloads: 100, likes: 6));
    final liking = h.controller.toggleLike(_target);
    await like.arrived();
    h.tick();
    final install = h.plan('install', _installReply(downloads: 101, likes: 6));
    final reporting = h.controller.reportInstall(_target);
    await install.arrived();
    h.tick();
    install.release();
    await reporting;
    expect(h.state.isLikePending(_target), isTrue);
    expect(h.stats.downloads, 101);
    expect(h.stats.likes, 6);

    h.tick();
    like.release();
    await liking;
    expect(h.observed(), {'liked': true, 'likePending': false, 'downloads': 101, 'likes': 6, 'reactions': _reactions});
  });

  test('uncontended install and like ACKs still calibrate both returned counters', () async {
    final h = _Harness();
    await h.controller.ensureLoaded();
    expect(h.state.overrides.containsKey(_target), isFalse);

    // The public snapshot can lag other voters. Preserve first-install
    // calibration of its accompanying likes, not just downloads.
    final install = h.plan('install', _installReply(downloads: 101, likes: 8));
    final reporting = h.controller.reportInstall(_target);
    await install.arrived();
    install.release();
    await reporting;
    expect(h.observed(), {'liked': false, 'likePending': false, 'downloads': 101, 'likes': 8, 'reactions': _reactions});

    // Likewise, later server downloads may have advanced independently.
    // Without overlap the like ACK retains its original calibration behavior.
    h.tick();
    final like = h.plan('like', _likeReply(downloads: 102, likes: 9));
    final liking = h.controller.toggleLike(_target);
    await like.arrived();
    like.release();
    await liking;
    expect(h.observed(), {'liked': true, 'likePending': false, 'downloads': 102, 'likes': 9, 'reactions': _reactions});
  });
}
