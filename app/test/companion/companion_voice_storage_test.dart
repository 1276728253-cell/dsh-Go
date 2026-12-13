import 'dart:async';
import 'dart:io';

import 'package:dsh_app/companion/companion_voice.dart';
import 'package:dsh_app/companion/companion_voice_source.dart';
import 'package:dsh_app/state/android_features.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _channel = MethodChannel('dsh/companion_voice');
const _settings = CompanionVoiceSettings(on: true, source: CompanionVoiceSource.openai);

Uint8List _wav() {
  final data = ByteData(48);
  void text(int at, String value) {
    for (var i = 0; i < value.length; i++) {
      data.setUint8(at + i, value.codeUnitAt(i));
    }
  }

  text(0, 'RIFF');
  data.setUint32(4, 40, Endian.little);
  text(8, 'WAVE');
  text(12, 'fmt ');
  data.setUint32(16, 16, Endian.little);
  data.setUint16(20, 1, Endian.little);
  data.setUint16(22, 1, Endian.little);
  data.setUint32(24, 24000, Endian.little);
  data.setUint32(28, 48000, Endian.little);
  data.setUint16(32, 2, Endian.little);
  data.setUint16(34, 16, Endian.little);
  text(36, 'data');
  data.setUint32(40, 4, Endian.little);
  return data.buffer.asUint8List();
}

Future<Object?> _outcome(Future<String?> future) =>
    future.then<Object?>((value) => value, onError: (Object error) => error);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Directory root;
  late List<MethodCall> calls;
  late List<Uint8List> admitted;
  late int requests;
  final wav = _wav();

  setUp(() {
    root = Directory.systemTemp.createTempSync('companion-preview-storage-');
    calls = [];
    admitted = [];
    requests = 0;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (call) async {
      calls.add(call);
      if (call.method == 'play') {
        admitted.add(await File((call.arguments as Map)['path'] as String).readAsBytes());
        return true;
      }
      return null;
    });
  });
  tearDown(() async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, null);
    if (await root.exists()) await root.delete(recursive: true);
  });

  CompanionSpeaker speaker(Future<Directory> Function() folder) {
    final container = ProviderContainer(
      overrides: [
        operatingSystemProvider.overrideWithValue('android'),
        companionVoiceFolderProvider.overrideWithValue(folder),
        companionVoiceClientProvider.overrideWithValue(
          () => MockClient((request) async {
            requests++;
            expect(request.url.path, endsWith('/audio/speech'));
            return http.Response.bytes(wav, 200);
          }),
        ),
      ],
    );
    addTearDown(container.dispose);
    return container.read(companionSpeakerProvider);
  }

  test('preview returns a storage failure and the same speaker can retry after the folder recovers', () async {
    final folder = Directory('${root.path}/audio')..createSync();
    await folder.delete();
    final voice = speaker(() async => folder);
    // Use the real File.writeAsBytes failure, not a mocked writer or thrown reason.
    final first = await _outcome(voice.preview(_settings, '试听。'));
    final playsAfterFailure = calls.where((call) => call.method == 'play').length;
    expect(await folder.exists(), isFalse);
    await folder.create();
    expect(await voice.preview(_settings, '再试听。'), isNull);
    expect(requests, 2);
    expect(playsAfterFailure, 0);
    expect(calls.where((call) => call.method == 'play'), hasLength(1));
    expect(admitted.single, wav);
    print('VOICE_STORAGE_CONTROL first=${first.runtimeType}:$first retry=ok requests=$requests');
    expect(first, 'audio storage unavailable');
  });

  test('stop wins over a storage failure after the preview folder wait', () async {
    final folder = Directory('${root.path}/audio')..createSync();
    await folder.delete();
    final entered = Completer<void>();
    final ready = Completer<Directory>();
    final voice = speaker(() {
      entered.complete();
      return ready.future;
    });
    final result = _outcome(voice.preview(_settings, '停止这次试听。'));
    await entered.future;
    voice.stop();
    ready.complete(folder);
    final outcome = await result;
    expect(requests, 1);
    expect(calls.where((call) => call.method == 'play'), isEmpty);
    expect(await folder.exists(), isFalse);
    print('VOICE_STORAGE_CANCEL outcome=${outcome.runtimeType}:$outcome requests=$requests');
    expect(outcome, 'cancelled');
  });
}
