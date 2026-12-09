# pi-memory

On-demand, per-project durable memory for the [pi coding agent](https://github.com/earendil-works/pi).
Decisions, constraints, and non-obvious project context survive compaction and session
switches — stored as plain files inside the project you are working in.

```text
.pi/memory/
├── log.jsonl      append-only journal of every memory write (rotates at 4 MB)
├── memories/      one fact per .md, YAML frontmatter (auto-extraction + durable writes)
├── MEMORY.md      hand-editable curated notes + auto-managed "## Memory files" index
├── config.json    optional tuning
└── state.json     per-session extraction cursors + project state (dream runs, memory snapshots)
```

The store is plain files: readable with the extension off, shareable via git if you
want, removable with `rm -rf .pi/memory`. Nothing is ever written to the agent
directory.

## Features

- **`memory` tool** — `remember` (store a decision/action/note/context/task;
  `durable: true` promotes it to a fact file + index pointer), `forget` (delete
  an exact fact file or the best query matches — file, journal lines, and index
  pointers), `recall` (token-scored search with per-session query cache,
  surfaced-entry ranking, and a char budget), `recent`. Every search view
  (injection, `recall`, `recent`, `/mem last`) shows only the newest journal
  line per fact file, so revision churn never duplicates a fact; `log.jsonl`
  itself stays append-only.
- **Background auto-extraction** — after each settled run, a tool-equipped subagent
  (read/grep/find/ls over the project + a `write_memory` tool confined to
  `.pi/memory/memories/`, turn-capped) decides what durable facts the conversation
  produced and saves them as one-fact-per-file memories. One pass per project at a
  time (a run settling mid-pass marks *pending*; the latest snapshot wins). Skipped
  when the memory tool already wrote this run, or when no new real user prose since
  the last pass. Falls back to a single-shot pass if SDK session setup fails.
- **`/mem dream` consolidation** — an idempotent consolidation pass (Claude
  Code Auto Dream parity): a confined subagent reviews the *whole* store **and
  recent session transcripts** (narrow grep only), merges near-duplicate fact
  files, resolves contradictions (newer information wins), deletes superseded
  facts, recovers durable signal the extractor missed, and reconciles facts
  against `AGENTS.md` (the maintained doc wins; a newer contradicting fact is
  annotated, never silently resolved). A failed pass rolls the store back to
  its pre-dream state. **Auto-dream** fires by default once
  `autoDreamMinSessions` sessions have settled in `autoDreamMinHours` since the
  last dream (interactive runs only; `/mem auto-dream off` to disable). The
  index and journal are updated host-side afterwards; single-flight via an
  in-process set + PID-checked `.dream.lock`, and extraction passes skip
  while a dream runs.
- **Injected `<memory>` section** — recent durable entries in the system prompt
  (newest journal line per fact file), snapshotted once per session so the
  prompt stays prefix-cache friendly.
- **`/mem` commands** — `/mem` (latest entries), `/mem last [n]`, `/mem path`,
  `/mem auto on|off`, `/mem auto-dream on|off` (consolidation gating),
  `/mem dream [focus]` (consolidate the store),
  `/mem zcode [dir]` (idempotent one-way import from ZCode's
  per-project memory store; nothing is imported automatically),
  `/mem zcode promote [all|<query>|1,4-9]` (turn imported copies into
  fact cards; idempotent via a content-hash manifest).
- **Privacy by construction** — extraction never persists secrets/credentials;
  genuine "don't remember this" opt-outs in the transcript are respected, and a
  "forget X" request deletes the matching memory instead of leaving it to
  resurface. Turn-scoped instructions ("just do X", "don't call tools") do not
  block curation.

## Install

Requires pi **1.8.0** or newer.

```bash
# Personal — loads for every project on this machine
pi install git:github.com/dodysw3/pi-memory

# Project only — written to .pi/settings.json (project trust required)
pi install -l git:github.com/dodysw3/pi-memory

# One-shot trial — no settings change
pi -e git:github.com/dodysw3/pi-memory

# Pinned to a release
pi install git:github.com/dodysw3/pi-memory@v1.3.0
```

Installing the package auto-loads the extension; scope it by installing it in personal
vs project settings, or toggle it per project with `pi config`. Prefer fully manual
opt-in? Copy `extensions/pi-memory.ts` anywhere outside an `extensions/` directory and
load it per run: `pi -e /path/to/pi-memory.ts`.

## Usage

Just work. Durable writes happen two ways:

1. **Explicitly** — ask the agent to remember something, or have it call the `memory`
   tool (`remember` with a tag; `durable: true` for a fact file).
2. **Automatically** — after a run settles, the extraction subagent curates whatever
   durable facts the conversation produced. Toggle with `/mem auto off|on`, or
   `"autoExtract": false` in `.pi/memory/config.json`.

Inspect with `/mem`, consolidate the store with `/mem dream` (merges duplicates,
resolves contradictions, removes superseded facts — or let auto-dream do it on
its own gate), search with the `memory` tool
(`recall`), and edit `MEMORY.md` by hand anytime — curated content above the
`## Memory files` heading is never touched by the extension.

### Config (`.pi/memory/config.json`)

| Key | Default | Meaning |
|---|---|---|
| `autoExtract` | `true` | Background extraction after each settled run |
| `autoExtractMaxMessages` | `24` | Conversation messages handed to the extractor |
| `autoExtractMinWords` | `3` | Words of new user prose needed to trigger a pass |
| `autoExtractMaxTurns` | `5` | Tool-call rounds the subagent may use |
| `autoExtractModel` | `""` | Model override `"provider/modelId"` ("" = active model) |
| `dreamMaxTurns` | `12` | Tool-call rounds the `/mem dream` subagent may use |
| `dreamModel` | `""` | Model override for `/mem dream` ("" = `autoExtractModel`, then active model) |
| `autoDream` | `true` | Fire a consolidation pass on the auto-dream gate (interactive runs only) |
| `autoDreamMinSessions` | `5` | Sessions touched since the last dream needed to fire |
| `autoDreamMinHours` | `24` | Hours since the last dream needed to fire |
| `injectBudgetChars` | `2400` | Char budget of the injected prompt section |
| `recallBudgetChars` | `24576` | Char budget of recall results per session |
| `maxLogBytes` | `4194304` | log.jsonl rotation ceiling (oldest half dropped) |
| `notifyOnStart` | `false` | Notify entry count on session start |
| `zcodeMemoriesDir` | `""` | Override for ZCode's memories base dir |

Set `PI_MEMORY_DEBUG=1` for extraction diagnostics on stderr.

## Development

Single file, no build step, no runtime dependencies beyond what pi provides
(`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `typebox` — declared as
peer dependencies, never bundled):

```bash
bun build extensions/pi-memory.ts --outdir /tmp/out \
  --external @earendil-works/pi-ai --external @earendil-works/pi-coding-agent --external typebox
```

## License

MIT
