# Changelog

## [1.0.0] - 2026-12-08

Initial release.

- `memory` tool: `remember` (with `durable: true` promotion to a fact file), token-scored `recall` with per-session query cache + surfaced-entry ranking + char budget, `recent`.
- ZCode-style background auto-extraction: after each settled run, a tool-equipped subagent (SDK session; read/grep/find/ls + a `write_memory` tool confined to `.pi/memory/memories/`, turn-capped) curates durable facts; one pass per project at a time (latest snapshot wins); single-shot fallback if SDK setup fails.
- Storage: one fact per `.md` with YAML frontmatter, auto-managed `## Memory files` index in `MEMORY.md`, append-only `log.jsonl` journal with rotation, per-session cursors in `state.json`.
- Injected `<memory>` prompt section, snapshotted once per session (prefix-cache friendly).
- `/mem`, `/mem last [n]`, `/mem path`, `/mem auto on|off`, `/mem zcode [dir]` (idempotent one-way import from ZCode's per-project store).
- Config via `.pi/memory/config.json`; footer status entry; `PI_MEMORY_DEBUG=1` diagnostics.
