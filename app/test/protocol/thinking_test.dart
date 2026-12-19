// Plan/73 — wire parsing of the `thinking_chunk` ServerMessage and its
// `session_history` `thinking` counterpart (contract: { in_reply_to, delta }
// / { in_reply_to, text, ts }), plus the session_sync capability flag the Pi
// gates reasoning on.

import 'package:app/protocol/protocol.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('thinking_chunk ServerMessage', () {
    test('parses in_reply_to + delta', () {
      final m = ServerMessage.fromJson({
        'type': 'thinking_chunk',
        'in_reply_to': 'r1',
        'delta': 'weighing options',
      });
      final c = m as ThinkingChunk;
      expect(c.inReplyTo, 'r1');
      expect(c.delta, 'weighing options');
    });

    test('unknown kind is not fatal — throws UnsupportedTypeException', () {
      expect(
        () => ServerMessage.fromJson({
          'type': 'thinking_delta',
          'in_reply_to': 'r1',
          'delta': 'x',
        }),
        throwsA(isA<UnsupportedTypeException>()),
      );
    });
  });

  group('thinking session_history event', () {
    test('parses into ThinkingEvt', () {
      final e = SessionHistoryEvent.fromJson({
        'type': 'thinking',
        'ts': 42,
        'in_reply_to': 'a1',
        'text': 'reasoned about it',
      });
      final t = e as ThinkingEvt;
      expect(t.ts, 42);
      expect(t.inReplyTo, 'a1');
      expect(t.text, 'reasoned about it');
    });

    test('a history batch mixing thinking with other events parses', () {
      final h = ServerMessage.fromJson({
        'type': 'session_history',
        'in_reply_to': 'sync1',
        'session_started_at': 0,
        'eos': true,
        'events': [
          {'type': 'user_input', 'ts': 1, 'id': 'u1', 'text': 'hi'},
          {'type': 'thinking', 'ts': 2, 'in_reply_to': 'a1', 'text': 'hmm'},
          {'type': 'agent_message', 'ts': 3, 'in_reply_to': 'a1', 'text': 'ok'},
        ],
      }) as SessionHistory;
      expect(h.events, hasLength(3));
      expect(h.events[1], isA<ThinkingEvt>());
    });

    test('unknown history kind throws UnsupportedTypeException', () {
      expect(
        () => SessionHistoryEvent.fromJson({'type': 'reasoning', 'ts': 1}),
        throwsA(isA<UnsupportedTypeException>()),
      );
    });
  });

  group('session_sync thinking capability', () {
    test('toJson omits thinking when the app does not declare it', () {
      expect(SessionSync(id: 's1').toJson(), {'type': 'session_sync', 'id': 's1'});
    });

    test('toJson emits thinking: true when declared', () {
      final j = SessionSync(id: 's1', thinking: true).toJson();
      expect(j['thinking'], isTrue);
    });
  });
}
