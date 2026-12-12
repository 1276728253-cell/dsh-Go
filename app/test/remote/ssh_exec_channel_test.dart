import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
// Pinned dependency internals drive the real session/window consumer without
// opening an SSH socket. Production uses only the public SSHSession API.
// ignore: implementation_imports
import 'package:dartssh2/src/message/msg_channel.dart';
// ignore: implementation_imports
import 'package:dartssh2/src/ssh_channel.dart';
import 'package:dsh_app/remote/ssh/ssh_transport.dart';
import 'package:dsh_app/remote/ssh/ssh_host_config.dart';
import 'package:flutter_test/flutter_test.dart';

class _MemorySocket extends SSHSocket {
  _MemorySocket() {
    outgoing.stream.listen((_) {});
  }
  final incoming = StreamController<Uint8List>();
  final outgoing = StreamController<List<int>>();
  final closed = Completer<void>();
  @override
  Stream<Uint8List> get stream => incoming.stream;
  @override
  StreamSink<List<int>> get sink => outgoing.sink;
  @override
  Future<void> get done => closed.future;
  @override
  Future<void> close() {
    if (closed.isCompleted) return done;
    closed.complete();
    unawaited(incoming.close());
    unawaited(outgoing.close());
    return done;
  }
  @override
  void destroy() => unawaited(close());
}

class _Session {
  _Session({int window = 0}) {
    controller = SSHChannelController(
      localId: 0,
      remoteId: 0,
      localMaximumPacketSize: 32768,
      remoteMaximumPacketSize: 32768,
      localInitialWindowSize: 1 << 20,
      remoteInitialWindowSize: window,
      sendMessage: sent.add,
      onFlush: () async {
        flushes++;
      },
    );
    session = SSHSession(controller.channel);
  }
  final sent = <Object>[];
  int flushes = 0;
  late final SSHChannelController controller;
  late final SSHSession session;
  List<int> get bytes => [for (final m in sent.whereType<SSH_Message_Channel_Data>()) ...m.data];
  int get closeRequests => sent.whereType<SSH_Message_Channel_Close>().length;
  void grant(int bytes) =>
      controller.handleMessage(SSH_Message_Channel_Window_Adjust(recipientChannel: 0, bytesToAdd: bytes));
}

class _Client extends SSHClient {
  _Client(this.execution)
    : super(
        _MemorySocket(),
        username: 'synthetic-user',
        keepAliveInterval: null,
        handshakeTimeout: null,
        authTimeout: null,
        onVerifyHostKey: (_, _) => false,
      ) {
    unawaited(authenticated.then<void>((_) {}, onError: (Object _) {}));
    unawaited(done.then<void>((_) {}, onError: (Object _) {}));
  }
  final Future<SSHSession> execution;
  String? command;
  @override
  Future<SSHSession> execute(String command, {SSHPtyConfig? pty, SSHX11Config? x11, Map<String, String>? environment}) {
    this.command = command;
    expect(pty, isNull);
    expect(x11, isNull);
    expect(environment, isNull);
    return execution;
  }
}

Future<void> _until(bool Function() ready) async {
  for (var attempt = 0; attempt < 200; attempt++) {
    if (ready()) return;
    await Future<void>.delayed(Duration.zero);
  }
  fail('The expected SSH event did not arrive.');
}

void main() {
  test('raw exec uses no PTY and write completion follows the real SSH receive window', () async {
    final session = _Session();
    final client = _Client(Future.value(session.session));
    final transport = DartSshTransport.fromClient(client);
    addTearDown(transport.close);
    const command = r"printf '%s' '$HOME; do not quote again'";
    final channel = await transport.execute(command);
    addTearDown(channel.close);
    final out = channel.stdout.listen((_) {});
    final err = channel.stderr.listen((_) {});
    addTearDown(out.cancel);
    addTearDown(err.cancel);
    expect(client.command, command);

    var written = false;
    final write = channel.write(Uint8List.fromList([0, 255, 128, 3, 4])).then<void>((_) {
      written = true;
    });
    await Future<void>.delayed(Duration.zero);
    expect(session.bytes, isEmpty);
    expect(written, isFalse);
    expect(session.flushes, 0);
    session.grant(2);
    await _until(() => session.bytes.length == 2);
    expect(session.bytes, [0, 255]);
    expect(written, isFalse);
    session.grant(4);
    await write;
    expect(written, isTrue);
    expect(session.bytes, [0, 255, 128, 3, 4]);
    expect(session.flushes, 1);

    await channel.endStdin();
    await _until(() => session.sent.whereType<SSH_Message_Channel_EOF>().isNotEmpty);
    expect(session.sent.whereType<SSH_Message_Channel_EOF>().length, 1);
    await channel.close();
    await channel.close();
    expect(session.closeRequests, 1);
    expect(session.sent.whereType<SSH_Message_Channel_Request>().any((m) => m.requestType == 'signal'), isTrue);
  });

  test('an exec reply after its deadline is destroyed and cannot become an orphan channel', () async {
    final pending = Completer<SSHSession>();
    final session = _Session(window: 32768);
    final client = _Client(pending.future);
    final transport = DartSshTransport.fromClient(client);
    addTearDown(transport.close);
    await expectLater(
      transport.execute('never-replied', timeout: const Duration(milliseconds: 1)),
      throwsA(isA<TimeoutException>()),
    );
    expect(client.isClosed, isTrue);
    pending.complete(session.session);
    await _until(() => session.closeRequests == 1);
    await session.session.done;
  });

  test('cancelling authentication closes a loopback socket before the SSH handshake deadline', () async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    final accepted = Completer<Socket>();
    final listener = server.listen(accepted.complete);
    addTearDown(listener.cancel);
    final cancelled = Completer<void>();
    final opening = DartSshTransport.connect(
      SshConnectParams(
        host: '127.0.0.1',
        port: server.port,
        username: 'synthetic-user',
        auth: SshAuthMethod.password,
        secrets: const SshSecrets(password: 'synthetic-unused-password'),
        cancelled: cancelled.future,
      ),
      (_) => false,
    );
    final result = expectLater(opening, throwsA(isA<SshExecClosed>()));
    final peer = await accepted.future;
    addTearDown(peer.destroy);
    final peerClosed = Completer<void>();
    peer.listen((_) {}, onError: (Object _) {}, onDone: peerClosed.complete);
    cancelled.complete();
    await result.timeout(const Duration(seconds: 2));
    await peerClosed.future.timeout(const Duration(seconds: 2));
  });
}
