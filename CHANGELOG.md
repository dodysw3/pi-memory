# Changelog

## [1.4.0] - 2026-12-09

- Dream → synthesizer (Claude Code Auto Dream parity, extended): `/mem dream`
  now also **gathers recent signal** — the subagent gets the newest pi session
  transcripts (`.pi/agent/sessions/<project>/*.jsonl`, listed newest-first in
  its prompt) and greps them narrowly to recover durable facts the extractor
  missed and to synthesize across sessions. It reconciles facts against
  `AGENTS.md` (maintained doc wins for procedures; a newer contradicting fact
  is annotated "verify which is current" and surfaced in the summary, never
  silently resolved), and may run ≤3 bounded verification checks (path exists /
  one narrow grep) for high-value facts instead of a blanket no-verification ban.
- **Auto-dream** (default on, interactive runs only): fires once
  `autoDreamMinSessions` (5) sessions have settled in `autoDreamMinHours` (24)
  since the last dream — Claude Code's gating. `/mem auto-dream on|off`
  toggles; `lastDreamAt` in `state.json` drives the gate. Headless/print runs
  stay fast (manual `/mem dream` still works there).
- Dream robustness: `.dream.lock` now checks holder-pid liveness (a fresh lock
  whose pid is dead is taken over; ts-only expiry is the fallback), and a
  failed dream pass **rolls the store back** to its pre-dream snapshot instead
  of leaving half-consolidated files (or leaking the lock).
- Fact body structure (extraction + dream prompts): fact, then `**Why:**` and
  `**How to apply:**` lines when they add something — the why is what lets a
  future session judge edge cases. `description` tightened to a ≤150-char
  one-line hook (the `MEMORY.md` index is rebuilt from these), and the index
  itself is capped at 200 pointers (newest kept, overflow noted) so it stays a
  scannable index, not a dump.
- Injected `<memory>` section carries the staleness policy: entries are
  point-in-time context — verify anything naming a file/flag/command, trust
  current observation on conflict, and update or remove the stale entry.

- Display-time journal dedupe: injection (`buildSection`), the extraction
  context, `recall`, `recent`, and `/mem last` now show only the newest
  journal line per fact file (journal-only entries key on exact text), so
  revision churn ("(updated) …", "(consolidated) …") no longer duplicates a
  fact in the injected `<memory>` section or floods recall results. The
  journal itself stays append-only — nothing in `log.jsonl` is rewritten.
  Dedupe happens inside the once-per-session section snapshot, so the
  system prompt remains byte-stable across turns (prefix-cache friendly).
- **Fixed:** ZCode reimport identity — reimporting an edited note (same source
  path) now reuses the copy path already assigned to that source instead of
  forking a `-2.md` duplicate, so `/mem zcode promote` refreshes the existing
  card instead of creating a second one and leaving both versions active in
  `memories/`. The assigned path is reused unless another source shares it
  (then the edit forks, keeping the shared copy intact); a title change no
  longer renames the copy. Regression tests: `npm test`
  (`test/zcode-reimport.test.ts`).

## [1.3.0] - 2026-12-09

- `/mem zcode promote [all|<query>|1,4,7-9]`: turn imported ZCode copies
  (`.pi/memory/zcode-import/*.md`) into one-fact-per-file cards under
  `memories/` + the `MEMORY.md` index. Import alone still never creates cards.
- A bare `/mem zcode promote` (or `list`) shows the imported copies with a ✓
  for those that already have a card, plus promotion hints.
- Idempotent via a content-hash manifest (`zcode-import/promoted.json`):
  unchanged copies whose card still exists are skipped; a changed copy
  overwrites its recorded card instead of creating a `-2` duplicate.
  Promoted copies get `created`/`source: zcode-import` frontmatter metadata
  (body untouched). One summary journal entry per run (tool `zcode-promote`);
  the `MEMORY.md` index is rebuilt host-side.

## [1.2.0] - 2026-12-08

- `/mem dream [focus]`: manual store consolidation (Claude Code Auto Dream
  parity, manual trigger). A confined subagent (the same read/grep/find/ls +
  write_memory/delete_memory tools as extraction, turn-capped at
  `dreamMaxTurns`) reviews the whole store: merges near-duplicate fact files
  (keeping the original `created` date), resolves contradictions (newer
  information wins), and deletes superseded facts. Idempotent — re-running on
  a consolidated store is a no-op.
- Dream bookkeeping happens host-side: changed files are journaled with a
  `(consolidated)` prefix (tool `dream`), journal lines for removed files are
  dropped (no recall leak), the `MEMORY.md` index is rebuilt, and the project
  snapshot + `lastDreamAt` are recorded in `state.json`. The subagent never
  touches `MEMORY.md` or `log.jsonl` directly.
- Single-flight: an in-process set plus a cross-process `.dream.lock` (atomic
  `wx` create, 30-minute stale takeover); extraction passes skip while a dream
  runs, and `/mem dream` refuses while an extraction pass is in flight.
- Shared `journalPassChanges` helper now backs both the extraction and dream
  passes (diff → journal → drop removed lines → rebuild index → snapshot).
- Config: `dreamModel` ("" = `autoExtractModel`, then the session model) and
  `dreamMaxTurns` (default 12).

## [1.1.0] - 2026-12-08

- `memory forget` action: delete an exact fact file (`file:`) or the best query
  matches (up to 10) — removes the fact file(s), journal lines, and index
  pointers; MEMORY.md curated notes are never touched.
- Extraction subagent gains a confined `delete_memory` tool: a transcript
  "forget X" request now deletes the matching fact file and drops its journal
  lines (no content tombstones that recall could resurface).
- Direct-write gate (ZCode parity): an extraction pass is skipped when
  `memories/` changed on disk since the last pass (project-level hash snapshot
  in `state.json`, survives sessions); the skip refreshes the snapshot so the
  next pass runs normally.
- Extraction prompts: parallel-reads-then-parallel-writes workflow and a
  no-verification stance (ZCode prompt parity); content the user asked to
  forget is never saved or resurrected.
- Auto-extract notifications list the changed files and warn that this session's
  injected `<memory>` snapshot predates them.

## [1.0.0] - 2026-12-08

Initial release.

- `memory` tool: `remember` (with `durable: true` promotion to a fact file), token-scored `recall` with per-session query cache + surfaced-entry ranking + char budget, `recent`.
- ZCode-style background auto-extraction: after each settled run, a tool-equipped subagent (SDK session; read/grep/find/ls + a `write_memory` tool confined to `.pi/memory/memories/`, turn-capped) curates durable facts; one pass per project at a time (latest snapshot wins); single-shot fallback if SDK setup fails.
- Storage: one fact per `.md` with YAML frontmatter, auto-managed `## Memory files` index in `MEMORY.md`, append-only `log.jsonl` journal with rotation, per-session cursors in `state.json`.
- Injected `<memory>` prompt section, snapshotted once per session (prefix-cache friendly).
- `/mem`, `/mem last [n]`, `/mem path`, `/mem auto on|off`, `/mem zcode [dir]` (idempotent one-way import from ZCode's per-project store).
- Config via `.pi/memory/config.json`; footer status entry; `PI_MEMORY_DEBUG=1` diagnostics.
