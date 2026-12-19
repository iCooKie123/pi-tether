# Plano 73 — Conteúdo de thinking (raciocínio) no app

**Objetivo**: mostrar o **conteúdo de thinking** (reasoning) que o SDK produz
durante um turn — stream ao vivo (`thinking_chunk`) e replay no
`session_sync` (evento `thinking`) — **só pra apps que declararam a
capacidade**. Apps antigos não recebem nada novo: capability é **aprendido**,
não assumido.

Resultado esperado: app thinking-capable pareado → durante um turn com
reasoning, o balão mostra o raciocínio em delta-stream (colapsável) →
`session_sync` reencontra os eventos `thinking` **antes** do `agent_message`
que eles precedem → app sem a flag vê exatamente o fio de antes (0 frames
novos).

## Por que essa direção

O SDK emite `AssistantMessageEvent.thinking_delta` (delta de raciocínio) e
persista blocos `ThinkingContent { type:"thinking"; thinking:string }` no
content-array da mensagem assistant (antes dos blocos `text`). Hoje o
pi-extension ignora ambos — o reasoning acontece na Pi e nunca chega ao app.

**Gate por capability**: um app antigo que recebe um `type` que não conhece
persista a frame como bolha de erro (caminho `unsupported_type`). Emitir
thinking pra todo mundo quebraria o app existente. Por isso a emissão é
condicionada a `session_sync.thinking: true` — o mesmo padrão de flag de
capacidade do `WireModel.vision` (plano 30), só que aqui declarado por quem
**recebe**.

Transporte: delta inline no `ct` opaco que já existe — **relay não muda**.

## Não-objetivos (cortados explicitamente)

- ❌ Streaming de `thinking` pra peers não-capable (gate rígido).
- ❌ Render no app nesta fatia (Wave C, fora do escopo deste plano).
- ❌ Persistência de thinking fora do `_messageBuffer`/mirror cache.
- ❌ Canal binário / chunked no relay (Trilha 2 do plano 30).
- ❌ Handshake de capability no pair (shortcut: aprendido no primeiro
  `session_sync` — ver Risco 3).

---

## Decisões fixadas (2026-11-29)

| # | Decisão | Valor |
|---|---|---|
| 1 | Escopo | **Só pi-extension** + protocolo nesta fatia; app renderiza na Wave C; **relay inalterado** |
| 2 | Capability | `session_sync.thinking?: true` declarado pelo app; extensão memoriza por peer-id (`_thinkingCapablePeers`) a partir do primeiro sync que declara |
| 3 | Live | `message_update` com `ae.type === "thinking_delta"` → `thinking_chunk { in_reply_to, delta }` **só** pra capable (`_broadcastToThinkingCapable`) |
| 4 | Histórico | Evento `thinking { ts, in_reply_to, text }` emitido **antes** do `agent_message` da mesma mensagem (ordem do content-array do SDK); `in_reply_to` igual ao do `agent_message` |
| 5 | `_stringifyContent` | **Não toca** — é compartilhado com texto de tool/user; thinking tem branch próprio no mapper |
| 6 | Clamp | Texto de thinking truncado a **16 KB** por evento + sufixo `… (truncated)` — mantém `session_history` sob o teto de **4 MiB** do relay |
| 7 | Mapper | `_mapAgentMessagesToEvents(messages, includeThinking = false)` — default `false` = caminho antigo byte-idêntico; flag vem do handler do sync |
| 8 | Cleanup | Capability morre com o peer (`_detachPeerChannel`, `_goIdle`, `_onRelayClose` limpam o Set) |

---

## Wire schema

```jsonc
// app → Pi (declaração de capacidade, opcional)
{ "type": "session_sync", "id": "sync-1", "limit": 50, "thinking": true }

// Pi → app(s) capable — delta de raciocínio do turn corrente
{ "type": "thinking_chunk", "in_reply_to": "<turn id>", "delta": "vou ler o arquivo…" }

// evento de histórico (replay só pra sender capable)
{ "ts": 1782250000000, "type": "thinking", "in_reply_to": "sync_1782250000000", "text": "raciocínio completo…" }
```

---

## Wave A — Protocolo

**pi-extension** (`src/protocol/types.ts`):
```ts
| { type: "thinking_chunk"; in_reply_to: string; delta: string }        // ServerMessage
| { type: "session_sync"; id: string; limit?: number; thinking?: boolean } // ClientMessage
| { ts: number; type: "thinking"; in_reply_to: string; text: string }   // SessionHistoryEvent
```
**app** (`lib/protocol/protocol.dart`): idem app-side (parse do
`thinking_chunk` + campo no `session_sync`) — já em andamento, render na
Wave C.

**Aceite**: `pnpm typecheck` verde; tipos espelhados nos dois lados.

---

## Wave B — pi-extension

1. **Gate** (`index.ts`): `_thinkingCapablePeers: Set<string>` populado no
   `_handleSessionSync` quando `msg.thinking === true`; limpo em
   `_detachPeerChannel`/`_goIdle`/`_onRelayClose`. Helper
   `_broadcastToThinkingCapable` filtra o broadcast pelo Set.
   `shortcut: capability aprendido no primeiro session_sync; upgrade pra
   handshake no pair se algum turn rodar antes do sync de ativação.`
2. **Live** (`pi.on("message_update")`): branch `ae.type === "thinking_delta"`
   → `thinking_chunk` via `_broadcastToThinkingCapable`.
3. **Mapper** (`_mapAgentMessagesToEvents`): flag `includeThinking`; branch
   `block.type === "thinking"` emite evento `thinking` (SDK
   `ThinkingContent.thinking`) antes do `agent_message`; clamp 16 KB +
   sufixo via `_truncateThinking` (`THINKING_MAX_CHARS = 16 * 1024`).
   `_handleSessionSync` passa `includeThinking` = capability do sender.

