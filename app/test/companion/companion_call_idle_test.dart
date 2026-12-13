import 'dart:async';

import 'package:dsh_app/companion/companion_call.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('a reply that finishes before send settles cannot time out the next turn', () {
    fakeAsync((clock) {
      final sends = <Completer<bool>>[];
      final call = CompanionCallConversation((_) {
        final sent = Completer<bool>();
        sends.add(sent);
        return sent.future;
      }, () async {});
      final replies = <(String, bool)>[];
      final sub = call.replies.listen((reply) => replies.add((reply.text, reply.done)));

      unawaited(call.send('first'));
      // The room publishes its finished reply before submit returns.
      call.reply('first reply', running: false);
      sends.first.complete(true);
      clock.flushMicrotasks();
      expect(replies, [('first reply', false), ('first reply', true)]);
      replies.clear();

      clock.elapse(const Duration(seconds: 80));
      unawaited(call.send('second'));
      clock.elapse(const Duration(seconds: 10));
      expect(replies, isEmpty);
      call.reply('second reply', running: false);
      sends.last.complete(true);
      clock.flushMicrotasks();
      expect(replies, [('second reply', false), ('second reply', true)]);

      unawaited(sub.cancel());
      call.dispose();
      clock.flushMicrotasks();
    });
  });

  test('an interrupted send settling late cannot time out the current turn', () {
    fakeAsync((clock) {
      final sends = <Completer<bool>>[];
      final call = CompanionCallConversation((_) {
        final sent = Completer<bool>();
        sends.add(sent);
        return sent.future;
      }, () async {});
      final replies = <(String, bool)>[];
      final sub = call.replies.listen((reply) => replies.add((reply.text, reply.done)));

      unawaited(call.send('interrupted'));
      unawaited(call.interrupt());
      clock.flushMicrotasks();
      unawaited(call.send('current'));
      // Stopping the room starts its drain without waiting for the old send.
      sends.first.complete(true);
      clock.flushMicrotasks();
      clock.elapse(const Duration(seconds: 90));
      expect(replies, isEmpty);
      call.reply('current reply', running: false);
      sends.last.complete(true);
      clock.flushMicrotasks();
      expect(replies, [('current reply', false), ('current reply', true)]);

      unawaited(sub.cancel());
      call.dispose();
      clock.flushMicrotasks();
    });
  });

  test('an accepted turn with no reply still finishes after ninety seconds', () {
    fakeAsync((clock) {
      final call = CompanionCallConversation((_) async => true, () async {});
      final replies = <(String, bool)>[];
      final sub = call.replies.listen((reply) => replies.add((reply.text, reply.done)));

      unawaited(call.send('silent'));
      clock.flushMicrotasks();
      clock.elapse(const Duration(seconds: 89));
      expect(replies, isEmpty);
      clock.elapse(const Duration(seconds: 1));
      expect(replies, [('', true)]);
      call.reply('too late', running: false);
      clock.flushMicrotasks();
      expect(replies, [('', true)]);

      unawaited(sub.cancel());
      call.dispose();
      clock.flushMicrotasks();
    });
  });
}
