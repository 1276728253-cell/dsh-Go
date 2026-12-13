import '../companion/companion_voice_source.dart';

/// An explicit request setting for OH speech callers.
/// This object is not a replacement for the app's persisted settings model.
class OhosSpeechVoiceSettings extends CompanionVoiceSettings {
  const OhosSpeechVoiceSettings({this.voice = 'stella'});
  final String voice;
  @override
  String get deepseekVoice => voice;
}

extension SpeechVoiceCompatibility on CompanionVoiceSettings {
  bool get usesDeepSeekSpeech => this is OhosSpeechVoiceSettings || source.name == 'deepseek';
}
