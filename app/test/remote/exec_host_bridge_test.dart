import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dsh_app/remote/exec_host_bridge.dart';
import 'package:dsh_app/remote/link_status.dart';
import 'package:dsh_app/remote/secret_store.dart';
import 'package:dsh_app/state/connection_state.dart';
import 'package:dsh_app/state/exec_host_bridge_state.dart';
import 'package:dsh_app/state/hosts_state.dart';
import 'package:dsh_client/dsh_client.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:dsh_app/remote/ssh/ssh_host_config.dart';
import 'package:dsh_app/remote/ssh/ssh_transport.dart';
import 'package:flutter_test/flutter_test.dart';

const _host = SshHostConfig(
  id: 'saved-host',
  name: 'Work computer',
  host: 'synthetic.invalid',
  user: 'test-user',
  auth: SshAuthMethod.password,
  hostKeyType: 'ssh-ed25519',
  hostKeyFingerprint: 'SHA256:synthetic-pinned-key',
);
const _secrets = SshSecrets(password: 'synthetic-password', privateKey: 'synthetic-key', passphrase: 'synthetic-passphrase');
const _otherHost = SshHostConfig(
  id: 'other-host', name: 'Other computer', host: 'other.invalid', user: 'other-user', auth: SshAuthMethod.password,
);

Future<void> _until(bool Function() ready) async {
  for (var attempt = 0; attempt < 200; attempt++) {
    if (ready()) return;
    await Future<void>.delayed(Duration.zero);
  }
  fail('The expected bridge event did not arrive.');
}

class _Socket extends Fake implements WebSocket {
  final incoming = StreamController<dynamic>();
  final sent = <Map<String, dynamic>>[];
  bool closed = false;
  bool listening = false;
  @override
  Duration? pingInterval;

  void receive(Map<String, Object?> message) => incoming.add(jsonEncode(message));

  @override
  StreamSubscription<dynamic> listen(
    void Function(dynamic)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) {
    listening = true;
    return incoming.stream.listen(onData, onError: onError, onDone: onDone, cancelOnError: cancelOnError);
  }

  @override
  void add(dynamic data) => sent.add((jsonDecode(data as String) as Map).cast<String, dynamic>());

  @override
  Future<void> close([int? code, String? reason]) async {
    if (closed) return;
    closed = true;
    unawaited(incoming.close());
  }

  List<Map<String, dynamic>> messages(String type) => sent.where((m) => m['type'] == type).toList();
}

class _Channel implements SshExecChannel {
  final out = StreamController<Uint8List>();
  final err = StreamController<Uint8List>();
  final ended = Completer<void>();
  final writes = <Uint8List>[];
  Completer<void>? writeGate;
  bool inputEnded = false;
  bool closed = false;
  @override
  int? exitCode;
  @override
  String? exitSignal;
  @override
  Stream<Uint8List> get stdout => out.stream;
  @override
  Stream<Uint8List> get stderr => err.stream;
  @override
  Future<void> get done => ended.future;

  @override
  Future<void> write(Uint8List data) async {
    writes.add(Uint8List.fromList(data));
    await writeGate?.future;
  }

  @override
  Future<void> endStdin() async => inputEnded = true;

  void finish(int? code, {String? signal}) {
    if (ended.isCompleted) return;
    exitCode = code;
    exitSignal = signal;
    ended.complete();
    unawaited(out.close());
    unawaited(err.close());
  }

  @override
  Future<void> close() async {
    closed = true;
    if (writeGate case final gate? when !gate.isCompleted) gate.complete();
    finish(null);
    await done;
  }
}

class _Transport extends Fake implements SshTransport, SshExecTransport {
  final ended = Completer<void>();
  final commands = <String>[];
  final channels = <_Channel>[];
  @override
  bool isClosed = false;
  @override
  Future<void> get done => ended.future;

  @override
  Future<SshExecChannel> execute(String command, {Duration timeout = const Duration(seconds: 30)}) async {
    commands.add(command);
    final channel = _Channel();
    channels.add(channel);
    return channel;
  }

  @override
  void close() {
    if (isClosed) return;
    isClosed = true;
    for (final channel in channels) {
      unawaited(channel.close());
    }
    ended.complete();
  }
}

