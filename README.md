# pi-memory

On-demand, per-project durable memory for the [pi coding agent](https://github.com/earendil-works/pi).
Decisions, constraints, and non-obvious project context survive compaction and session
switches — stored as plain files inside the project you are working in.

```text
.pi/memory/
├── log.jsonl      append-only journal of every memory write (rotates at 4 MB)
├── memories/      one fact per .md, YAML frontmatter (auto-extraction + durable writes)
├── archive/       superseded fact files (dream removals + remember supersedes:) — recovery trail, never injected/recalled
├── MEMORY.md      hand-editable curated notes + auto-managed "## Memory files" index
├── DIGEST.md      auto-generated digest of consolidated facts (with Why lines)
├── proposals.md   auto-generated review queue (AGENTS.md contradictions + promotion candidates)
├── config.json    optional tuning
└── state.json     per-session extraction cursors + project state (dream runs, memory snapshots)
```

The store is plain files: readable with the extension off, shareable via git if you
want, removable with `rm -rf .pi/memory`. Nothing is ever written to the agent
directory.

## Features

- **`memory` tool** — `remember` (store a decision/action/note/context/task;
  `durable: true` promotes it to a fact file + index pointer; `file:` with
  `durable: true` updates that fact file in place, `supersedes:` archives replaced
  fact files under `archive/`), `forget` (delete
  an exact fact file or the best query matches — file, journal lines, and index
  pointers), `recall` (token-scored search with per-session query cache,
  surfaced-entry ranking, and a char budget), `recent`, `verify`/`stale`
  (stamp a fact checked-current — provisional facts promote immediately — or
  verified-wrong, which excludes it from injection and blocks promotion).
  Every search view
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
  Newly extracted facts start **provisional** (unconfirmed, `evidence_session`
  stamped); see promotion below. Long runs are extracted in **chunked
  windows** (cursor advances per chunk, up to 16 chunks per settled run), so
  early decisions in a huge session are no longer lost to tail truncation;
  failures back off exponentially (30s→30m, session-disabled after 5).
- **Idle promotion (provisional → consolidated)** — extraction queues its new
  facts per session in `state.json`; once the session's latest activity is
  older than `promotionIdleHours` (default 6h, clamped 1–48), a host-side pass
  flips them to `consolidated`. pi has no daemon, so eligibility is checked at
  every `session_start` and after settled runs in long-lived sessions (plus
  `/mem promote` to force it); at most `promotionMaxPerStartup` (default 16)
  flip per pass, the rest stay queued. Provisional facts are labelled
  "unconfirmed" and ranked below consolidated ones in injection and `recall`.
  Explicit `memory` writes and dream writes are consolidated immediately.
  The same checkpoints **materialize journal-only entries** (non-durable
  `remember` notes and legacy single-shot fallback entries) into fact files —
  explicit notes as consolidated, auto-extracted ones as provisional queued
  under their original session — replacing their journal lines in place, so
  every retained fact goes through the same lifecycle. Usage/feedback
  (injected/recalled counts, `verifiedAt`, stale marks) persists per fact in
  `state.json`; dream receives a usage summary and archives stale and
  tracked-but-long-unused facts (`maxUnusedDays`, default 90). Absence of a
  usage record (legacy facts) means *unknown*, never "unused".
- **`/mem dream` consolidation** — an idempotent consolidation pass (Claude
  Code Auto Dream parity): a confined subagent reviews the *whole* store **and
  recent session transcripts** (narrow grep only), merges near-duplicate fact
  files, resolves contradictions (newer information wins), deletes superseded
  facts, recovers durable signal the extractor missed, and reconciles facts
  against `AGENTS.md` (the maintained doc wins; a newer contradicting fact is
  annotated, never silently resolved). A failed pass rolls the store back to
  its pre-dream state; a successful pass **archives** every file it removes
  under `.pi/memory/archive/<timestamp>/` before dropping its journal lines,
  so a wrong consolidation stays recoverable. **Auto-dream** fires by default once
  `autoDreamMinSessions` sessions have settled in `autoDreamMinHours` since the
  last dream (interactive runs only; `/mem auto-dream off` to disable). The
  index and journal are updated host-side afterwards; single-flight via an
  in-process set + PID-checked `.dream.lock`, and extraction passes skip
  while a dream runs.
- **Injected `<memory>` section** — recent durable entries in the system prompt
  (newest journal line per fact file), snapshotted once per session so the
  prompt stays prefix-cache friendly. Retrieval is **body-aware**: fact bodies
  (incl. `**Why:**` lines) are searchable in `recall` and injected, orphan
  fact files (e.g. after journal rotation) are synthesized into entry sets,
  and quota/budget ranking layers confirmed > provisional > stale, then
  origin authority (user-asserted facts win slots over inferred ones).
  `DIGEST.md` carries the consolidated summary for human review.
- **Per-session controls + opt-in global tier** — `/mem use on|off` (inject
  into this session), `/mem learn on|off` (this session feeds auto-extraction;
  explicit `remember` still works), `/mem session` (show both). Optional
  cross-project `globalMemory` tier (off by default) additionally injects a
  global store (`<agentDir>/memory/` or `globalMemoryDir`) below project facts.
- **`/mem` commands** — `/mem` (latest entries), `/mem last [n]`, `/mem path`,
  `/mem audit [fix]` (schema/orphan/duplicate/secret-like issues; `fix` repairs
  structural ones — links orphans, drops missing pointers, materializes
  journal-only entries),
  `/mem promote` (force idle promotion of provisional facts now),
  `/mem migrate` (upgrade the store layout now — see Upgrading),
  `/mem proposals` (AGENTS.md contradictions + promotion candidates),
  `/mem use|learn on|off`, `/mem session`, `/mem global on|off|path`,
  `/mem clear` (confirm, back up to `archive/<timestamp>-pre-clear/`, then reset),
  `/mem auto on|off`, `/mem auto-dream on|off` (consolidation gating),
  `/mem dream [focus]` (consolidate the store),
  `/mem zcode [dir]` (idempotent one-way import from ZCode's
  per-project memory store; nothing is imported automatically),
  `/mem zcode promote [all|<query>|1,4-9]` (turn imported copies into
  fact cards; idempotent via a content-hash manifest).
- **Privacy by construction** — secrets/credentials are rejected host-side on every
  write path (extraction subagent, single-shot fallback, `memory remember`),
  not just prompt-discouraged, and fact files are schema-validated (name/description/
  type required; `created` preserved and `updated` stamped on updates);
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
pi install git:github.com/dodysw3/pi-memory@v1.4.0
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

Inspect with `/mem`, audit store integrity with `/mem audit`, consolidate the store with `/mem dream` (merges duplicates,
resolves contradictions, removes superseded facts — or let auto-dream do it on
its own gate), search with the `memory` tool
(`recall`), and edit `MEMORY.md` by hand anytime — curated content above the
`## Memory files` heading is never touched by the extension.

### Upgrading existing stores

Stores are plain files and upgrade **lazily, in place, and idempotently** —
there is nothing to run by hand (a promotion checkpoint at `session_start`
does it; `/mem migrate` forces it immediately). The store layout version is
stamped in `state.json` (`storeVersion`); absence means a legacy v1 store.

- **Legacy fact files are not rewritten.** Missing `status` reads as
  consolidated, missing `updated` defaults to `created`, and no usage
  history is fabricated (a fact with no usage record is *unknown*, not
  unused, so decay never mass-archives pre-upgrade facts). New frontmatter
  fields are additive and ignored by older builds, so downgrading is safe.
- **Journal-only entries materialize.** Non-durable `remember` notes and
  legacy single-shot fallback entries become fact files (explicit notes
  consolidated; auto-extracted ones provisional, queued under their original
  session/timestamp) and their journal lines are replaced by file-backed
  promotion lines — no duplicate facts in any view. ZCode import/promote
  bookkeeping and secret-like entries deliberately stay journal-only
  (`/mem audit` flags the latter; forget them to purge).
- **Unqueued provisional files** (written by an earlier provisional-aware
  build) join the pending queue under their `evidence_session`/updated date.
- **Derived artifacts (v3):** `DIGEST.md` and `proposals.md` are generated
  host-side on every index rebuild (consolidated digest with Why lines;
  AGENTS.md contradiction + promotion-candidate queue), and the usage map is
  initialized empty. Migrations run as ordered version steps, each stamped
  after it completes, so future layout changes slot in the same way.
- **Interruption-safe:** the version stamp is written last; a killed
  migration simply re-runs (materialization is line-replacing, queue merges
  dedupe). To undo an upgrade, `git checkout` the `.pi/memory/` directory —
  pre-upgrade files remain valid for older builds.
- Opt out of materialization with `"materializeJournalOnly": false`
  (journal-only notes then stay journal-only, as before).

### Config (`.pi/memory/config.json`)

| Key | Default | Meaning |
|---|---|---|
| `autoExtract` | `true` | Background extraction after each settled run |
| `autoExtractMaxMessages` | `24` | Conversation messages handed to the extractor |
| `autoExtractMinWords` | `3` | Words of new user prose needed to trigger a pass |
| `autoExtractMaxTurns` | `5` | Tool-call rounds the subagent may use |
| `autoExtractModel` | `""` | Model override `"provider/modelId"`, or preset `"economy"` (cheapest-looking available model); "" = active model |
| `dreamMaxTurns` | `12` | Tool-call rounds the `/mem dream` subagent may use |
| `dreamModel` | `""` | Model override for `/mem dream`, or preset `"quality"` (strongest-looking available model); "" = `autoExtractModel`, then active model |
| `autoDream` | `true` | Fire a consolidation pass on the auto-dream gate (interactive runs only) |
| `autoDreamMinSessions` | `5` | Sessions touched since the last dream needed to fire |
| `autoDreamMinHours` | `24` | Hours since the last dream needed to fire |
| `autoPromote` | `true` | Idle-promote provisional auto-extracted facts to consolidated |
| `promotionIdleHours` | `6` | Idle hours (latest session activity) before promotion; checked at session start / after settled runs (no daemon) |
| `promotionMaxPerStartup` | `16` | Max provisional files flipped per promotion pass; the rest stay queued |
| `materializeJournalOnly` | `true` | Turn journal-only entries into fact files at promotion/migration checkpoints |
| `maxUnusedDays` | `90` | Dream decay window: tracked facts unused this long (unverified) are archived unless standing decisions; `0` disables |
| `useMemories` | `true` | Global gate for injecting memories (per-session `/mem use off` also applies) |
| `globalMemory` | `false` | Opt-in cross-project tier injected below project facts (read-only for extraction) |
| `globalMemoryDir` | `""` | Global tier override ("" = `<agentDir>/memory`; relative = cwd-relative) |
| `archiveRetentionDays` | `0` | Prune `archive/<stamp>` backups older than this at promotion checkpoints; `0` = forever |
| `proposalMinUses` | `10` | Tracked uses before a fact is proposed for AGENTS.md in `proposals.md` |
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
