// Plan/73 — the thinking box: reasoning renders dimmed and EXPANDED by
// default; tapping the box collapses it (content gone), tapping again
// re-expands. Collapse state is per-widget ephemeral state, not persisted.

import 'package:app/domain/session_state.dart';
import 'package:app/ui/chat/widgets/agent_markdown.dart';
import 'package:app/ui/chat/widgets/streaming_bubble.dart';
import 'package:app/ui/chat/widgets/thinking_box.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Future<void> pump(WidgetTester tester, String text) {
    return tester.pumpWidget(
      MaterialApp(home: Scaffold(body: ThinkingBox(text: text))),
    );
  }

  testWidgets('starts expanded with the reasoning visible', (tester) async {
    await pump(tester, 'weighing two options');

    expect(find.text('thinking'), findsOneWidget);
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);
  });

  testWidgets('tap collapses the content, tap again re-expands it', (
    tester,
  ) async {
    await pump(tester, 'weighing two options');

    await tester.tap(find.byKey(const Key('thinking-box')));
    await tester.pump();
    expect(find.byKey(const Key('thinking-content')), findsNothing);
    expect(find.text('thinking'), findsOneWidget);

    await tester.tap(find.byKey(const Key('thinking-box')));
    await tester.pump();
    expect(find.byKey(const Key('thinking-content')), findsOneWidget);
  });

  testWidgets(
    'a collapsed box keeps its own state across a rebuild of the SAME box',
    (tester) async {
      await pump(tester, 'first');
      await tester.tap(find.byKey(const Key('thinking-box')));
      await tester.pump();
      expect(find.byKey(const Key('thinking-content')), findsNothing);

      // New reasoning for the same widget instance stays collapsed.
      await tester.pumpWidget(
        MaterialApp(home: Scaffold(body: ThinkingBox(text: 'second'))),
      );
      expect(find.byKey(const Key('thinking-content')), findsNothing);
    },
  );

  testWidgets(
    'streaming bubble renders the live thinking box ABOVE the answer text',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StreamingBubble(
              const StreamingMessage(
                inReplyTo: 'x',
                buffer: 'the answer',
                thinkingBuffer: 'weighing options',
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      expect(find.byKey(const Key('thinking-box')), findsOneWidget);
      expect(find.byKey(const Key('thinking-content')), findsOneWidget);

      final box = tester.getRect(find.byKey(const Key('thinking-box')));
      // Last markdown in tree order = the answer (the box holds the first).
      final answer = tester.getRect(find.byType(AgentMarkdown).last);
      expect(box.bottom, lessThanOrEqualTo(answer.top + 1));
      expect(find.byKey(const Key('streaming-cursor')), findsOneWidget);
    },
  );
}