class _Rig {
  _Rig({SshTransportFactory? factory, Duration ackTimeout = const Duration(seconds: 30)}) {
    bridge = ExecHostBridge(
      connect: () async {
        final socket = _Socket();
        sockets.add(socket);
        return socket;
      },
      loadSecrets: (id) async {
        secretReads++;
        expect(id, _host.id);
        return _secrets;
      },
      transportFactory: (params, verify) async {
        connects++;
        expect(params.secrets, same(_secrets));
        if (factory != null) return factory(params, verify);
        expect(await verify(PresentedHostKey('ssh-ed25519', presentedKey)), isTrue);
        final transport = _Transport();
        transports.add(transport);
        return transport;
      },
      ackTimeout: ackTimeout,
      onStatus: (value) => status = value,
    );
  }

  late final ExecHostBridge bridge;
  final sockets = <_Socket>[];
  final transports = <_Transport>[];
  int connects = 0;
  int secretReads = 0;
  String presentedKey = _host.hostKeyFingerprint!;
  Map<String, ExecHostBridgeStatus> status = {};
  _Socket get socket => sockets.last;

  Future<void> start([List<SshHostConfig> hosts = const [_host]]) async {
    bridge.updateHosts(hosts);
    await readySocket();
  }

  Future<void> readySocket() async {
    await _until(() => sockets.isNotEmpty && socket.listening && !socket.closed);
    socket.receive({'v': 1, 'type': 'ready'});
    await _until(() => socket.messages('hosts').isNotEmpty);
  }

  void open(String id, {String command = 'raw-command'}) =>
      socket.receive({'type': 'open', 'id': id, 'hostId': _host.id, 'command': command});

  Future<_Channel> channel(String id) async {
    await _until(() => socket.messages('opened').any((m) => m['id'] == id));
    return transports.last.channels.last;
  }

  void ack(Map<String, dynamic> frame) => socket.receive({
    'type': 'ack', 'id': frame['id'], 'stream': frame['type'], 'seq': frame['seq'],
  });

  int statusRevision(String id) => (socket.messages('hosts').last['hosts'] as List)
      .cast<Map>().firstWhere((host) => host['id'] == id)['statusRevision'] as int;
}

class _LocalConnection extends LocalConnectionController {
  _LocalConnection(this.client);
  final DshClient client;
  @override
  Future<HostConnection?> build() async => HostConnection(client: client, isLocal: true);
}

class _Client extends Fake implements DshClient {
  _Client(_Socket socket) : carrier = DshHttpCarrier(_Connection(socket));
  @override
  final DshHttpCarrier carrier;
}

class _Connection extends Fake implements DshConnection {
  _Connection(this.socket);
  final _Socket socket;
  @override
  Uri get baseUri => Uri.parse('http://127.0.0.1:3080');
  @override
  Future<WebSocket> connectWebSocket(String path, {Duration? timeout}) async {
    expect(path, ExecHostBridge.path);
    return socket;
  }
}

class _SavedHostsRig {
  _SavedHostsRig(List<SshHostConfig> hosts, SecretStore secrets) {
    SharedPreferences.setMockInitialValues({HostsController.prefsKey: jsonEncode([for (final h in hosts) h.toJson()])});
    container = ProviderContainer(overrides: [
      secretStoreProvider.overrideWithValue(secrets),
      localConnectionProvider.overrideWith(() => _LocalConnection(_Client(socket))),
      networkKicksProvider.overrideWithValue(const Stream.empty()),
      sshTransportFactoryProvider.overrideWithValue((params, verify) async {
        expect(await verify(const PresentedHostKey('ssh-ed25519', 'SHA256:synthetic-pinned-key')), isTrue);
        logins.add(params);
        final transport = _Transport();
        transports.add(transport);
        return transport;
      }),
    ]);
    addTearDown(() async {
      container.dispose();
      await _until(() => socket.closed);
    });
  }
  late final ProviderContainer container;
  final socket = _Socket();
  final logins = <SshConnectParams>[];
  final transports = <_Transport>[];

