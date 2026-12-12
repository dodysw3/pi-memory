# Changelog

## [1.5.1] - 2026-12-12

- **Secret-scan false positive on placeholder expressions.** The
  `secret-assignment` pattern now treats a backtick as a value quote and
  excludes values containing `<`/`>`, so prose like
  ``stored web password = `sha1(<password>+<same fixed key>)` `` no longer
  flags, while real secrets in code spans (``password = `sk-...` ``) still do.

## [1.5.0] - 2026-12-10

- Backlog completion (body retrieval, per-session controls, proposals,
  chunked extraction, store ops, model presets, global tier):
  - **Body-aware retrieval + digest.** `recall` scores fact bodies (attached
    host-side via `entriesWithBodies`; orphan files synthesized into the entry
    set), injection renders `**Why:**` lines, and `DIGEST.md` (consolidated,
    non-stale, newest first) regenerates with every index rebuild.
  - **Origin weighting.** Facts carry `origin` (user/assistant/tool/
    conversation, host-defaulted per pass, preserved on overwrite); quota
    selection and recall tie-breaking prefer directly-asserted facts.
  - **Per-session controls.** `/mem use on|off` (injection for this session,
    persisted), `/mem learn on|off` (this session feeds auto-extraction),
    `/mem session` (status), plus global `useMemories` config gate.
  - **AGENTS.md proposals.** `proposals.md` (regenerated host-side) queues
    dream-annotated AGENTS.md contradictions and consolidated facts at
    ≥`proposalMinUses` tracked uses as promotion candidates; `/mem proposals`
    reviews it. Nothing is applied automatically.
  - **Chunked extraction windows.** Post-cursor messages are extracted in
    forward windows (cursor advances per chunk, ≤16 chunks/settle), so huge
    single runs no longer lose early messages; failures back off
    exponentially (30s→30m, disabled after 5 consecutive).
  - **Schema framework v3.** Migrations are ordered version steps
    (`storeVersion`, stamped per step): v2 materializes/queues as before,
    v3 generates digest/proposals and initializes the usage map.
  - **Store ops.** `/mem clear` (confirmed; backs up to
    `archive/<timestamp>-pre-clear/` then resets), `archiveRetentionDays`
    pruning at promotion checkpoints, `/mem audit fix` (links orphans,
    drops missing pointers, materializes journal-only entries).
  - **Model presets.** `autoExtractModel: "economy"` / `dreamModel: "quality"`
    resolve cheapest-/strongest-looking available models by id heuristic.
  - **Opt-in global tier.** `globalMemory` additionally injects a cross-project
    store (`<agentDir>/memory/` or `globalMemoryDir`) below project facts
    (read-only for extraction); `/mem global on|off|path`.
  - Tests: `test/backlog.test.ts` (13 tests: bodies/orphans, Why+origin
    quotas, digest/proposals, chunk windows, presets, prefs commands,
    global resolution, clear/prune/repair, tool + dream-bookkeeping integration).

- Lifecycle closure (journal-only hole + usage/decay + store migration):
  - **Journal-only entries materialize into fact files** at promotion
    checkpoints: non-durable `remember` notes become consolidated files,
    legacy single-shot `auto-extract` entries become provisional files queued
    under their original session/timestamp; journal lines are replaced by
    file-backed promotion lines (no duplicate views). ZCode import/promote
    bookkeeping and secret-like entries stay journal-only (audit flags the
    latter). The single-shot fallback now writes provisional fact files
    directly (existing consolidated facts keep their status via
    `preserveExistingStatus`). Opt out with `materializeJournalOnly: false`.
  - **Usage/feedback persistence + `verify`/`stale` actions.** Per-fact
    injected/recalled counts (throttled: injection once per session, recall
    once per executed query), `verifiedAt`, and stale marks live in
    `state.json`. `memory verify` stamps a fact checked (provisional facts
    promote immediately); `memory stale` excludes it from injection, demotes
    it in recall, and blocks idle promotion. Dream receives a usage summary
    and archives stale facts plus tracked-but-unused (> `maxUnusedDays`,
    default 90) unverified facts, unless they read as standing decisions.
    No usage record = unknown, never decayed (legacy-safe).
  - **Lazy store migration v1→v2** (`storeVersion` in `state.json`): runs at
    promotion checkpoints or via `/mem migrate`; materializes journal-only
    entries, queues unqueued provisional files, stamps the version last
    (interruption-safe, idempotent). Legacy fact files are **not** rewritten
    (missing `status` = consolidated, missing `updated` = `created`, no
    fabricated usage); downgrade-safe (new fields additive). See README
    "Upgrading existing stores".
  - Tests: `test/lifecycle-closure.test.ts` (6 tests).

- Two-stage fact lifecycle (Codex raw→consolidated analogue):
  - **Auto-extraction now writes `status: provisional`** facts (host-stamped
    `evidence_session`; overwriting an existing file keeps its status, legacy
    files without status count as consolidated). Explicit `memory` writes and
    dream writes are `consolidated` immediately. Provisional facts are
    labelled "unconfirmed" and ranked below consolidated ones in the injected
    `<memory>` section and `recall` (index/manifest mark them too).
  - **Idle promotion queue.** Each extraction pass records its provisional
    files per session in `state.json` (`pendingPromotions`, survives process
    exit). A host-side pass flips them to `consolidated` once the session's
    *latest* activity is older than `promotionIdleHours` (default 6, clamped
    1–48) — evaluated at `session_start` and after settled runs, since pi has
    no daemon to wake at the deadline (plus `/mem promote` to force). At most
    `promotionMaxPerStartup` (default 16) flip per pass; flips are journaled
    (`tool: "promotion"`), the index rebuilt, and dream/forget prune handled
    files from the queue. `autoPromote: false` disables the idle gate.
  - Direct-write gate no longer advances the extraction cursor when skipping
    a pass (the session's prose is re-offered to the next pass instead of
    being discarded), and `/mem promote` forces promotion on demand.
  - Tests: `test/promotion.test.ts` (8 tests).

- Integrity slice (Codex generated-field discipline, host-side):
  - **Schema validation + secret redaction on every write path.** `write_memory`
    and `memory remember` (journal-only included) reject secret-like content
    (known key/token formats, bearer/JWT/private-key blocks, secret assignments;
    placeholders and env refs excluded) and malformed fact files (missing
    name/description, invalid type) before anything reaches disk. Writes are
    normalized host-side: an existing file's `created` date is preserved,
    `updated` is stamped, missing `type`/`created`/`source` are filled.
    Fact frontmatter now carries `updated`, `source`, `status`, `supersedes`.
  - **Upsert/supersede corrections.** `remember` with `durable: true` and
    `file:` updates that fact file in place; a same-title durable write now
    upserts the existing same-name file instead of forking a `-2.md`
    duplicate (both versions previously stayed live until dream). New
    `supersedes:` parameter archives replaced fact files under
    `.pi/memory/archive/<timestamp>/`, removes them from the live store,
    drops their journal lines, and records `supersedes:` on the new file.
  - **Dream removals are archived, not deleted.** A successful dream pass
    archives the pre-pass content of every file it removes (recovery/audit
    trail) before dropping journal lines; a failed pass still rolls back.
    Explicit `forget` and transcript forget-requests remain full purges —
    forgotten content is never archived.
  - **`/mem audit`** reports schema problems, duplicate fact names,
    journal↔file orphans in both directions, and secret-like content
    (redacted) across the live store.
  - Tests: `test/memory-integrity.test.ts` (10 tests) alongside the ZCode suite.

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
