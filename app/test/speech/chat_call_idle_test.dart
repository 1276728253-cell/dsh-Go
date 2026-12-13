import 'dart:async';

import 'package:dsh_app/speech/call/chat_call.dart';
import 'package:dsh_app/state/attachments.dart';
import 'package:dsh_app/state/chat_state.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

const _question = UserQuestionRequest(
  eventId: 'question',
  sessionId: 'session',
  questions: [UserQuestion(id: 'choice', question: 'Which one?')],
);
const _first = AssistantChatItem(id: 'first', text: 'first reply', reasoning: '');
const _second = AssistantChatItem(id: 'second', text: 'second reply', reasoning: '');

void main() {
  for (final answering in [false, true]) {
    test('a finished ${answering ? 'answer' : 'prompt'} ACK cannot time out the next turn', () {
      _withCall((clock, rig) {
        unawaited(rig.call.send('first'));
        clock.flushMicrotasks();
        expect(rig.chat.kinds, [answering ? 'answer' : 'prompt']);
        rig.chat.publish(const ChatState(running: true, items: [_first]));
        rig.chat.publish(const ChatState(items: [_first]));
        clock.flushMicrotasks();
        expect(rig.replies, [('first reply', false), ('first reply', true)]);

        // The follow finishes independently of the HTTP acknowledgement.
        rig.chat.sends.first.complete(true);
        clock.flushMicrotasks();
        rig.replies.clear();
        clock.elapse(const Duration(seconds: 80));
        unawaited(rig.call.send('second'));
        clock.flushMicrotasks();
        expect(rig.chat.kinds.last, 'prompt');
        clock.elapse(const Duration(seconds: 10));
        expect(rig.replies, isEmpty);

        rig.chat.publish(const ChatState(running: true, items: [_first, _second]));
        rig.chat.publish(const ChatState(items: [_first, _second]));
        rig.chat.sends.last.complete(true);
        clock.flushMicrotasks();
        expect(rig.replies, [('second reply', false), ('second reply', true)]);
      }, initial: ChatState(running: answering, questions: answering ? [_question] : const []));
    });
  }

  test('a failed old send keeps its result without retiring the new reply', () {
    _withCall((clock, rig) {
      final results = <bool>[];
      unawaited(rig.call.send('old').then(results.add));
      clock.flushMicrotasks();
      unawaited(rig.call.send('current'));
      clock.flushMicrotasks();
      rig.chat.sends.first.complete(false);
      clock.flushMicrotasks();
      expect(results, [false]);

      rig.chat.publish(const ChatState(running: true, items: [_second]));
      rig.chat.publish(const ChatState(items: [_second]));
      rig.chat.sends.last.complete(true);
      clock.flushMicrotasks();
      expect(rig.replies, [('second reply', false), ('second reply', true)]);
    });
  });

  test('an accepted turn that never starts still ends after ninety seconds', () {
    _withCall((clock, rig) {
      unawaited(rig.call.send('silent'));
      clock.flushMicrotasks();
      rig.chat.sends.single.complete(true);
      clock.flushMicrotasks();
      clock.elapse(const Duration(seconds: 89));
      expect(rig.replies, isEmpty);
      clock.elapse(const Duration(seconds: 1));
      expect(rig.replies, [('', true)]);
      rig.chat.publish(const ChatState(running: true, items: [_second]));
      clock.flushMicrotasks();
      expect(rig.replies, [('', true)]);
    });
  });
}

void _withCall(void Function(FakeAsync clock, _Rig rig) run, {ChatState initial = const ChatState()}) {
  fakeAsync((clock) {
    final rig = _Rig(initial);
    try {
      run(clock, rig);
    } finally {
      rig.dispose();
      clock.flushMicrotasks();
    }
  });
}

class _Rig {
  _Rig(ChatState initial) : chat = _Chat(initial) {
    container = ProviderContainer(
      overrides: [chatProvider('session').overrideWith(() => chat), activeHostProvider.overrideWith(_Host.new)],
    );
    call = ChatCallConversation(container, () async => 'session');
    subscription = call.replies.listen((reply) => replies.add((reply.text, reply.done)));
  }

  final _Chat chat;
  late final ProviderContainer container;
  late final ChatCallConversation call;
  late final StreamSubscription<Object?> subscription;
  final replies = <(String, bool)>[];

  void dispose() {
    unawaited(subscription.cancel());
    call.dispose();
    container.dispose();
  }
}

class _Host extends ActiveHostController {
  @override
  HostRef build() => HostRef.local;
}

class _Chat extends ChatController {
  _Chat(this.initial) : super('session');

  final ChatState initial;
  final sends = <Completer<bool>>[];
  final kinds = <String>[];

  @override
  ChatState build() => initial;

  void publish(ChatState next) => state = next;

  Future<bool> _send(String kind) {
    kinds.add(kind);
    final pending = Completer<bool>();
    sends.add(pending);
    return pending.future;
  }

  @override
  Future<bool> send(
    String text, {
    List<DraftAttachment> attachments = const [],
    SendMode mode = SendMode.now,
    bool verbatim = false,
    String? originalRequestId,
    Future<bool> Function(String requestId)? beforeDeliver,
    bool Function()? deliveryAllowed,
  }) => _send('prompt');

  @override
  Future<bool> answer(UserQuestionRequest request, List<QuestionAnswer> answers) => _send('answer');
}
