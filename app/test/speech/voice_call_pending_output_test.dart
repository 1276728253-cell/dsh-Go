import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dsh_app/speech/call/voice_call.dart';
import 'package:dsh_app/speech/deepseek_speech.dart';
import 'package:dsh_app/speech/speech_audio.dart';
import 'package:dsh_app/speech/speech_out.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'speech_fakes.dart';

const _firstReply = '这是第一句回答。';
const _nextReply = '这是第二句回答。';
const _firstPcm = [11, 0, 12, 0];
const _nextPcm = [21, 0, 22, 0];

Map<String, Object?> _wire(String text) => {
  'method': 'POST',
  'url': 'https://api.deepseek.com/v1/tools/tts',
  'body': {'text': text, 'voice_id': 'tide', 'format': 'pcm', 'filter_markdown': true},
};

class _Rig {
  _Rig() {
    call = VoiceCallController(
      audio: audio,
      conversation: conversation,
      recognizer: () async => cloud,
      voice: () {
        final speech = DirectDeepSeekSpeech('test-key', client: () => MockClient(_respond));
        final out = DeepSeekOut(() async => speech, audio, voice: 'tide', call: true);
        outs.add(out);
        return out;
      },
      choices: () async => (bargeIn: true, speaker: true, spokenHint: null, pause: CallPause.normal),
    );
  }

  final audio = FakeAudio();
  final cloud = FakeCloud();
  final conversation = FakeConversation();
  final outs = <DeepSeekOut>[];
  final requests = <Map<String, Object?>>[];
  final firstResponse = Completer<http.Response>();
  late final VoiceCallController call;

  Future<http.Response> _respond(http.Request request) async {
    final body = jsonDecode(request.body) as Map<String, dynamic>;
    requests.add({'method': request.method, 'url': request.url.toString(), 'body': body});
    // A normal HTTP response is delayed until the next utterance has settled.
    // The production DirectDeepSeekSpeech stream owns these actual PCM bytes.
    if (body['text'] == _firstReply) return firstResponse.future;
    return http.Response.bytes(_nextPcm, 200);
  }

  Future<void> say(String text) async {
    cloud.text = text;
    audio.emit(const SpeechStart(over: false));
    audio.emit(Utterance(deepSeekWav(Uint8List(32000), rate: 16000), const Duration(seconds: 1)));
    await pumpEventQueue();
  }

  Future<DeepSeekOut> firstReplyPending() async {
    await call.start();
    await say('先回答第一句');
    conversation.reply(_firstReply, done: true);
    await pumpEventQueue();
    expect(conversation.sent, ['先回答第一句']);
    expect(requests, [_wire(_firstReply)]);
    expect(outs, hasLength(1));
    expect(outs.single.ended, isFalse);
    expect(call.phase, CallPhase.thinking);
    expect(audio.written, isEmpty);
    expect(firstResponse.isCompleted, isFalse);
    return outs.single;
  }

  void releaseFirst() {
    if (!firstResponse.isCompleted) firstResponse.complete(http.Response.bytes(_firstPcm, 200));
  }

  Future<void> dispose() async {
    call.dispose();
    releaseFirst();
    await pumpEventQueue();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a new utterance retires a finished reply still waiting for its first PCM', () async {
    final rig = _Rig();
    addTearDown(rig.dispose);
    final first = await rig.firstReplyPending();

    await rig.say('接着回答第二句');
    expect(rig.conversation.sent, ['先回答第一句', '接着回答第二句']);
    rig.conversation.reply(_nextReply, done: true);
    await pumpEventQueue();

    expect(rig.outs, hasLength(2));
    final next = rig.outs.last;
    expect(identical(first, next), isFalse);
    expect(next.id, isNot(first.id));
    expect(first.ended, isTrue);
    expect(rig.requests, [_wire(_firstReply), _wire(_nextReply)]);
    expect(rig.audio.calls.where((c) => c.startsWith('open:')), ['open:${next.id}:call=true']);
    expect(rig.audio.written, {next.id: _nextPcm});
    expect(rig.audio.calls, contains('end:${next.id}'));

    rig.audio.emit(PlayEvent(next.id, PlayPhase.start));
    await pumpEventQueue();
    expect(rig.call.phase, CallPhase.speaking);
    rig.releaseFirst();
    await pumpEventQueue();
    expect(rig.requests, [_wire(_firstReply), _wire(_nextReply)]);
    expect(rig.audio.calls.where((c) => c.startsWith('open:')), ['open:${next.id}:call=true']);
    expect(rig.audio.written, {next.id: _nextPcm});
    expect(rig.call.phase, CallPhase.speaking);
    expect(rig.call.error, isNull);

    rig.audio.emit(PlayEvent(next.id, PlayPhase.done));
    await pumpEventQueue();
    expect(next.ended, isTrue);
    expect(rig.call.phase, CallPhase.listening);
    expect(rig.call.caption, _nextReply);
  });

  test('empty recognition leaves a pending reply available to play', () async {
    final rig = _Rig();
    addTearDown(rig.dispose);
    final first = await rig.firstReplyPending();

    await rig.say('');
    expect(rig.conversation.sent, ['先回答第一句']);
    expect(rig.outs, [first]);
    expect(first.ended, isFalse);
    expect(rig.audio.written, isEmpty);
    expect(rig.requests, [_wire(_firstReply)]);

    rig.releaseFirst();
    await pumpEventQueue();
    expect(rig.requests, [_wire(_firstReply)]);
    expect(rig.audio.calls.where((c) => c.startsWith('open:')), ['open:${first.id}:call=true']);
    expect(rig.audio.written, {first.id: _firstPcm});
    expect(rig.audio.calls, contains('end:${first.id}'));
    rig.audio.emit(PlayEvent(first.id, PlayPhase.start));
    await pumpEventQueue();
    rig.audio.emit(PlayEvent(first.id, PlayPhase.done));
    await pumpEventQueue();
    expect(first.ended, isTrue);
    expect(rig.call.phase, CallPhase.listening);
    expect(rig.call.caption, _firstReply);
  });
}