  Future<void> start() async {
    await container.read(hostsProvider.notifier).ready;
    container.listen(execHostBridgeStatusProvider, (_, _) {});
    await _until(() => socket.listening);
    socket.receive({'v': 1, 'type': 'ready'});
    await _until(() => socket.messages('hosts').isNotEmpty);
  }

  Future<_Channel> open(String id, {String hostId = 'saved-host'}) async {
    socket.receive({'type': 'open', 'id': id, 'hostId': hostId, 'command': 'synthetic-command'});
    await _until(() => socket.messages('opened').any((m) => m['id'] == id));
    return transports.last.channels.last;
  }
}

class _PartialSecretStore extends MemorySecretStore {
  _PartialSecretStore(Map<String, String> values) : super(values);
  String? rejectDelete;
  @override
  Future<void> delete(String key) async {
    if (key == rejectDelete) {
      rejectDelete = null;
      throw StateError('synthetic cleanup failure');
    }
    await super.delete(key);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized().handleAppLifecycleStateChanged(AppLifecycleState.resumed);

  for (final change in ['password', 'privateKey', 'passphrase']) {
    test('saved $change changes retire pooled SSH; a name edit keeps it', () async {
      final host = _host.copyWith(auth: change == 'password' ? SshAuthMethod.password : SshAuthMethod.privateKey);
      final secrets = MemorySecretStore({
        SshSecrets.passwordKey(host.id): 'synthetic-old-password',
        SshSecrets.privateKeyKey(host.id): 'synthetic-old-key',
        SshSecrets.passphraseKey(host.id): 'synthetic-old-passphrase',
      });
      final rig = _SavedHostsRig([host], secrets);
      await rig.start();
      final old = await rig.open('old-login');
      final renamed = host.copyWith(name: 'Renamed computer');
      final controller = rig.container.read(hostsProvider.notifier);
      await controller.saveSsh(renamed, secrets: const SshSecrets(
        password: 'synthetic-old-password', privateKey: '  synthetic-old-key  ', passphrase: 'synthetic-old-passphrase',
      ));
      expect(old.closed, isFalse);
      expect(rig.transports.single.isClosed, isFalse);

      await controller.saveSsh(renamed, secrets: SshSecrets(
        password: change == 'password' ? 'synthetic-new-password' : 'synthetic-old-password',
        privateKey: change == 'privateKey' ? 'synthetic-new-key' : 'synthetic-old-key',
        passphrase: change == 'passphrase' ? 'synthetic-new-passphrase' : 'synthetic-old-passphrase',
      ));
      await _until(() => old.closed);
      final next = await rig.open('new-login');
      expect(rig.transports, hasLength(2));
      expect(rig.transports.first.isClosed, isTrue);
      expect(rig.logins.last.secrets.password, change == 'password' ? 'synthetic-new-password' : isNull);
      expect(rig.logins.last.secrets.privateKey, change == 'password' ? isNull :
          change == 'privateKey' ? 'synthetic-new-key' : 'synthetic-old-key');
      expect(rig.logins.last.secrets.passphrase, change == 'password' ? isNull :
          change == 'passphrase' ? 'synthetic-new-passphrase' : 'synthetic-old-passphrase');
      expect((rig.socket.messages('hosts').last['hosts'] as List).single.keys.toSet(), {
        'id', 'name', 'host', 'port', 'user', 'hostKeyType', 'hostKeyFingerprint', 'statusRevision',
      });
      final raw = (await SharedPreferences.getInstance()).getString(HostsController.prefsKey)!;
      expect(raw, isNot(contains('credential')));
      expect(raw, isNot(contains('synthetic-new-')));
      next.finish(0);
    });
  }

  test('credential rotation is per host and an attach token edit keeps SSH', () async {
    final first = _host.copyWith(dshMode: SshDshMode.attachOnly);
    final other = SshHostConfig.fromJson({..._host.toJson(), 'id': 'other-host', 'host': 'other.invalid'})!;
    final secrets = MemorySecretStore({
      SshSecrets.passwordKey(first.id): 'synthetic-old-password',
      SshSecrets.passwordKey(other.id): 'synthetic-other-password',
    });
    final rig = _SavedHostsRig([first, other], secrets);
    await rig.start();
    final firstChannel = await rig.open('first');
    final otherChannel = await rig.open('other', hostId: other.id);
    final controller = rig.container.read(hostsProvider.notifier);
    await controller.saveSsh(first, secrets: const SshSecrets(
      password: 'synthetic-old-password', attachToken: 'synthetic-new-attach-token',
    ));
    expect(firstChannel.closed, isFalse);
    expect(otherChannel.closed, isFalse);
    await controller.saveSsh(first, secrets: const SshSecrets(password: 'synthetic-new-password'));
    await _until(() => firstChannel.closed);
    expect(otherChannel.closed, isFalse);
    expect(rig.transports.last.isClosed, isFalse);
    otherChannel.finish(0);
    await _until(() => rig.socket.messages('exit').any((m) => m['id'] == 'other' && m['code'] == 0));
  });

  test('a partial credential write retires the previous login despite the save error', () async {
    final secrets = _PartialSecretStore({SshSecrets.passwordKey(_host.id): 'synthetic-old-password'});
    final rig = _SavedHostsRig([_host], secrets);
    await rig.start();
    final old = await rig.open('before-write');
    secrets.rejectDelete = SshSecrets.privateKeyKey(_host.id);
    await expectLater(
      rig.container.read(hostsProvider.notifier).saveSsh(_host, secrets: const SshSecrets(password: 'synthetic-new-password')),
      throwsStateError,
    );
    await _until(() => old.closed);
    expect(secrets.values[SshSecrets.passwordKey(_host.id)], 'synthetic-new-password');
    final next = await rig.open('after-write');
    expect(rig.logins.last.secrets.password, 'synthetic-new-password');
    next.finish(0);
  });

  test('retrying a partially saved auth switch still retires the password owner', () async {
    final secrets = _PartialSecretStore({SshSecrets.passwordKey(_host.id): 'synthetic-old-password'});
    final rig = _SavedHostsRig([_host], secrets);
    await rig.start();
    final first = await rig.open('original-login');
    final keyHost = _host.copyWith(auth: SshAuthMethod.privateKey);
    const key = SshSecrets(privateKey: 'synthetic-new-key', passphrase: 'synthetic-passphrase');
    final controller = rig.container.read(hostsProvider.notifier);
    secrets.rejectDelete = SshSecrets.passwordKey(_host.id);
    await expectLater(controller.saveSsh(keyHost, secrets: key), throwsStateError);
    await _until(() => first.closed);
    expect(rig.container.read(hostsProvider).ssh.single.auth, SshAuthMethod.password);
    final retry = await rig.open('password-retry');
    secrets.rejectDelete = SshSecrets.attachTokenKey(_host.id);
    await expectLater(controller.saveSsh(keyHost, secrets: key), throwsStateError);
    await _until(() => retry.closed);
    expect(secrets.values[SshSecrets.passwordKey(_host.id)], isNull);
    expect(rig.container.read(hostsProvider).ssh.single.auth, SshAuthMethod.password);
  });

  test('only saved metadata leaves the phone, and an unpinned host reads no secrets', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start([_host.copyWith(hostKeyType: () => null, hostKeyFingerprint: () => null)]);
    final metadata = (rig.socket.messages('hosts').single['hosts'] as List).single as Map;
    expect(metadata.keys.toSet(), {
      'id', 'name', 'host', 'port', 'user', 'hostKeyType', 'hostKeyFingerprint',
      'statusRevision',
    });
    expect(metadata['hostKeyFingerprint'], isNull);
    rig.open('untrusted');
    await _until(() => rig.socket.messages('error').isNotEmpty);
    expect(rig.socket.messages('error').single['code'], 'EXEC_HOST_SSH_HOST_KEY_UNTRUSTED');
    expect(rig.secretReads, 0);
    expect(rig.connects, 0);
  });

