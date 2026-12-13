import 'dart:convert';

import 'package:dsh_app/share_code/guest_fs.dart';
import 'package:dsh_app/share_code/profile_export.dart';
import 'package:dsh_app/share_code/share_codec.dart';
import 'package:dsh_app/share_code/share_import.dart';
import 'package:dsh_app/share_code/share_models.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fake_engine.dart';

const _id = 'skill:message-template';
const _root = '${GuestFs.skillsRoot}/message-template';
const _resource = 'template/message.yml';
const _skill = '''
---
name: message-template
description: Render the bundled YAML message template.
---
Read template/message.yml to render a message.
''';
// YAML's keep chomping indicator makes the extra trailing line part of the value.
const _oldResource = 'message: |+\n  hello\n';
const _newResource = 'message: |+\n  hello\n\n';

void main() {
  late GuestFs sender;
  late GuestFs receiver;
  late DshClient client;

  setUp(() {
    sender = tempGuest();
    receiver = tempGuest();
    client = DshClient.withCarrier(FakeEngine());
  });
  tearDown(() async {
    try {
      await client.close();
    } finally {
      sender.root.parent.deleteSync(recursive: true);
      receiver.root.parent.deleteSync(recursive: true);
    }
  });

  void writeSkill(GuestFs fs, String resource) {
    writeGuest(fs, '$_root/SKILL.md', _skill);
    writeGuest(fs, '$_root/$_resource', resource);
  }

  Future<ImportPlan> planFromShare(String resource) async {
    writeSkill(sender, resource);
    final source = await loadProfileExport(client, hostLabel: 'sender', isLocal: true, fs: sender);
    final exported = source.build({_id});
    final decoded = decodeShareCode(encodeShareCode(exported)) as ProfileShare;
    expect(decoded.skills.single.files[_resource], resource);
    return planImport(
      decoded,
      ImportTarget(HostConnection(client: client, isLocal: true), isActive: false),
      net: FakeShareNet(),
      fs: receiver,
    );
  }

  test('changed YAML resource text is offered, copied and backed up verbatim', () async {
    writeSkill(receiver, _oldResource);
    final plan = await planFromShare(_newResource);
    final change = plan.section(ImportSection.skills).single;
    expect(change.id, _id);
    expect(change.kind, ChangeKind.change);
    expect(change.actionable, isTrue);
    expect(plan.defaultSelection, isNot(contains(_id)));

    final result = await applyImport(plan, {_id}, fs: receiver, now: () => DateTime.utc(2026, 10, 24, 15, 30, 12));

    expect(result.statuses[_id]!.state, ImportStepState.done);
    expect(receiver.file('$_root/$_resource').readAsStringSync(), _newResource);
    expect(receiver.file('$_root/SKILL.md').readAsStringSync(), _skill);
    const backup = '/root/.dsh/backups/share-import-20261024-153012/skills/message-template';
    expect(receiver.file('$backup/$_resource').readAsBytesSync(), utf8.encode(_oldResource));
    expect(receiver.file('$backup/SKILL.md').readAsStringSync(), _skill);
  });

  test('identical exported resource text does not offer a replacement', () async {
    writeSkill(receiver, _newResource);
    final plan = await planFromShare(_newResource);

    expect(plan.section(ImportSection.skills), isEmpty);
    expect(receiver.file('$_root/$_resource').readAsStringSync(), _newResource);
  });

  test('resource text changes still require explicit selection', () async {
    writeSkill(receiver, _oldResource);
    final plan = await planFromShare(_newResource);
    final result = await applyImport(plan, plan.defaultSelection, fs: receiver);

    expect(result.statuses, isEmpty);
    expect(receiver.file('$_root/$_resource').readAsStringSync(), _oldResource);
    expect(receiver.dir('/root/.dsh/backups').existsSync(), isFalse);
  });
}
