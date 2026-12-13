import 'dart:async';

import 'package:dsh_app/speech/call/voice_call.dart';
import 'package:dsh_app/speech/speech_audio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'speech_fakes.dart';

class _PendingConversation extends FakeConversation {
  final answers = <Completer<bool>>[];

  @override
  Future<bool> send(String text) {
    sent.add(text);
    final answer = Completer<bool>();
    answers.add(answer);
    return answer.future;
  }
}

class _Rig {
  final audio = FakeAudio();
  final cloud = FakeCloud();
  final conversation = _PendingConversation();
  final outs = <FakeOut>[];
  late final call = VoiceCallController(
    audio: audio,
    conversation: conversation,
    recognizer: () async => cloud,
    voice: () {
      final out = FakeOut();
      outs.add(out);
      return out;
    },
    choices: () async => (bargeIn: true, speaker: true, spokenHint: null, pause: CallPause.quick),
  );

  Future<void> say(String text) async {
    cloud.text = text;
    audio.emit(const SpeechStart(over: false));
    audio.emit(Utterance(Uint8List(44 + 32000), const Duration(seconds: 1)));
    await pumpEventQueue();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('an old send failure cannot end the next utterance while it is being recognized', () async {
    final rig = _Rig();
    addTearDown(rig.call.dispose);
    await rig.call.start();
    await rig.say('第一句');
    expect(rig.conversation.sent, ['第一句']);

    // A prompt ACK can still be pending when the microphone captures another
    // utterance. Keep its ASR pending too: the reply turn has not advanced yet.
    final recognition = Completer<void>();
    rig.cloud.wait = recognition.future;
    await rig.say('第二句');
    expect(rig.cloud.heard, hasLength(2));
    expect(rig.call.turns.single.you, '第一句');
    expect(rig.call.phase, CallPhase.thinking);

    rig.conversation.answers.first.complete(false);
    await pumpEventQueue();
    expect(rig.call.phase, CallPhase.thinking);
    expect(rig.call.error, isNull);

    recognition.complete();
    await pumpEventQueue();
    expect(rig.conversation.sent, ['第一句', '第二句']);
    rig.conversation.answers.last.complete(true);
    await pumpEventQueue();
    rig.conversation.reply('第二句的回复', done: true);
    expect(rig.call.reply, '第二句的回复');
    expect(rig.outs.single.added, ['第二句的回复']);
    expect(rig.outs.single.finished, isTrue);
  });

  test('a failure of the current send still returns to listening and reports why', () async {
    final rig = _Rig();
    addTearDown(rig.call.dispose);
    await rig.call.start();
    await rig.say('没有发出去');

    rig.conversation.answers.single.complete(false);
    await pumpEventQueue();
    expect(rig.call.phase, CallPhase.listening);
    expect(rig.call.error, isA<CallSendFailed>());
    rig.conversation.reply('不该朗读的回复', done: true);
    expect(rig.outs, isEmpty);
  });
}
