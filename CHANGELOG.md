# Changelog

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
