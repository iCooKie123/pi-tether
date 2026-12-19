// Plan/32a — the thinking cursor: an empty StreamingMessage renders just the
// blinking cursor (no text), so the cursor shows during the pre-chunk gap.

import 'package:app/domain/session_state.dart';
import 'package:app/ui/chat/widgets/agent_markdown.dart';
import 'package:app/ui/chat/widgets/streaming_bubble.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Future<void> pump(WidgetTester tester, StreamingMessage m) {
    return tester.pumpWidget(
      MaterialApp(home: Scaffold(body: StreamingBubble(m))),
    );
  }

  testWidgets('empty buffer shows ONLY the blinking cursor', (tester) async {
    await pump(tester, const StreamingMessage(inReplyTo: 'x'));
    await tester.pump(); // single frame — the cursor animation repeats forever
    expect(find.byKey(const Key('streaming-cursor')), findsOneWidget);
    expect(find.byType(Text), findsNothing);
  });

  testWidgets('cursor sits one line BELOW the response (not inline)', (
    tester,
  ) async {
    await pump(
      tester,
      const StreamingMessage(inReplyTo: 'x', buffer: 'a long enough reply'),
    );
    await tester.pump();
    expect(find.byType(AgentMarkdown), findsOneWidget);
    final md = tester.getRect(find.byType(AgentMarkdown));
    final cursor = tester.getRect(find.byKey(const Key('streaming-cursor')));
    // Below the rendered markdown, and left-aligned — never floating aside.
    expect(cursor.top, greaterThanOrEqualTo(md.bottom - 0.5));
    expect(cursor.left, closeTo(md.left, 1));
  });

  // Plan/73 — domain contract: the two buffers must not clobber each other.
  test('appendDelta preserves thinkingBuffer and vice versa (plan/73)', () {
    const m = StreamingMessage(inReplyTo: 'x');
    final withThinking = m.appendThinking('why');
    expect(withThinking.thinkingBuffer, 'why');
    expect(withThinking.buffer, isEmpty);

    final both = withThinking.appendDelta('answer');
    expect(both.thinkingBuffer, 'why');
    expect(both.buffer, 'answer');

    // thinkingBuffer participates in equality (UI diffs on ==).
    expect(both, isNot(withThinking));
    expect(both.hashCode, isNot(withThinking.hashCode));
    expect(withThinking, const StreamingMessage(inReplyTo: 'x', thinkingBuffer: 'why'));
  });
}
