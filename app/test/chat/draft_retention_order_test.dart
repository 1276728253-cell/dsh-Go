import 'dart:convert';

import 'package:dsh_app/state/draft_store.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void _seedFutureDrafts() {
  // Saved dates can be ahead after the system clock is corrected.
  final later = DateTime.now().add(const Duration(days: 365)).millisecondsSinceEpoch;
  SharedPreferences.setMockInitialValues({
    DraftStore.preferenceKey: jsonEncode({
      for (var i = DraftStore.limit - 1; i >= 0; i--)
        'saved-$i': {'t': 'draft $i', 'at': later + i},
    }),
  });
}

void main() {
  setUp(_seedFutureDrafts);

  test('new edits survive future saved dates and a provider restart', () async {
    var container = ProviderContainer();
    addTearDown(() => container.dispose());
    var store = container.read(draftStoreProvider.notifier);
    await store.flush();

    store.save('new-a', 'new A', const []);
    final drafts = container.read(draftStoreProvider).drafts;
    expect(drafts, hasLength(DraftStore.limit));
    expect(drafts['new-a']?.text, 'new A');
    expect(drafts.containsKey('saved-0'), isFalse);
    expect(drafts['new-a']!.updatedAt.isBefore(drafts['saved-29']!.updatedAt), isTrue);
    await store.flush();

    container.dispose();
    container = ProviderContainer();
    store = container.read(draftStoreProvider.notifier);
    await store.flush();
    expect(container.read(draftStoreProvider).drafts['new-a']?.text, 'new A');
    store.save('new-b', 'new B', const []);
    await store.flush();

    final restored = container.read(draftStoreProvider).drafts;
    expect(restored, hasLength(DraftStore.limit));
    expect(restored['new-a']?.text, 'new A');
    expect(restored['new-b']?.text, 'new B');
    expect(restored.containsKey('saved-1'), isFalse);
  });

  test('editing a retained draft keeps it when another draft is added', () async {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final store = container.read(draftStoreProvider.notifier);
    await store.flush();

    store.save('saved-0', 'edited text', const []);
    expect(container.read(draftStoreProvider).drafts, hasLength(DraftStore.limit));
    store.save('new-a', 'new A', const []);
    await store.flush();

    final drafts = container.read(draftStoreProvider).drafts;
    expect(drafts, hasLength(DraftStore.limit));
    expect(drafts['saved-0']?.text, 'edited text');
    expect(drafts['new-a']?.text, 'new A');
    expect(drafts.containsKey('saved-1'), isFalse);
  });

  test('edits made before restore keep their place at the limit', () async {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final store = container.read(draftStoreProvider.notifier);
    store.save('saved-0', 'edited before restore', const []);
    store.save('new-a', 'new before restore', const []);
    await store.flush();

    final drafts = container.read(draftStoreProvider).drafts;
    expect(drafts, hasLength(DraftStore.limit));
    expect(drafts['saved-0']?.text, 'edited before restore');
    expect(drafts['new-a']?.text, 'new before restore');
    expect(drafts.containsKey('saved-1'), isFalse);
  });
}
