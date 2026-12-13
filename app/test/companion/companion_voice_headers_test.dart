import 'dart:convert';

import 'package:dsh_app/companion/companion_voice_source.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  const words = '她说"你好"\n然后笑了';
  const audioBytes = [0xFF, 0xFB, 0x90, 0x00];
  const template = '{"text": "{text}", "lang": "zh"}';

  test('custom POST keeps an explicit content type regardless of header name case', () async {
    const contentType = 'application/vnd.example+json; charset=utf-8';
    final receivedTypes = <String, String?>{};
    for (final name in ['content-type', 'Content-Type', 'cOnTeNt-TyPe']) {
      late http.Request sent;
      final client = MockClient((request) async {
        sent = request;
        return http.Response.bytes(audioBytes, 200);
      });
      addTearDown(client.close);
      final settings = CompanionVoiceSettings(
        source: CompanionVoiceSource.custom,
        customUrl: 'https://voice.example/tts',
        customHeaders: '$name: $contentType\nX-Voice: MiXeD-Voice',
        customBody: template,
      );

      final audio = await fetchCompanionVoice(settings, words, client);
      expect(sent.method, 'POST');
      expect(sent.url, Uri.parse('https://voice.example/tts'));
      expect(sent.headers['x-voice'], 'MiXeD-Voice');
      expect(jsonDecode(sent.body), {'text': words, 'lang': 'zh'});
      expect(audio.bytes, audioBytes);
      expect(audio.ext, 'mp3');
      receivedTypes[name] = sent.headers['content-type'];
    }
    expect(receivedTypes, {'content-type': contentType, 'Content-Type': contentType, 'cOnTeNt-TyPe': contentType});
  });

  test('custom POST defaults to JSON when no content type is supplied', () async {
    late http.Request sent;
    final client = MockClient((request) async {
      sent = request;
      return http.Response.bytes(audioBytes, 200);
    });
    addTearDown(client.close);
    const settings = CompanionVoiceSettings(
      source: CompanionVoiceSource.custom,
      customUrl: 'https://voice.example/tts',
      customHeaders: 'X-Voice: MiXeD-Voice',
      customBody: template,
    );

    final audio = await fetchCompanionVoice(settings, words, client);
    expect(sent.method, 'POST');
    expect(sent.url, Uri.parse('https://voice.example/tts'));
    expect(sent.headers['x-voice'], 'MiXeD-Voice');
    expect(sent.headers['content-type']?.split(';').first.trim(), 'application/json');
    expect(jsonDecode(sent.body), {'text': words, 'lang': 'zh'});
    expect(audio.bytes, audioBytes);
    expect(audio.ext, 'mp3');
  });
}
