import 'package:dsh_app/l10n/l10n.dart';
import 'package:dsh_app/ui/chat/widgets/notice_row.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/harness.dart';

void main() {
  Widget banner(String? details) => testApp(
    Scaffold(
      body: ErrorBanner(message: '发送失败', details: details, onDismiss: () {}),
    ),
  );

  testWidgets('the raw error folds out, copies with the wording, and folds back for another one', (tester) async {
    final copied = <String>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') copied.add((call.arguments as Map)['text'] as String);
      return null;
    });
    await tester.pumpWidget(banner('gateway/internal\nresume failed: boom'));
    expect(find.textContaining('resume failed'), findsNothing);

    await tester.tap(find.text('发送失败'));
    await tester.pumpAndSettle();
    expect(find.textContaining('resume failed: boom'), findsOneWidget);

    await tester.tap(find.text(appL10n.commonCopy));
    await tester.pump();
    expect(copied, ['发送失败\ngateway/internal\nresume failed: boom']);
    await tester.pump(const Duration(seconds: 10));
    await tester.pumpAndSettle();

    await tester.pumpWidget(banner('agent-preset/invalid\nlocal-adb-link'));
    await tester.pumpAndSettle();
    expect(find.textContaining('local-adb-link'), findsNothing);
    await tester.tap(find.byTooltip(appL10n.commonDetails));
    await tester.pumpAndSettle();
    expect(find.textContaining('local-adb-link'), findsOneWidget);
  });

  testWidgets('a banner whose wording says it all has nothing to fold out', (tester) async {
    await tester.pumpWidget(banner(null));
    expect(find.byTooltip(appL10n.commonDetails), findsNothing);
    expect(find.text(appL10n.commonCopy), findsNothing);
  });
}
