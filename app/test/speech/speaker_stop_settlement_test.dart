import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dsh_app/companion/companion_voice.dart';
import 'package:dsh_app/companion/companion_voice_source.dart';
import 'package:dsh_app/speech/deepseek_speech.dart';
import 'package:dsh_app/speech/read_aloud.dart';
import 'package:dsh_app/speech/speech_audio.dart';
import 'package:dsh_app/speech/speech_out.dart';
import 'package:dsh_app/speech/speech_settings.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _settings = CompanionVoiceSettings(
  source: CompanionVoiceSource.openai,
  openaiBase: 'https://tts.example/v1',
  openaiModel: 'voice-model',
  openaiVoice: 'voice-a',
);

class _VoiceSettings extends SpeechVoiceSettingsController {
  @override
  CompanionVoiceSettings build() => _settings;

  @override
  Future<CompanionVoiceSettings> ready() async => _settings;
}

// Observe submitted ids without replacing the real queue, fetch, stop or preview.
class _ObservedSpeaker extends CompanionSpeaker {
  _ObservedSpeaker(super.voice, super.client, super.folder);

  final lines = <({String id, String text})>[];

  @override
  void speak(String id, String text, {bool flush = false}) {
    lines.add((id: id, text: text));
    super.speak(id, text, flush: flush);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('dsh/companion_voice');
  final messenger = TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final wav = deepSeekWav(Uint8List.fromList([0, 0, 32, 0]));
  late Directory folder;
  late CompanionVoice nativeVoice;
  late List<String> played;
  late int stops;

  setUp(() {
    folder = Directory.systemTemp.createTempSync('speaker-stop-settlement');
    played = [];
    stops = 0;
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'ready') return true;
      if (call.method == 'stop') {
        stops++;
        // A pending fetch has no native id for a terminal receipt.
        return null;
      }
      if (call.method == 'play') {
        final args = call.arguments as Map;
        expect(await File(args['path'] as String).readAsBytes(), wav);
        played.add(args['id'] as String);
        return true;
      }
      fail('Unexpected native method: ${call.method}');
    });
    nativeVoice = CompanionVoice(channel);
  });

  tearDown(() async {
    nativeVoice.dispose();
    await _drain();
    messenger.setMockMethodCallHandler(channel, null);
    if (folder.existsSync()) folder.deleteSync(recursive: true);
  });

  Future<void> receipt(String type, String id) async {
    // Only an admitted file receives real native start/done-shaped callbacks.
    expect(played, contains(id));
    await messenger.handlePlatformMessage(
      channel.name,
      const StandardMethodCodec().encodeMethodCall(MethodCall('event', {'type': type, 'id': id})),
      (_) {},
    );
  }

  test('a shared preview settles read-aloud whose normal HTTP response is pending', () async {
    const original = '原来的朗读还在等待。';
    const preview = '试听新的声音。';
    final pending = Completer<http.Response>();
    final requests = <http.Request>[];
    final speaker = _ObservedSpeaker(
      nativeVoice,
      () => MockClient((request) async {
        requests.add(request);
        final text = _wire(request);
        if (text == original) return pending.future;
        expect(text, preview);
        return http.Response.bytes(wav, 200);
      }),
      () async => folder,
    );
    addTearDown(() {
      if (!pending.isCompleted) pending.complete(http.Response.bytes(wav, 200));
      speaker.dispose();
    });
    final audio = SpeechAudio();
    addTearDown(audio.dispose);
    final container = ProviderContainer(
      overrides: [
        speechVoiceSettingsProvider.overrideWith(_VoiceSettings.new),
        speechSpeakerProvider.overrideWithValue(speaker),
        speechAudioProvider.overrideWithValue(audio),
        deepSeekSpeechProvider.overrideWithValue(() async => null),
        deepSeekSpeechGapProvider.overrideWithValue(() => DeepSeekSpeechFailure.noCredential),
      ],
    );
    addTearDown(container.dispose);
    final errors = <Object>[];
    await container.read(readAloudProvider.notifier).toggle('message-a', original, onError: errors.add);
    await _until(() => requests.length == 1);
    expect(speaker.lines.single.text, original);
    final originalId = speaker.lines.single.id;
    expect(originalId, startsWith('r'));
    expect(container.read(readAloudProvider).phase, ReadAloudPhase.loading);
    expect(played, isEmpty);

    expect(await speaker.preview(_settings, preview), isNull);
    expect(requests.map(_wire), [original, preview]);
    final previewId = played.single;
    expect(previewId, startsWith('preview-'));
    expect(previewId, isNot(originalId));
    await receipt('start', previewId);
    await receipt('done', previewId);
    pending.complete(http.Response.bytes(wav, 200));
    await _drain();
    expect(played, [previewId]);
    expect(errors, isEmpty);
    // Baseline fails here after both real requests and native preview admission.
    expect(container.read(readAloudProvider).phase, ReadAloudPhase.idle);
    expect(container.read(readAloudProvider).id, isNull);
  });

  test('an output constructed before the old owner stops can acquire and play new text', () async {
    const original = '上一段还没有返回。';
    const next = '下一段应当正常播放。';
    final pending = Completer<http.Response>();
    final requests = <http.Request>[];
    final speaker = _ObservedSpeaker(
      nativeVoice,
      () => MockClient((request) async {
        requests.add(request);
        final text = _wire(request);
        if (text == original) return pending.future;
        expect(text, next);
        return http.Response.bytes(wav, 200);
      }),
      () async => folder,
    );
    addTearDown(() {
      if (!pending.isCompleted) pending.complete(http.Response.bytes(wav, 200));
      speaker.dispose();
    });
    expect(await speaker.ready(_settings), isTrue);
    final old = SpeakerOut(speaker);
    final oldEvents = <SpeechOutEvent>[];
    old.events.listen(oldEvents.add);
    old
      ..add(original)
      ..finish();
    await _until(() => requests.length == 1);
    final originalId = speaker.lines.single.id;
    expect(played, isEmpty);

    final playing = <bool>[];
    final fresh = SpeakerOut(speaker, onPlaying: playing.add);
    final freshEvents = <SpeechOutEvent>[];
    fresh.events.listen(freshEvents.add);
    addTearDown(fresh.stop);
    final stopsBefore = stops;
    old.stop();
    await _drain();
    expect(old.ended, isTrue);
    expect(stops, stopsBefore + 1);
    expect(oldEvents.whereType<SpeechOutDone>(), hasLength(1));
    expect(fresh.ended, isFalse);
    expect(freshEvents, isEmpty);

    fresh
      ..add(next)
      ..finish();
    await _until(() => played.isNotEmpty);
    expect(requests.map(_wire), [original, next]);
    final nextId = speaker.lines.last.id;
    expect(nextId, isNot(originalId));
    expect(played, [nextId]);
    await receipt('start', nextId);
    await receipt('done', nextId);
    pending.complete(http.Response.bytes(wav, 200));
    await _drain();
    expect(fresh.ended, isTrue);
    expect(fresh.heard, next);
    expect(freshEvents.whereType<SpeechOutStarted>(), hasLength(1));
    expect(freshEvents.whereType<SpeechOutDone>(), hasLength(1));
    expect(freshEvents.whereType<SpeechOutFailed>(), isEmpty);
    expect(playing, [true, false]);
    expect(played, [nextId]);
    old.stop();
    expect(stops, stopsBefore + 1);
    expect(oldEvents.whereType<SpeechOutDone>(), hasLength(1));
  });
}

String _wire(http.Request request) {
  expect(request.method, 'POST');
  expect(request.url, Uri.parse('https://tts.example/v1/audio/speech'));
  final body = jsonDecode(request.body) as Map;
  final text = body['input'] as String;
  expect(body, {'model': 'voice-model', 'input': text, 'voice': 'voice-a', 'response_format': 'wav'});
  return text;
}

Future<void> _until(bool Function() done) async {
  for (var i = 0; i < 200 && !done(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  expect(done(), isTrue, reason: 'The real request/play preparation must complete');
}

Future<void> _drain() async {
  for (var i = 0; i < 5; i++) {
    await Future<void>.delayed(Duration.zero);
  }
}
