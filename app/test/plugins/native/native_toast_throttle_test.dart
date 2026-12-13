import 'package:dsh_app/plugins/native/native_effects.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('toasts wait for the full interval', () {
    final throttle = ToastThrottle();
    final now = DateTime.utc(2026, 12, 14, 12);

    expect(throttle.allow('a', now), isTrue);
    expect(throttle.allow('a', now.add(const Duration(seconds: 1))), isFalse);
    expect(throttle.allow('a', now.add(const Duration(microseconds: 1999999))), isFalse);
    expect(throttle.allow('a', now.add(const Duration(seconds: 2))), isTrue);
  });

  test('each plugin has its own toast interval', () {
    final throttle = ToastThrottle();
    final now = DateTime.utc(2026, 12, 14, 12);

    expect(throttle.allow('a', now), isTrue);
    expect(throttle.allow('b', now.add(const Duration(seconds: 1))), isTrue);
    expect(throttle.allow('a', now.add(const Duration(seconds: 2))), isTrue);
    expect(throttle.allow('b', now.add(const Duration(seconds: 2))), isFalse);
    expect(throttle.allow('b', now.add(const Duration(seconds: 3))), isTrue);
  });

  test('a fresh tap after a clock rollback starts a new toast interval', () {
    final throttle = ToastThrottle();
    final previous = DateTime.utc(2026, 12, 14, 12);
    expect(throttle.allow('a', previous), isTrue);

    final tappedAt = previous.subtract(const Duration(minutes: 1));
    final arrived = tappedAt.add(const Duration(milliseconds: 20));
    const toast = ToastEffect('输入框里有 2 个字');

    // The old gesture is still rejected; only the newly captured tap is fresh.
    expect(nativeTapIsFresh(previous, arrived), isFalse);
    expect(effectsInWindow([toast], tappedAt: previous, now: arrived), isEmpty);
    expect(nativeTapIsFresh(tappedAt, arrived), isTrue);
    expect(effectsInWindow([toast], tappedAt: tappedAt, now: arrived), [toast]);

    expect(throttle.allow('a', arrived), isTrue);
    expect(throttle.allow('a', arrived.add(const Duration(seconds: 1))), isFalse);
    expect(throttle.allow('a', arrived.add(const Duration(seconds: 2))), isTrue);
  });
}