  test('changed host keys and credential errors have stable messages without secret details', () async {
    final changed = _Rig()..presentedKey = 'SHA256:changed';
    addTearDown(changed.bridge.close);
    await changed.start();
    changed.open('changed');
    await _until(() => changed.socket.messages('error').isNotEmpty);
    expect(changed.socket.messages('error').single['code'], 'EXEC_HOST_SSH_HOST_KEY_CHANGED');
    expect(changed.transports, isEmpty);

    final denied = _Rig(factory: (_, _) async {
      throw const HostLinkError(HostLinkErrorKind.authFailed, 'synthetic-password', detail: 'synthetic-key');
    });
    addTearDown(denied.bridge.close);
    await denied.start();
    denied.open('auth');
    await _until(() => denied.socket.messages('error').isNotEmpty);
    expect(denied.socket.messages('error').single['code'], 'EXEC_HOST_SSH_AUTH_FAILED');
    expect(jsonEncode(denied.socket.sent), isNot(contains('synthetic-password')));
    expect(jsonEncode(denied.socket.sent), isNot(contains('synthetic-key')));
  });

  test('raw commands and binary output preserve bytes; exit follows both acknowledged streams', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start();
    const command = r"""sh -c 'printf %s "$HOME"'""";
    rig.open('binary', command: command);
    final channel = await rig.channel('binary');
    expect(rig.transports.single.commands.single, command);
    final bytes = Uint8List.fromList(List.generate(ExecHostBridge.chunkSize + 3, (i) => i % 256));
    channel.out.add(bytes);
    channel.err.add(Uint8List.fromList([255, 0, 128]));
    channel.finish(7);
    await _until(() => rig.socket.messages('stdout').length == 1 && rig.socket.messages('stderr').length == 1);
    expect(rig.socket.messages('stdout').single['seq'], 0);
    expect(rig.socket.messages('stderr').single['seq'], 0);
    expect(rig.socket.messages('exit'), isEmpty);
    rig.ack(rig.socket.messages('stdout').single);
    await _until(() => rig.socket.messages('stdout').length == 2);
    expect(rig.socket.messages('stdout').last['seq'], 1);
    rig.ack(rig.socket.messages('stdout').last);
    expect(rig.socket.messages('exit'), isEmpty);
    rig.ack(rig.socket.messages('stderr').single);
    await _until(() => rig.socket.messages('exit').isNotEmpty);
    expect([
      for (final frame in rig.socket.messages('stdout')) ...base64Decode(frame['data'] as String),
    ], bytes);
    expect(base64Decode(rig.socket.messages('stderr').single['data'] as String), [255, 0, 128]);
    expect(rig.socket.messages('exit').single, {'type': 'exit', 'id': 'binary', 'code': 7, 'signal': null});
  });

  test('stdin acknowledgment waits for consumption, EOF is explicit, and cancel never reports success', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start();
    rig.open('input');
    final channel = await rig.channel('input');
    channel.writeGate = Completer<void>();
    rig.socket.receive({'type': 'stdin', 'id': 'input', 'seq': 0, 'data': base64Encode([0, 255, 128])});
    await _until(() => channel.writes.isNotEmpty);
    expect(rig.socket.messages('ack'), isEmpty);
    expect(channel.writes.single, [0, 255, 128]);
    channel.writeGate!.complete();
    await _until(() => rig.socket.messages('ack').isNotEmpty);
    expect(rig.socket.messages('ack').single, {'type': 'ack', 'id': 'input', 'stream': 'stdin', 'seq': 0});
    rig.socket.receive({'type': 'eof', 'id': 'input'});
    await _until(() => channel.inputEnded);
    rig.socket.receive({'type': 'cancel', 'id': 'input'});
    await _until(() => rig.socket.messages('error').isNotEmpty);
    expect(channel.closed, isTrue);
    expect(rig.socket.messages('error').single['code'], 'EXEC_HOST_SSH_CHANNEL_CLOSED');
    expect(rig.socket.messages('exit'), isEmpty);
  });

  test('bootstrap commands reuse SSH and removing a host retires its active channels', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start();
    rig.open('first');
    (await rig.channel('first')).finish(0);
    await _until(() => rig.socket.messages('exit').isNotEmpty);
    rig.open('second');
    final second = await rig.channel('second');
    expect(rig.connects, 1);
    expect(rig.secretReads, 1);
    rig.bridge.updateHosts([_host.copyWith(name: 'Renamed computer')]);
    expect(second.closed, isFalse);
    expect(rig.transports.single.isClosed, isFalse);
    expect(rig.secretReads, 1);
    rig.bridge.updateHosts(const []);
    await _until(() => rig.socket.messages('error').isNotEmpty);
    expect(rig.transports.single.isClosed, isTrue);
    expect(second.closed, isTrue);
    expect(rig.socket.messages('error').single['code'], 'EXEC_HOST_SSH_HOST_REMOVED');
    expect(rig.socket.messages('hosts').last['hosts'], isEmpty);
  });

  for (final moved in [_host.copyWith(host: 'moved.invalid'), _host.copyWith(port: 2222)]) {
    test('moving to ${moved.address} clears status without an SSH owner', () async {
      final rig = _Rig();
      addTearDown(rig.bridge.close);
      await rig.start();
      rig.socket.receive({'type': 'status', 'hostId': _host.id, 'phase': 'ready'});
      await _until(() => rig.status[_host.id]?.phase == ExecHostBridgePhase.ready);
      final status = rig.status[_host.id];

      rig.bridge.updateHosts([_host.copyWith(name: 'Renamed computer')]);
      expect(rig.status[_host.id], same(status));
      rig.bridge.updateHosts([moved]);
      expect(rig.status, isEmpty);
      expect(rig.secretReads, 0);
      expect(rig.connects, 0);

      rig.socket.receive({'type': 'status', 'hostId': _host.id, 'phase': 'connecting'});
      await _until(() => rig.status[_host.id]?.phase == ExecHostBridgePhase.connecting);
    });
  }

  test('status revisions follow connection identity and are never reused', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start([_host, _otherHost]);
    final first = rig.statusRevision(_host.id);
    final other = rig.statusRevision(_otherHost.id);
    rig.bridge.updateHosts([_host.copyWith(name: 'Renamed'), _otherHost]);
    expect(rig.statusRevision(_host.id), first);
    rig.bridge.updateHosts([_host.copyWith(port: 2222), _otherHost]);
    final moved = rig.statusRevision(_host.id);
    expect(moved, greaterThan(first));
    rig.bridge.updateHosts([_host, _otherHost]);
    final returned = rig.statusRevision(_host.id);
    expect(returned, greaterThan(moved));
    rig.bridge.updateHosts([_otherHost]);
    rig.bridge.updateHosts([_host, _otherHost]);
    final addedAgain = rig.statusRevision(_host.id);
    expect(addedAgain, greaterThan(returned));
    rig.bridge.updateHosts([_host.copyWith(user: 'changed-user'), _otherHost]);
    expect(rig.statusRevision(_host.id), greaterThan(addedAgain));
    expect(rig.statusRevision(_otherHost.id), other);
    expect(rig.secretReads, 0);
    expect(rig.connects, 0);
  });

  for (final rotated in [true, false]) {
    test(rotated
        ? 'changed credential revisions reject queued old status'
        : 'unchanged credential revisions keep queued status', () async {
      final rig = _Rig();
      addTearDown(rig.bridge.close);
      await rig.start([_host, _otherHost]);
      final old = rig.statusRevision(_host.id);
      final other = rig.statusRevision(_otherHost.id);
      rig.socket.receive({'type': 'status', 'hostId': _host.id, 'statusRevision': old, 'phase': 'connecting'});
      await _until(() => rig.status[_host.id]?.phase == ExecHostBridgePhase.connecting);
      final queuedStatus = {
        'type': 'status', 'hostId': _host.id, 'statusRevision': old, 'phase': 'error',
        'error': {'code': 'EXEC_HOST_SSH_AUTH_FAILED'},
      };

      rig.bridge.updateHosts([_host, _otherHost], credentialRevisions: {_host.id: rotated ? 1 : 0});
      if (rotated) {
        expect(rig.statusRevision(_host.id), greaterThan(old));
        expect(rig.status[_host.id], isNull);
      } else {
        expect(rig.statusRevision(_host.id), old);
        expect(rig.status[_host.id]?.phase, ExecHostBridgePhase.connecting);
      }
      expect(rig.statusRevision(_otherHost.id), other);
      rig.socket.receive(queuedStatus);
      rig.socket.receive({'type': 'status', 'hostId': _otherHost.id, 'statusRevision': other, 'phase': 'ready'});
      await _until(() => rig.status[_otherHost.id]?.phase == ExecHostBridgePhase.ready);
      if (rotated) {
        expect(rig.status[_host.id], isNull);
      } else {
        expect(rig.status[_host.id]?.code, 'EXEC_HOST_SSH_AUTH_FAILED');
      }
      expect(rig.secretReads, 0);
      expect(rig.connects, 0);
    });
  }

  for (final change in ['address', 'credential']) {
    test('queued open cannot use a replacement $change', () async {
      final rig = _Rig();
      addTearDown(rig.bridge.close);
      await rig.start();
      final revision = rig.statusRevision(_host.id);
      final next = change == 'address'
          ? _host.copyWith(host: 'replacement.invalid', hostKeyFingerprint: () => _host.hostKeyFingerprint)
          : _host;
      rig.bridge.updateHosts([next], credentialRevisions: {_host.id: change == 'credential' ? 1 : 0});
      rig.socket.receive({
        'type': 'open', 'id': 'stale', 'hostId': _host.id, 'command': 'old-command', 'statusRevision': revision,
      });
      await _until(() => rig.socket.messages('error').isNotEmpty || rig.socket.messages('opened').isNotEmpty);
      expect(rig.socket.messages('opened'), isEmpty);
      expect(rig.socket.messages('error').single['code'], 'EXEC_HOST_SSH_HOST_REMOVED');
      expect(rig.secretReads, 0);
      expect(rig.connects, 0);
      expect(rig.socket.closed, isFalse);

      rig.socket.receive({
        'type': 'open', 'id': 'current', 'hostId': _host.id, 'command': 'new-command',
        'statusRevision': rig.statusRevision(_host.id),
      });
      final channel = await rig.channel('current');
      expect(rig.transports.single.commands, ['new-command']);
      channel.finish(0);
    });
  }

  for (final legacy in [false, true]) {
    test('queued open preserves a rename with legacy=$legacy', () async {
      final rig = _Rig();
      addTearDown(rig.bridge.close);
      await rig.start();
      final revision = rig.statusRevision(_host.id);
      rig.bridge.updateHosts([_host.copyWith(name: 'Renamed')]);
      rig.socket.receive({
        'type': 'open', 'id': 'renamed', 'hostId': _host.id, 'command': 'unchanged-command',
        if (!legacy) 'statusRevision': revision,
      });
      final channel = await rig.channel('renamed');
      expect(rig.transports.single.commands, ['unchanged-command']);
      expect(rig.socket.messages('error'), isEmpty);
      channel.finish(0);
    });
  }

  test('versioned status accepts renames and current hosts but rejects an old address', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start([_host, _otherHost]);
    final old = rig.statusRevision(_host.id);
    rig.bridge.updateHosts([_host.copyWith(name: 'Renamed'), _otherHost]);
    rig.socket.receive({'type': 'status', 'hostId': _host.id, 'statusRevision': old, 'phase': 'ready'});
    await _until(() => rig.status[_host.id]?.phase == ExecHostBridgePhase.ready);
    rig.bridge.updateHosts([_host.copyWith(host: 'moved.invalid'), _otherHost]);
    rig.socket.receive({'type': 'status', 'hostId': _host.id, 'statusRevision': old, 'phase': 'error'});
    rig.socket.receive({
      'type': 'status', 'hostId': _otherHost.id, 'statusRevision': rig.statusRevision(_otherHost.id), 'phase': 'ready',
    });
    await _until(() => rig.status[_otherHost.id]?.phase == ExecHostBridgePhase.ready);
    expect(rig.status[_host.id], isNull);
    rig.socket.receive({
      'type': 'status', 'hostId': _host.id, 'statusRevision': rig.statusRevision(_host.id), 'phase': 'connecting',
    });
    await _until(() => rig.status[_host.id]?.phase == ExecHostBridgePhase.connecting);
    expect(rig.status[_otherHost.id]?.phase, ExecHostBridgePhase.ready);
    expect(rig.socket.closed, isFalse);
  });

  test('versioned status rejects old frames after ABA and delete then re-add', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start([_host, _otherHost]);
    final first = rig.statusRevision(_host.id);
    rig.bridge.updateHosts([_host.copyWith(port: 2222), _otherHost]);
    rig.bridge.updateHosts([_host, _otherHost]);
    rig.socket.receive({'type': 'status', 'hostId': _host.id, 'statusRevision': first, 'phase': 'error'});
    rig.socket.receive({
      'type': 'status', 'hostId': _otherHost.id, 'statusRevision': rig.statusRevision(_otherHost.id), 'phase': 'ready',
    });
    await _until(() => rig.status[_otherHost.id]?.phase == ExecHostBridgePhase.ready);
    expect(rig.status[_host.id], isNull);
    final returned = rig.statusRevision(_host.id);
    rig.bridge.updateHosts([_otherHost]);
    rig.bridge.updateHosts([_host, _otherHost]);
    rig.socket.receive({'type': 'status', 'hostId': _host.id, 'statusRevision': returned, 'phase': 'error'});
    rig.socket.receive({
      'type': 'status', 'hostId': _otherHost.id, 'statusRevision': rig.statusRevision(_otherHost.id), 'phase': 'preparing',
    });
    await _until(() => rig.status[_otherHost.id]?.phase == ExecHostBridgePhase.preparing);
    expect(rig.status[_host.id], isNull);
    rig.socket.receive({
      'type': 'status', 'hostId': _host.id, 'statusRevision': rig.statusRevision(_host.id), 'phase': 'ready',
    });
    await _until(() => rig.status[_host.id]?.phase == ExecHostBridgePhase.ready);
  });

  test('a pin edit retires pooled SSH before another command can use it', () async {
    final rig = _Rig();
    addTearDown(rig.bridge.close);
    await rig.start();
    rig.open('old-pin');
    final old = await rig.channel('old-pin');
    rig.presentedKey = 'SHA256:new-pin';
    rig.bridge.updateHosts([_host.copyWith(hostKeyFingerprint: () => rig.presentedKey)]);
    await _until(() => old.closed);
    rig.open('new-pin');
    final next = await rig.channel('new-pin');
    expect(rig.connects, 2);
    expect(rig.transports.first.isClosed, isTrue);
    next.finish(0);
  });

  test('background retires a late connection; reconnect only syncs hosts and owns its own request ids', () async {
    final pendingAuth = Completer<SshTransport>();
    final stale = _Transport();
    final current = _Transport();
    var attempts = 0;
    final rig = _Rig(factory: (_, verify) async {
      expect(await verify(const PresentedHostKey('ssh-ed25519', 'SHA256:synthetic-pinned-key')), isTrue);
      if (attempts++ == 0) return pendingAuth.future;
      return current;
    });
    addTearDown(rig.bridge.close);
    await rig.start();
    rig.open('reused-id');
    await _until(() => attempts == 1);
    rig.bridge.foreground(false);
    expect(rig.socket.closed, isTrue);
    rig.bridge.foreground(true);
    await rig.readySocket();
    expect(current.commands, isEmpty);
    rig.open('reused-id');
    await _until(() => current.channels.isNotEmpty);
    pendingAuth.complete(stale);
    await _until(() => stale.isClosed);
    rig.socket.receive({'type': 'stdin', 'id': 'reused-id', 'seq': 0, 'data': base64Encode([42])});
    await _until(() => rig.socket.messages('ack').isNotEmpty);
    expect(current.channels.single.writes.single, [42]);
    expect(stale.commands, isEmpty);
    current.channels.single.finish(0);
  });

  test('a stalled output acknowledgment closes the channel with a stable failure', () async {
    final rig = _Rig(ackTimeout: const Duration(milliseconds: 1));
    addTearDown(rig.bridge.close);
    await rig.start();
    rig.open('stalled');
    final channel = await rig.channel('stalled');
    channel.out.add(Uint8List.fromList([1]));
    await _until(() => rig.socket.messages('error').isNotEmpty);
    expect(channel.closed, isTrue);
    expect(rig.socket.messages('error').single['code'], 'EXEC_HOST_SSH_CHANNEL_CLOSED');
    expect(rig.socket.messages('exit'), isEmpty);
  });
}