**Aceite**: vitest — (a) `thinking_delta` → `thinking_chunk` só pro capable;
(b) non-capable recebe **zero** `thinking_chunk` (text_delta normal continua);
(c) sync com `thinking:true` replaya `thinking` antes do `agent_message`;
(d) capability off omite thinking do histórico; (e) clamp 16 KB + sufixo.
`pnpm typecheck && pnpm test` verdes.

---

## Wave C — app (render) — **aberta**

- Parse `thinking_chunk` + `thinking` no `protocol.dart` (em andamento).
- `requestSync` envia `thinking: true` quando o app tem render de reasoning.
- Balão: bloco de raciocínio **colapsável** (expandido durante o stream,
  recolhido depois), estilo "thinking" do TUI. Sem custo de token pro user.
- Widget tests: chunk popula bloco; non-capable = nada muda; replay reconstrói.

---

## Wave D — integração + release — **aberta**

- Smoke manual: modelo reasoning ON → stream de thinking no device; modelo
  sem reasoning → nada muda; re-sync reconstrói os blocos.
- Docs: `PROTOCOL.md` (seção Thinking) ✅, `CHANGELOG.md` ✅.
- Release: version bump + tag do pi-extension; app publica na sequência.

---

## Matriz de compatibilidade

| Combinação | Comportamento |
|---|---|
| **ext nova + app velho** | App velho nunca manda `thinking:true` → extensão nunca emite thinking. Fio byte-idêntico ao anterior; zero bolha de erro |
| **ext velha + app novo** | App manda `session_sync { thinking: true }`; extensão velha ignora o campo extra (JSON.parse tolerante) → nenhuma frame nova, nenhum crash |
| **ext nova + app novo** | Deltas ao vivo + replay, gate por peer |

---

## Riscos

1. **Volume de reasoning**: thinking_delta pode ser centenas de KB por turn;
   clamp de 16 KB/evento no replay limita o `session_history`, mas o **live**
   não tem clamp por chunk — o volume total de deltas vai pro wire. Mitigado
   pelo gate (só capable) e por `ct` já base64 (imposto ~+77%, mesmo do plano 30).
2. **Relay em claro**: `ct` é Base64 de JSON em claro — o operador do relay lê
   o raciocínio do modelo (mesmo modelo de confiança dos demais frames; nada
   de E2E). Thinking pode conter dados sensíveis do projeto.
3. **Capacidade aprendida tarde**: se um turn roda **antes** do primeiro
   `session_sync` de um app capable, os deltas daquele turn não chegaram a
   ele (mas o replay do histórico sim). Upgrade: handshake no pair — ver
   `shortcut:` no código.
4. **Teto de 4 MiB**: `session_history` com N eventos de thinking de 16 KB +
   sufixo infla; limite de sync (30 por default) mantém o frame longe do teto.

---

## Definition of Done

- [x] Wave A: `thinking_chunk` + `session_sync.thinking` + evento `thinking` no protocolo (pi-extension)
- [x] Wave B: gate por capability + live `thinking_delta`→`thinking_chunk` + replay com clamp 16 KB; vitest (a–e); `pnpm typecheck && pnpm test` verdes
- [ ] Wave C: parse + render colapsável + `thinking:true` no app; widget tests
- [ ] Wave D: smoke manual device + release (bump/tag pi-extension, app na sequência)
- [x] Docs: `PROTOCOL.md` seção Thinking; `CHANGELOG.md` [Unreleased]

---

## Fork port — review findings (2026-12-18)

Ported from the upstream `plan/73` stash (Waves A+B were done; Wave C shipped in the stash too,
despite the DoD marking it "aberta"). Stash review found:

1. **Dup replay id (fix before merge)**: `pi-extension/src/index.ts:5034` gives every thinking event
   the same `in_reply_to` within a turn; the app turns that into a deterministic row id
   (`app/lib/data/sync/sync_service.dart:872`, `thinking_$inReplyTo`) → multiple thinking blocks per
   turn collide on the id. Fix: unique id per block (e.g. `thinking_${inReplyTo}_${blockIndex}`) +
   multi-thinking-per-turn test.
2. **Capability sticky**: a later sync without `thinking:true` never removes the peer.
   Decision: update per sync (add when declared, delete when not) — 1 line.
3. **Fragile invariant**: `_finalizeThinkingSegment` only works paired with `_finalizeSegment`
   (which nulls `_streaming`). Defensive reset of `thinkingBuffer` or a strong comment.
4. Release: pi-extension before/with the app (flag ignored = feature silently does nothing).

Fork DoD: stash Waves A/B/C + items 1–3 above + `pnpm test && flutter test` green.

(Note: body above this section is the upstream plan, kept in Portuguese verbatim.)

---

## Port resolution (2026-12-19)

Stash ported onto the fork main; review findings disposition:

1. **Dup replay id** — fixed: app replay ids are unique per occurrence
   (`thinking_<reply>`, then `thinking_<reply>_2…`); unit test in
   `app/test/data/sync/sync_service_test.dart`.
2. **Capability sticky** — fixed: `_handleSessionSync` now updates the set per
   sync (add when `thinking: true`, delete otherwise); unit test in
   `pi-extension/src/extension.test.ts`.
3. **Fragile invariant** — `_finalizeThinkingSegment` carries a comment that it
   must stay paired with `_finalizeSegment` (which nulls `_streaming`).
4. **Release order** — pi-extension image + npm before/with the app tag; the
   capability flag is ignored by old extensions, so app-first is safe but
   dead. Release pipeline tags both from one release — satisfied.
