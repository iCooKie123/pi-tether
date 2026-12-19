import 'package:app/ui/chat/widgets/agent_markdown.dart';
import 'package:app/ui/core/themes/themes.dart';
import 'package:flutter/material.dart';

// ---------------------------------------------------------------------------
// ThinkingBox — dimmed reasoning box attached to an assistant turn (plan/73)
// ---------------------------------------------------------------------------

/// The assistant's reasoning text, rendered as a dimmed markdown card. Content
/// is visible by DEFAULT (ChatGPT/Claude style); tapping the box toggles
/// collapse. The collapsed state is per-message, ephemeral widget state — it is
/// never persisted, so a re-sync always re-expands.
class ThinkingBox extends StatefulWidget {
  final String text;
  const ThinkingBox({required this.text, super.key});

  @override
  State<ThinkingBox> createState() => _ThinkingBoxState();
}

class _ThinkingBoxState extends State<ThinkingBox> {
  bool _collapsed = false;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final typo = context.typo;
    return Align(
      alignment: Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: GestureDetector(
          key: const Key('thinking-box'),
          // Opaque so taps land on the padding/empty area too.
          behavior: HitTestBehavior.opaque,
          onTap: () => setState(() => _collapsed = !_collapsed),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            decoration: BoxDecoration(
              color: colors.surface,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: colors.border),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        'thinking',
                        style: typo.monoSmall.copyWith(
                          color: colors.muted2,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    Text(
                      _collapsed ? '▸' : '▾',
                      style: typo.monoSmall.copyWith(color: colors.muted2),
                    ),
                  ],
                ),
                if (!_collapsed) ...[
                  const SizedBox(height: 4),
                  // Dimmed markdown (same renderer as AssistantBubble).
                  // Opacity ~0.6 on the whole card == dimmed onSurface; the
                  // mono 12.5 body is already the app's smaller chat font.
                  // NOT selectable: a selection gesture would swallow the tap
                  // that toggles collapse.
                  Opacity(
                    opacity: 0.6,
                    child: AgentMarkdown(
                      widget.text,
                      key: const Key('thinking-content'),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
