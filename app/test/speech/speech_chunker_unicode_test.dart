import 'dart:convert';

import 'package:dsh_app/speech/speech_out.dart';
import 'package:flutter_test/flutter_test.dart';

List<String> _takeAll(String text, {required int max, int first = 8}) {
  final chunker = SpeechChunker(first: first, max: max)..add(text);
  return [...chunker.take(), ...chunker.take(final_: true)];
}

List<String> _utf8RoundTrip(List<String> pieces) => [for (final piece in pieces) utf8.decode(utf8.encode(piece))];

void main() {
  test('production hard limits keep a supplementary character whole in each piece', () {
    final inputs = {
      for (final max in [300, 200]) max: '${List.filled(max - 1, '文').join()}\u{20000}字',
    };
    // Collect both production-sized cases before any assertion, including the
    // per-piece encoding that exposes a split which String.join could hide.
    final pieces = {for (final entry in inputs.entries) entry.key: _takeAll(entry.value, max: entry.key)};
    final encoded = {for (final entry in pieces.entries) entry.key: _utf8RoundTrip(entry.value)};
    for (final entry in pieces.entries) {
      expect(entry.value.join(), inputs[entry.key]);
      expect(entry.value.every((piece) => piece.length <= entry.key), isTrue);
    }
    expect(encoded, pieces, reason: 'Each independently spoken piece must survive UTF-8 without replacement.');
  });

  test('a limit of one admits a two-unit scalar and makes progress', () {
    const text = '\u{20000}';
    final pieces = _takeAll(text, max: 1);
    // A supplementary scalar cannot fit in one UTF-16 unit. This is the one
    // minimal exception to the budget, so it is preserved instead of stalling.
    expect(pieces, [text]);
    expect(pieces.single.length, 2);
    expect(_utf8RoundTrip(pieces), pieces);
  });

  test('BMP text keeps the existing pause preference and hard limit', () {
    const text = '这是一个非常非常长的句子，里面没有句号一直说下去一直说下去';
    final pieces = _takeAll(text, first: 4, max: 20);
    expect(pieces.first, endsWith('，'));
    expect(pieces.every((piece) => piece.length <= 20), isTrue);
    expect(_utf8RoundTrip(pieces), pieces);
    expect(pieces.join(), text);
  });
}
