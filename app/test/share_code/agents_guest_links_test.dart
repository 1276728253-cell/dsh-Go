import 'dart:convert';
import 'dart:io';

import 'package:dsh_app/share_code/guest_fs.dart';
import 'package:dsh_app/share_code/profile_export.dart';
import 'package:dsh_app/share_code/share_codec.dart';
import 'package:dsh_app/share_code/share_import.dart';
import 'package:dsh_app/share_code/share_models.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fake_engine.dart';

const _slot = GuestFs.importedAgentsMd;
const _managed = '$managedAgentsMarker -->\nManaged instructions.\n';
const _before = 'Use short paragraphs.\n';
const _incoming = 'Keep answers concise.\n';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('dsh/files');
  final messenger = TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  late GuestFs fs;
  late DshClient client;
  late ImportTarget target;
  late Map<String, String> sources;

  setUp(() {
    fs = tempGuest();
    client = DshClient.withCarrier(FakeEngine());
    target = ImportTarget(HostConnection(client: client, isLocal: true), isActive: false);
    sources = {};
    writeGuest(fs, '${GuestFs.dshHome}/AGENTS.md', _managed);
    messenger.setMockMethodCallHandler(channel, (call) async {
      expect(call.method, 'resolveGuest');
      return sources[call.arguments['path']];
    });
  });

  tearDown(() async {
    messenger.setMockMethodCallHandler(channel, null);
    try {
      await client.close();
    } finally {
      fs.root.parent.deleteSync(recursive: true);
    }
  });

  // The platform mock maps a supported opaque-leaf layout to its source.
  // It does not execute Android or tawc's hard-link emulation.
  File opaque(String path, String token, List<int> bytes) {
    final original = fs.file(path);
    original.parent.createSync(recursive: true);
    if (original.existsSync()) original.deleteSync();
    final object = File('${fs.root.parent.path}/tawcroot/link/$token');
    object.parent.createSync(recursive: true);
    object.writeAsBytesSync(bytes);
    File('${object.path}.cnt').writeAsStringSync('0000000002\n');
    Link(original.path).createSync('tawcroot:link:$token');
    Link(fs.file('/root/backup-$token').path).createSync('tawcroot:link:$token');
    sources[original.path] = object.path;
    return object;
  }

  Future<ImportPlan> plan() => planImport(
    decodeShareCode(encodeShareCode(const ProfileShare(agentsMd: _incoming))),
    target,
    net: FakeShareNet(),
    fs: fs,
  );

  List<File> backups() {
    final root = fs.dir('${GuestFs.dshHome}/backups');
    if (!root.existsSync()) return [];
    return root
        .listSync(recursive: true, followLinks: false)
        .whereType<File>()
        .where((file) => file.uri.pathSegments.last == 'AGENTS.md')
        .toList();
  }

  test('guest-linked AGENTS is offered as a replacement and exported without managed content', () async {
    final bytes = {'1': utf8.encode(_before), '2': utf8.encode(_managed)};
    final objects = {
      '1': opaque(_slot, '1', bytes['1']!),
      '2': opaque('${GuestFs.dshHome}/AGENTS.md', '2', bytes['2']!),
    };
    final changes = await plan();
    final change = changes.section(ImportSection.agentsMd).single;
    expect(change.kind, ChangeKind.change);
    expect(change.actionable, isTrue);
    expect(changes.defaultSelection, isNot(contains('agents-md')));

    final source = await loadProfileExport(client, hostLabel: 'sender', isLocal: true, fs: fs);
    expect(source.defaultSelection, isNot(contains('agents-md')));
    final shared = decodeShareCode(encodeShareCode(source.build({'agents-md'}))) as ProfileShare;
    expect(shared.agentsMd, _before);

    final unselected = await applyImport(changes, changes.defaultSelection, fs: fs);
    expect(unselected.statuses, isEmpty);
    expect(backups(), isEmpty);
    expect(Link(fs.file(_slot).path).targetSync(), 'tawcroot:link:1');

    final result = await applyImport(changes, {'agents-md'}, fs: fs, now: () => DateTime.utc(2026, 12, 12, 9));
    expect(result.statuses['agents-md']!.state, ImportStepState.done);
    expect(fs.file(_slot).readAsStringSync(), _incoming);
    expect(backups().single.readAsBytesSync(), bytes['1']);
    expect(Link(fs.file('${GuestFs.dshHome}/AGENTS.md').path).targetSync(), 'tawcroot:link:2');
    for (final entry in objects.entries) {
      expect(entry.value.readAsBytesSync(), bytes[entry.key]);
      expect(File('${entry.value.path}.cnt').readAsStringSync(), '0000000002\n');
      expect(Link(fs.file('/root/backup-${entry.key}').path).targetSync(), 'tawcroot:link:${entry.key}');
    }
  });

  for (final sample in <String, List<int>>{
    'BOM': [0xef, 0xbb, 0xbf, ...utf8.encode(_before)],
    'invalid UTF-8': [0xff, 0xfe, 0x41, 0x00],
  }.entries) {
    test('guest-linked ${sample.key} is backed up as original bytes', () async {
      final object = opaque(_slot, '3', sample.value);
      final changes = await plan();
      expect(changes.defaultSelection, isNot(contains('agents-md')));
      final result = await applyImport(changes, {'agents-md'}, fs: fs);

      expect(result.statuses['agents-md']!.state, ImportStepState.done);
      expect(fs.file(_slot).readAsStringSync(), _incoming);
      expect(backups().single.readAsBytesSync(), sample.value);
      expect(object.readAsBytesSync(), sample.value);
      expect(File('${object.path}.cnt').readAsStringSync(), '0000000002\n');
      expect(Link(fs.file('/root/backup-3').path).targetSync(), 'tawcroot:link:3');
    });
  }

  for (final failure in ['null', 'platform error']) {
    test('an existing guest source with resolver $failure is not replaced', () async {
      final original = utf8.encode(_before);
      final object = opaque(_slot, '4', original);
      messenger.setMockMethodCallHandler(channel, (call) async {
        expect(call.method, 'resolveGuest');
        expect(call.arguments['path'], fs.file(_slot).path);
        if (failure == 'platform error') throw PlatformException(code: 'unavailable');
        return null;
      });

      expect(await fs.readImportedAgentsMd(), isNull);
      expect(await fs.readUserAgentsMd(), isNull);
      final changes = await plan();
      final result = await applyImport(changes, {'agents-md'}, fs: fs);

      expect(result.statuses['agents-md']!.state, ImportStepState.failed);
      expect(Link(fs.file(_slot).path).targetSync(), 'tawcroot:link:4');
      expect(backups(), isEmpty);
      expect(object.readAsBytesSync(), original);
      expect(File('${object.path}.cnt').readAsStringSync(), '0000000002\n');
      expect(Link(fs.file('/root/backup-4').path).targetSync(), 'tawcroot:link:4');
    });
  }
}
