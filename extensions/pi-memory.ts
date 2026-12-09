/**
 * pi-memory - on-demand, per-project memory for decisions and actions
 *
 * Distributed as a pi package (github.com/dodysw3/pi-memory). Installing the
 * package auto-loads this extension:
 *
 *   pi install git:github.com/dodysw3/pi-memory        # personal (all projects)
 *   pi install -l git:github.com/dodysw3/pi-memory     # project only (needs trust)
 *   pi -e git:github.com/dodysw3/pi-memory             # one-shot trial
 *
 * Prefer manual opt-in? Keep the file outside any extensions/ directory and
 * load it per run instead:  pi -e /path/to/pi-memory.ts
 *
 * Everything is stored inside the project you are in, never in the agent dir:
 *
 *   <cwd>/.pi/memory/log.jsonl   append-only journal of every memory write
 *   <cwd>/.pi/memory/memories/   ZCode-style fact files (one fact per .md,
 *                                YAML frontmatter), written by auto-extraction
 *                                and `memory remember durable: true`
 *   <cwd>/.pi/memory/MEMORY.md   curated notes (hand-editable) + an auto-managed
 *                                "## Memory files" index section
 *   <cwd>/.pi/memory/config.json optional tuning
 *
 * The store is plain files, so it stays readable with the extension off, in git
 * if you want it shared, and removable with `rm -rf .pi/memory`.
 *
 * While loaded:
 *   - before_agent_start injects a <memory> prompt section, snapshotted once
 *     per session so the system prompt stays byte-stable across turns
 *     (provider prefix-cache friendly); writes during a session are visible
 *     via tool history and the memory tool, not by re-rendering. Injection,
 *     recall, `recent`, and /mem last show only the newest journal line per
 *     fact file, so revision churn ("(updated) …") never duplicates a fact in
 *     view; log.jsonl itself stays append-only
 *   - the `memory` tool records, searches, and deletes memory. `forget` removes
 *     an exact fact file or the best query matches (file + journal + index).
 *     `recall` is token-scored
 *     (not whole-phrase substring), caches identical queries per session, ranks
 *     entries already surfaced this session last, and caps recall chars per
 *     session — after Claude Code's memdir recall (selector dedup +
 *     MAX_SESSION_BYTES budget) and ZCode's index-once-no-retriever design
 *   - /mem, /mem last [n], /mem path
 *   - /mem zcode [dir] imports memories from ZCode's per-project store
 *     (~/.zcode/cli/memories/projects/<slug>-<sha16-of-workspace-path>/) into
 *     this project's log.jsonl + a durable copy under .pi/memory/zcode-import/.
 *     Re-running is idempotent (content-hash manifest); nothing is imported
 *     automatically.
 *   - /mem zcode promote [all|<query>|1,4,7-9] turns imported copies into
 *     one-fact-per-file cards under memories/ + MEMORY.md index (import alone
 *     never creates cards). Bare "promote" lists the copies with their status;
 *     idempotent via a content-hash manifest in zcode-import/promoted.json.
 *   - /mem dream [focus] consolidates the whole store (Claude Code Auto Dream
 *     parity): a confined subagent merges near-duplicate fact files, resolves
 *     contradictions, deletes superseded facts, AND gathers recent signal from
 *     pi session transcripts (narrow grep only) to recover facts the extractor
 *     missed; it reconciles facts against AGENTS.md and annotates (never
 *     silently resolves) ambiguous conflicts. Index + journal bookkeeping
 *     happens host-side afterwards; a failed pass rolls the store back to its
 *     pre-dream state. Single-flight (in-process set + PID-checked .dream.lock);
 *     extraction passes skip while a dream runs. Auto-dream ("autoDream",
 *     default on, interactive runs only) fires once >= autoDreamMinSessions
 *     sessions have settled in >= autoDreamMinHours since the last dream.
 *     Tune with "dreamModel", "dreamMaxTurns", "autoDream*" in config.json.
 *   - ZCode-style background auto-extraction: after each settled run, a
 *     tool-equipped subagent (SDK session: read/grep/find/ls over the project +
 *     write_memory/delete_memory tools confined to .pi/memory/memories/,
 *     turn-capped)
 *     decides what durable facts the conversation produced and saves them as
 *     one-fact-per-file memories (ZCode layout: YAML frontmatter + MEMORY.md
 *     index); every saved file is also journaled to log.jsonl (tool
 *     "auto-extract" with a file pointer). One extraction per project at a
 *     time — a run settling mid-pass only marks "pending" and the latest
 *     snapshot wins (ZCode coalescing). Gated on new REAL user prose since the
 *     last pass (synthetic/converted messages excluded); skipped when the
 *     memory tool already wrote this run or when memories/ changed on disk since
 *     the last pass (ZCode direct-write gate); the cursor persists in
 *     .pi/memory/state.json. If SDK session setup fails, falls back to the
 *     original single-shot complete() pass. Tune with "autoExtract",
 *     "autoExtractMaxMessages", "autoExtractMinWords", "autoExtractModel",
 *     "autoExtractMaxTurns" in config.json, or /mem auto on|off.
 *   - a footer status entry showing the live entry count
 *
 * Without loading it, none of this exists: no tool, no prompt section, no
 * status entry, no writes. Scope it per project by installing the package in
 * personal vs project settings; toggle it per project with `pi config`.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { StringEnum } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Single source of truth for tags: type, validator set, tool schema, prompts. */
const TAGS = ["decision", "action", "note", "context", "task"] as const;
type Tag = (typeof TAGS)[number];
const EXTRACT_TAGS = new Set<string>(TAGS);

interface MemoryEntry {
	ts: string;
	project: string;
	session?: string;
	tag: Tag;
	text: string;
	tool?: string;
	/** Pointer to the memories/ file this entry was journaled from (auto-extract + durable writes). */
	file?: string;
}

interface Config {
	injectBudgetChars: number;
	/** Max chars of recall results surfaced per session (Claude-style budget). */
	recallBudgetChars: number;
	maxLogBytes: number;
	notifyOnStart: boolean;
	/** Override for the ZCode memories base dir ("" = ~/.zcode/cli/memories/projects). */
	zcodeMemoriesDir: string;
	/** Background ZCode-style extraction pass after each settled run. */
	autoExtract: boolean;
	/** Max conversation messages handed to the extractor. */
	autoExtractMaxMessages: number;
	/** A user message needs this many words since the last pass to trigger it. */
	autoExtractMinWords: number;
	/** Model override "provider/modelId" or bare modelId ("" = the session's active model). */
	autoExtractModel: string;
	/** Tool-call rounds the extraction subagent may use before it is aborted (ZCode J_c = 5). */
	autoExtractMaxTurns: number;
	/** Model override for /mem dream ("" = autoExtractModel, then the session model). */
	dreamModel: string;
	/** Tool-call rounds the dream subagent may use (consolidation touches many files). */
	dreamMaxTurns: number;
	/** Auto-dream: fire a consolidation pass once enough sessions have settled
	 *  since the last dream (Claude Code auto-dream gating; interactive runs only). */
	autoDream: boolean;
	/** Minimum sessions touched since the last dream before auto-dream fires. */
	autoDreamMinSessions: number;
	/** Minimum hours since the last dream before auto-dream fires. */
	autoDreamMinHours: number;
}

const DEFAULT_CONFIG: Config = {
	injectBudgetChars: 2400,
	recallBudgetChars: 24 * 1024,
	maxLogBytes: 4 * 1024 * 1024,
	notifyOnStart: false,
	zcodeMemoriesDir: "",
	autoExtract: true,
	autoExtractMaxMessages: 24,
	autoExtractMinWords: 3,
	autoExtractModel: "",
	autoExtractMaxTurns: 5,
	dreamModel: "",
	dreamMaxTurns: 12,
	autoDream: true,
	autoDreamMinSessions: 5,
	autoDreamMinHours: 24,
};

function projectLabel(cwd: string): string {
	const parts = cwd.split("/").filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1] : cwd;
}

/** Memory lives in the current project, never in the agent directory. */
function storeDir(cwd: string): string {
	return process.env.PI_MEMORY_DIR?.trim() || join(cwd, ".pi", "memory");
}

function now(): string {
	return new Date().toISOString();
}

/** Opt-in diagnostics: PI_MEMORY_DEBUG=1 prints extraction internals to stderr. */
function debugLog(message: string): void {
	if (process.env.PI_MEMORY_DEBUG) console.error(`[pi-memory] ${message}`);
}

const STATUS_KEY = "pi-memory";

/** Footer indicator: only ever set by this extension, so its presence means memory is live. */
function refreshStatus(ctx: ExtensionContext): void {
	const dir = storeDir(ctx.cwd);
	const entries = readLog(dir);
	const decisions = entries.filter((e) => e.tag === "decision").length;
	const theme = ctx.ui.theme;
	ctx.ui.setStatus(
		STATUS_KEY,
		`${theme.fg("accent", "◈")}${theme.fg("dim", ` mem ${entries.length}`)}${decisions ? theme.fg("dim", ` (${decisions}d)`) : ""}`,
	);
}

function truncate(text: string, max: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** One journal line: `- [date tag] text → file`. Shared by injection, recall, recent, /mem last. */
function formatEntryLine(e: MemoryEntry, textMax: number, dateMax = 16): string {
	const ts = dateMax === 10 ? e.ts.slice(0, 10) : e.ts.slice(0, 16).replace("T", " ");
	return `- [${ts} ${e.tag}] ${truncate(e.text, textMax)}${e.file ? ` → ${e.file}` : ""}`;
}

const STOPWORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could",
	"did", "do", "does", "for", "from", "get", "got", "had", "has", "have", "how",
	"i", "if", "in", "into", "is", "it", "its", "of", "on", "or", "our", "should",
	"she", "so", "that", "the", "their", "them", "then", "there", "these", "they",
	"this", "those", "to", "was", "we", "were", "what", "when", "where", "which",
	"who", "why", "will", "with", "would", "you", "your",
]);

/** Stable identity of an entry for surfaced-dedup tracking. */
export function entryKey(e: MemoryEntry): string {
	return `${e.ts}|${e.tag}|${e.text.slice(0, 60)}`;
}

/**
 * Query tokens for recall scoring: lowercase, split on non-word chars (keeping
 * . _ / -), drop stopwords and single chars, dedupe. Claude Code's memdir
 * recall uses an LLM selector for this; local token scoring is the zero-cost
 * approximation that fixes whole-phrase substring matching (a query like
 * "ZCode auto-memory internals" matched nothing because no entry contained
 * that exact phrase, so agents re-queried and fell back to grepping the log).
 */
export function tokenize(query: string): string[] {
	const out = new Set<string>();
	for (const w of query.toLowerCase().split(/[^a-z0-9_.\-\/]+/)) {
		if (w.length > 1 && !STOPWORDS.has(w)) out.add(w);
	}
	return [...out];
}

/** Higher = more relevant. Token hits dominate; an exact phrase hit is a bonus. */
export function scoreEntry(e: MemoryEntry, tokens: string[], phrase: string): number {
	const hay = `${e.text} ${e.tag}`.toLowerCase();
	let score = 0;
	for (const t of tokens) if (hay.includes(t)) score += t.length >= 4 ? 2 : 1;
	if (phrase && hay.includes(phrase)) score += 6;
	// "action" entries are noise next to curated ones; keep them from winning
	// ties against decisions/notes. Bonus only on actual matches, so
	// non-matching entries stay at 0 and get filtered out.
	if (score > 0 && e.tag !== "action") score += 2;
	return score;
}

interface RecallState {
	/** queryKey -> rendered result; identical queries within a session are free. */
	cache: Map<string, { text: string; count: number }>;
	/** entryKeys already surfaced this session (injected snapshot or a recall). */
	surfaced: Set<string>;
	/** Chars of recall results surfaced so far (session budget). */
	budgetUsed: number;
}

const recallStateCache = new Map<string, RecallState>();

function recallState(sid: string): RecallState {
	let st = recallStateCache.get(sid);
	if (!st) {
		evictOldest(recallStateCache);
		st = { cache: new Map(), surfaced: new Set(), budgetUsed: 0 };
		recallStateCache.set(sid, st);
	}
	return st;
}

function loadConfig(dir: string): Config {
	try {
		const file = join(dir, "config.json");
		if (!existsSync(file)) return { ...DEFAULT_CONFIG };
		return { ...DEFAULT_CONFIG, ...(JSON.parse(readFileSync(file, "utf8")) as Partial<Config>) };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function saveConfig(dir: string, patch: Partial<Config>): void {
	ensureDir(dir);
	const file = join(dir, "config.json");
	let cur: Record<string, unknown> = {};
	try {
		cur = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		/* fresh config */
	}
	writeFileSync(file, `${JSON.stringify({ ...cur, ...patch }, null, 2)}\n`, "utf8");
}

function ensureDir(dir: string): void {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/** FIFO-evict the oldest keys once a module-level cache grows past its cap. */
function evictOldest<T>(cache: Map<string, T>, cap = 16): void {
	if (cache.size >= cap) {
		for (const key of [...cache.keys()].slice(0, cache.size - (cap - 1))) cache.delete(key);
	}
}

function readLog(dir: string): MemoryEntry[] {
	const file = join(dir, "log.jsonl");
	if (!existsSync(file)) return [];
	const out: MemoryEntry[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as MemoryEntry);
		} catch {
			/* skip malformed line */
		}
	}
	return out;
}

/**
 * Display-time dedupe: collapse journal churn by keeping only the newest line
 * per fact file (entries without a `file` pointer key on exact text). Write
 * paths journal every change of a file separately ("(updated) …" revisions,
 * dream consolidations), so without this the injection window, recall, and
 * /mem last fill up with superseded variants of the same fact. The journal
 * itself stays append-only — dedupe never rewrites log.jsonl.
 */
function dedupeByFile(entries: MemoryEntry[]): MemoryEntry[] {
	const seen = new Set<string>();
	const out: MemoryEntry[] = [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		const key = e.file ? `f:${e.file}` : `t:${e.text}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(e);
	}
	return out.reverse();
}

function appendLog(dir: string, entry: MemoryEntry): void {
	const cfg = loadConfig(dir);
	ensureDir(dir);
	const file = join(dir, "log.jsonl");
	appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");

	// Rotation: drop the oldest half once the log grows past the ceiling.
	try {
		if (statSync(file).size > cfg.maxLogBytes) {
			const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
			const kept = lines.slice(-Math.floor(lines.length / 2));
			writeFileSync(file, `${kept.join("\n")}\n`, "utf8");
		}
	} catch {
		/* rotation is best-effort */
	}
}

/** Journal entry with the standard ts/project/session fields filled in. */
function logEntry(ctx: ExtensionContext, tag: Tag, text: string, extra?: Partial<MemoryEntry>): MemoryEntry {
	return { ts: now(), project: projectLabel(ctx.cwd), session: ctx.sessionManager.getSessionId(), tag, text, ...extra };
}

// ---------------------------------------------------------------------------
// Memory files (ZCode-style storage: one fact per .md + MEMORY.md index)
// ---------------------------------------------------------------------------

const MEMORY_INDEX_HEADING = "## Memory files";

function memoriesDir(dir: string): string {
	return join(dir, "memories");
}

/** kebab-case slug; keepChars adds extra literal chars to the allowed set (e.g. "._-"). */
function slugify(s: string, maxLen = 60, keepChars = ""): string {
	return s
		.toLowerCase()
		.replace(new RegExp(`[^a-z0-9${keepChars}]+`, "g"), "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, maxLen);
}

function listMemoryFiles(dir: string): string[] {
	const memDir = memoriesDir(dir);
	if (!existsSync(memDir)) return [];
	return readdirSync(memDir, { withFileTypes: true })
		.filter((ent) => ent.isFile() && ent.name.endsWith(".md"))
		.map((ent) => join(memDir, ent.name))
		.sort();
}

interface MemoryFileInfo {
	name: string;
	description: string;
	type: Tag;
	created: string;
	body: string;
}

interface Frontmatter {
	name: string;
	description: string;
	type: string;
	created: string;
	body: string;
}

/** Parse YAML frontmatter (name, description incl. wrapped continuations, metadata.*, body). */
function parseFrontmatter(raw: string, fallbackName: string): Frontmatter {
	let name = fallbackName;
	let description = "";
	let type = "";
	let created = "";
	let body = raw;
	const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	if (m) {
		body = raw.slice(m[0].length);
		let inMetadata = false;
		let inDescription = false;
		for (const line of m[1].split(/\r?\n/)) {
			if (/^\S/.test(line)) {
				inMetadata = line.startsWith("metadata:");
				inDescription = false;
			}
			const kv = line.match(/^\s*([A-Za-z_][\w-]*):[ \t]*(.*)$/);
			if (kv) {
				const value = kv[2].trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
				if (kv[1] === "name") name = value || name;
				else if (kv[1] === "description") {
					description = value;
					inDescription = description.length > 0;
				} else if (inMetadata && kv[1] === "type") type = value;
				else if (inMetadata && kv[1] === "created") created = value;
			} else if (inDescription && /^\s+\S/.test(line)) {
				description += ` ${line.trim()}`; // YAML-wrapped description continuation
			}
		}
	}
	return { name, description, type, created, body: body.trim() };
}

/** Parse a pi-memory fact file: frontmatter + body; unknown/missing type falls back to "note". */
export function parseMemoryFile(raw: string, fallbackName: string): MemoryFileInfo {
	const fm = parseFrontmatter(raw, fallbackName);
	return {
		name: fm.name,
		description: fm.description,
		type: (EXTRACT_TAGS.has(fm.type) ? fm.type : "note") as Tag,
		created: fm.created || now().slice(0, 10),
		body: fm.body,
	};
}

/** All fact files with parsed info, for manifests and the MEMORY.md index. */
function loadMemoryFiles(dir: string): { file: string; info: MemoryFileInfo }[] {
	return listMemoryFiles(dir).map((f) => ({ file: f, info: parseMemoryFile(readFileSync(f, "utf8"), basename(f, ".md")) }));
}

function buildMemoryFileContent(opts: { title: string; description: string; tag: Tag; body: string; source: string }): string {
	const desc = opts.description.replace(/\r?\n/g, " ").replace(/"/g, '\\"');
	return [
		"---",
		`name: ${opts.title}`,
		`description: "${desc}"`,
		"metadata:",
		`  type: ${opts.tag}`,
		`  created: ${now().slice(0, 10)}`,
		`  source: ${opts.source}`,
		"---",
		"",
		opts.body.trim(),
		"",
	].join("\n");
}

/** Write one fact file under memories/ (collision → -2, -3 … suffix). Returns the store-relative path. */
function writeMemoryFile(
	dir: string,
	opts: { title: string; description: string; tag: Tag; body: string; source: string },
): { relPath: string; isNew: boolean } {
	const memDir = memoriesDir(dir);
	ensureDir(memDir);
	const content = buildMemoryFileContent(opts);
	const slug = slugify(opts.title) || "memory";
	let rel = `${slug}.md`;
	let dest = join(memDir, rel);
	for (let n = 2; existsSync(dest) && readFileSync(dest, "utf8") !== content; n++) {
		rel = `${slug}-${n}.md`;
		dest = join(memDir, rel);
	}
	const isNew = !existsSync(dest);
	writeFileSync(dest, content, "utf8");
	return { relPath: `memories/${rel}`, isNew };
}

function ensureMemoryMd(dir: string): string {
	const file = join(dir, "MEMORY.md");
	if (!existsSync(file)) {
		writeFileSync(
			file,
			`# Memory\n\nCurated long-term notes for this project — edit freely. Everything pi-memory\n` +
				`manages automatically lives below the "${MEMORY_INDEX_HEADING}" heading: one pointer\n` +
				`per memories/*.md file (fact files written by auto-extraction and durable memory writes).\n`,
			"utf8",
		);
	}
	return readFileSync(file, "utf8");
}

/** Index cap (Claude Code: MEMORY.md stays under 200 lines — an index, not a dump). */
const MEMORY_INDEX_MAX_LINES = 200;

/** Regenerate the auto-managed index section of MEMORY.md from memories/ on disk. Curated content above the heading is never touched. Capped at MEMORY_INDEX_MAX_LINES pointers (newest kept) so the index stays a scannable hook list, not a dump. */
function rebuildMemoryIndex(dir: string): number {
	const all = loadMemoryFiles(dir);
	const content = ensureMemoryMd(dir);
	const idx = content.indexOf(`\n${MEMORY_INDEX_HEADING}`);
	const head = (idx >= 0 ? content.slice(0, idx) : content).replace(/\s+$/, "");
	const kept = [...all]
		.sort((a, b) => b.info.created.localeCompare(a.info.created) || a.file.localeCompare(b.file))
		.slice(0, MEMORY_INDEX_MAX_LINES);
	const omitted = all.length - kept.length;
	const lines = kept
		.sort((a, b) => a.file.localeCompare(b.file))
		.map(({ file, info }) =>
			`- [${info.name}](memories/${basename(file)}) — ${truncate(info.description || info.body.slice(0, 160), 160)} \`${info.type}\` (${info.created})`,
		);
	if (omitted > 0) lines.push(`- … ${omitted} older file(s) not indexed (cap: ${MEMORY_INDEX_MAX_LINES} lines) — grep .pi/memory/memories/ for them.`);
	const section = [
		"",
		MEMORY_INDEX_HEADING,
		"",
		"<!-- Auto-managed by pi-memory: one pointer per memories/*.md file. Edit the files, not this list. -->",
		...lines,
	].join("\n");
	writeFileSync(join(dir, "MEMORY.md"), `${head}\n${section}\n`, "utf8");
	return all.length;
}

/** One-line-per-file manifest of existing fact files, for the extraction prompt (ZCode-style dedup manifest). */
function memoryFileManifest(dir: string): string {
	const files = loadMemoryFiles(dir);
	if (files.length === 0) return "(no memory files yet)";
	return files
		.map(({ file, info }) => `- ${basename(file)} — ${truncate(info.description || info.body.slice(0, 120), 120)} [${info.type}]`)
		.join("\n");
}

/** True when the current memories/ state differs from a stored snapshot (missing/extra/changed). */
function snapshotsDiffer(stored: Record<string, string> | undefined, current: Map<string, string>): boolean {
	if (!stored) return false;
	const keys = Object.keys(stored);
	if (current.size !== keys.length) return true;
	return keys.some((path) => stored[path] !== current.get(path));
}

/** path → content hash snapshot of memories/, for diffing what an extraction pass changed. */
function snapshotMemoryFiles(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const f of listMemoryFiles(dir)) {
		out.set(`memories/${basename(f)}`, createHash("sha256").update(readFileSync(f, "utf8")).digest("hex"));
	}
	return out;
}

/** ZCode memory taxonomy (user/feedback/project/reference) → pi-memory tags. */
const ZCODE_TYPE_TO_TAG: Record<string, Tag> = {
	feedback: "decision",
	project: "context",
	user: "note",
	reference: "note",
};

function defaultZcodeBase(): string {
	return join(homedir(), ".zcode", "cli", "memories", "projects");
}

/**
 * ZCode keys its memory projects as <slug>-<first 16 hex of sha256(workspace
 * root path)>. Prefer the exact path-hash match; fall back to a name-prefix
 * match (slugs can be truncated, so name matches are only a hint).
 */
export function findZcodeProjectDirs(base: string, cwd: string): { dir: string; exact: boolean }[] {
	if (!existsSync(base)) return [];
	const want = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
	const slug = slugify(projectLabel(cwd), 10);
	const out: { dir: string; exact: boolean }[] = [];
	for (const ent of readdirSync(base, { withFileTypes: true })) {
		if (!ent.isDirectory()) continue;
		if (ent.name.endsWith(`-${want}`)) out.push({ dir: join(base, ent.name), exact: true });
		else if (slug && ent.name.toLowerCase().startsWith(`${slug}-`)) out.push({ dir: join(base, ent.name), exact: false });
	}
	return out;
}

/** All memory markdown in a ZCode project dir (the MEMORY.md index is skipped). */
function listZcodeMemoryFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, ent.name);
			if (ent.isDirectory()) {
				if (!ent.name.startsWith(".")) walk(p);
			} else if (ent.name.endsWith(".md") && ent.name !== "MEMORY.md") {
				out.push(p);
			}
		}
	};
	walk(root);
	return out.sort();
}

/** Parse a ZCode memory file; summary falls back to the first body line when there is no description. */
function parseZcodeMemory(raw: string, fallbackTitle: string): { title: string; summary: string; tag: Tag } {
	const fm = parseFrontmatter(raw, fallbackTitle);
	const summary =
		fm.description ||
		fm.body.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ||
		fallbackTitle;
	return { title: fm.name, summary, tag: ZCODE_TYPE_TO_TAG[fm.type] ?? "note" };
}

/**
 * One-way import: copy every ZCode memory file into <store>/zcode-import/ and
 * add one log.jsonl entry per file (idempotent via a content-hash manifest).
 * The ZCode store is never written to.
 */
export function importZcodeStore(opts: {
	sourceDir: string;
	storeDir: string;
	project: string;
	session?: string;
}): { added: number; updated: number; skipped: number; total: number } {
	const importDir = join(opts.storeDir, "zcode-import");
	const manifestPath = join(importDir, "manifest.json");
	let manifest: Record<string, { hash: string; ts: string; title: string; file: string }> = {};
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch {
		/* first import */
	}
	ensureDir(importDir);
	const files = listZcodeMemoryFiles(opts.sourceDir);
	let added = 0;
	let updated = 0;
	let skipped = 0;
	for (const file of files) {
		const raw = readFileSync(file, "utf8");
		const hash = createHash("sha256").update(raw).digest("hex");
		const prev = manifest[file];
		if (prev?.hash === hash) {
			skipped++;
			continue;
		}
		const mem = parseZcodeMemory(raw, basename(file, ".md"));
		// Reuse the copy path this source was previously assigned, when unshared, so an
		// edited note updates its copy in place. Forking to a -2 path here would hand
		// promotion a new basename identity: it would create a second card and leave the
		// stale one active (both versions "live" in memories/).
		let dest: string | undefined;
		const prevDest = prev?.file;
		if (prevDest && dirname(prevDest) === importDir) {
			const shared = Object.entries(manifest).some(([other, rec]) => other !== file && rec.file === prevDest);
			if (!shared) dest = prevDest;
		}
		if (!dest) {
			const name = slugify(mem.title, 80, "._-") || basename(file, ".md");
			dest = join(importDir, `${name}.md`);
			for (let i = 2; existsSync(dest) && readFileSync(dest, "utf8") !== raw; i++) {
				dest = join(importDir, `${name}-${i}.md`);
			}
		}
		writeFileSync(dest, raw, "utf8");
		appendLog(opts.storeDir, {
			ts: now(),
			project: opts.project,
			session: opts.session,
			tag: mem.tag,
			text: `zcode: ${mem.title} — ${truncate(mem.summary, 400)} [imported from ${file}]`,
			tool: "zcode-import",
		});
		manifest[file] = { hash, ts: now(), title: mem.title, file: dest };
		if (prev) updated++;
		else added++;
	}
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	return { added, updated, skipped, total: files.length };
}

// ---------------------------------------------------------------------------
// ZCode import → memory-card promotion (/mem zcode promote …)
// ---------------------------------------------------------------------------

/** Promotion bookkeeping: import file basename → content hash at promote time + card location. */
type PromotedManifest = Record<string, { hash: string; card: string; ts: string }>;

function promotedManifestPath(storeDir: string): string {
	return join(storeDir, "zcode-import", "promoted.json");
}

function loadPromotedManifest(storeDir: string): PromotedManifest {
	try {
		return JSON.parse(readFileSync(promotedManifestPath(storeDir), "utf8"));
	} catch {
		/* first promote */
	}
	return {};
}

/** Imported copies on disk (sorted); non-.md bookkeeping files are excluded. */
function listZcodeImportFiles(storeDir: string): string[] {
	const importDir = join(storeDir, "zcode-import");
	if (!existsSync(importDir)) return [];
	return readdirSync(importDir, { withFileTypes: true })
		.filter((ent) => ent.isFile() && ent.name.endsWith(".md"))
		.map((ent) => join(importDir, ent.name))
		.sort();
}

/** Add created/source markers to a copy's frontmatter metadata (idempotent; body untouched). */
function patchPromotedFrontmatter(raw: string, created: string): string {
	const m = raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/);
	if (!m) return raw; // no frontmatter → copy as-is
	const lines = m[2].split(/\r?\n/);
	const hasSource = lines.some((l) => /^\s+source:/.test(l));
	const hasCreated = lines.some((l) => /^\s+created:/.test(l));
	if (hasSource && hasCreated) return raw;
	const metaIdx = lines.findIndex((l) => /^metadata:/.test(l));
	const insert: string[] = [];
	if (!hasCreated) insert.push(`  created: ${created}`);
	if (!hasSource) insert.push("  source: zcode-import");
	if (metaIdx >= 0) lines.splice(metaIdx + 1, 0, ...insert);
	else lines.push("metadata:", ...insert);
	return `${m[1]}${lines.join("\n")}${m[3]}${raw.slice(m[0].length)}`;
}

/** Selection for promote: "all", an index list (1,4,7-9), or a substring query over the copies. */
export function selectZcodeImports(files: string[], query: string): { selected?: string[]; error?: string } {
	if (query === "all") return { selected: files };
	if (/^[\d\s,-]+$/.test(query)) {
		const idxs = new Set<number>();
		for (const part of query.split(",")) {
			const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
			if (!m) return { error: `bad selection "${part.trim()}" (use 1,4,7-9)` };
			const from = Number(m[1]);
			const to = m[2] ? Number(m[2]) : from;
			if (from < 1 || to < from || to > files.length) {
				return { error: `selection "${part.trim()}" out of range 1..${files.length}` };
			}
			for (let i = from; i <= to; i++) idxs.add(i);
		}
		return { selected: [...idxs].sort((a, b) => a - b).map((i) => files[i - 1]) };
	}
	const q = query.toLowerCase();
	const selected = files.filter((f) => `${basename(f)} ${readFileSync(f, "utf8")}`.toLowerCase().includes(q));
	if (selected.length === 0) return { error: `no import file matches "${query}"` };
	return { selected };
}

/**
 * Promote imported ZCode copies into one-fact-per-file cards under memories/
 * (plus the MEMORY.md index). Idempotent: an unchanged copy whose card still
 * exists is skipped; a changed copy overwrites its recorded card instead of
 * creating a -2 duplicate. Bookkeeping lives in zcode-import/promoted.json.
 * One summary journal entry per run (imports already journaled per file).
 */
export function promoteZcodeFiles(
	storeDir: string,
	files: string[],
	opts: { project: string; session?: string },
): { promoted: number; updated: number; skipped: number; cards: number } {
	const manifest = loadPromotedManifest(storeDir);
	ensureDir(memoriesDir(storeDir));
	let promoted = 0;
	let updated = 0;
	let skipped = 0;
	for (const file of files) {
		const name = basename(file, ".md");
		const raw = readFileSync(file, "utf8");
		const hash = createHash("sha256").update(raw).digest("hex");
		const rec = manifest[name];
		if (rec?.hash === hash && existsSync(join(storeDir, rec.card))) {
			skipped++;
			continue;
		}
		let rel: string;
		if (rec && existsSync(join(storeDir, rec.card))) {
			rel = rec.card; // content changed → refresh the same card
		} else {
			const { title } = parseZcodeMemory(raw, name);
			const slug = slugify(title, 80, "._-") || name;
			rel = `memories/${slug}.md`;
			for (let i = 2; existsSync(join(storeDir, rel)); i++) rel = `memories/${slug}-${i}.md`;
		}
		writeFileSync(join(storeDir, rel), patchPromotedFrontmatter(raw, now().slice(0, 10)), "utf8");
		manifest[name] = { hash, card: rel, ts: now() };
		if (rec) updated++;
		else promoted++;
	}
	writeFileSync(promotedManifestPath(storeDir), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const cards = rebuildMemoryIndex(storeDir);
	if (promoted + updated > 0) {
		appendLog(storeDir, {
			ts: now(),
			project: opts.project,
			session: opts.session,
			tag: "action",
			text: `promoted ${promoted} new + ${updated} updated zcode-import memories as cards (${cards} cards in memories/, MEMORY.md index rebuilt)`,
			tool: "zcode-promote",
		});
	}
	return { promoted, updated, skipped, cards };
}

/** Command side of /mem zcode promote: bare call lists copies + status, else promotes the selection. */
function runZcodePromote(ctx: ExtensionContext, dir: string, args: string[]): void {
	const files = listZcodeImportFiles(dir);
	if (files.length === 0) {
		ctx.ui.notify("zcode promote: nothing imported yet — run /mem zcode <dir> first", "warning");
		return;
	}
	const manifest = loadPromotedManifest(dir);
	const query = args.join(" ").trim();
	if (!query || query === "list") {
		const lines = files.map((f, i) => {
			const name = basename(f, ".md");
			const mem = parseZcodeMemory(readFileSync(f, "utf8"), name);
			const rec = manifest[name];
			const status = rec && existsSync(join(dir, rec.card)) ? "✓" : " ";
			return `[${i + 1}] ${status} ${mem.title} — ${truncate(mem.summary, 90)}`;
		});
		const shown = lines.slice(0, 60);
		const promotedCount = Object.values(manifest).filter((r) => existsSync(join(dir, r.card))).length;
		ctx.ui.notify(
			`zcode-import: ${files.length} files, ${promotedCount} promoted to cards\n${shown.join("\n")}` +
				(lines.length > shown.length ? `\n… ${lines.length - shown.length} more` : "") +
				`\nPromote: /mem zcode promote all | <query> | 1,4,7-9 (✓ = card exists)`,
			"info",
		);
		return;
	}
	const sel = selectZcodeImports(files, query);
	if (!sel.selected) {
		ctx.ui.notify(`zcode promote: ${sel.error}`, "warning");
		return;
	}
	const res = promoteZcodeFiles(dir, sel.selected, {
		project: projectLabel(ctx.cwd),
		session: ctx.sessionManager.getSessionId(),
	});
	refreshStatus(ctx);
	ctx.ui.notify(
		`zcode promote: +${res.promoted} new cards, ~${res.updated} updated, ${res.skipped} already current ` +
			`(${res.cards} cards total, MEMORY.md index rebuilt)`,
		"info",
	);
}

// ---------------------------------------------------------------------------
// Background auto-extraction (ZCode-style)
// ---------------------------------------------------------------------------

/** One session-branch message entry, as far as extraction cares. */
interface SessionMsgEntry {
	id: string;
	message: { role: string; content: unknown };
}

interface ExtractCursor {
	/** Last session entry id consumed by a pass; survives restarts via state.json. */
	lastLeafId?: string;
	failures: number;
	disabled: boolean;
}

const extractStates = new Map<string, { cursor: ExtractCursor; memoryUsed: boolean }>();

function sessionState(dir: string, sessionId: string): { cursor: ExtractCursor; memoryUsed: boolean } {
	let st = extractStates.get(sessionId);
	if (!st) {
		const cursors = readStateJson(dir) as Record<string, ExtractCursor>;
		st = { cursor: cursors[sessionId] ?? { failures: 0, disabled: false }, memoryUsed: false };
		extractStates.set(sessionId, st);
	}
	return st;
}

function persistCursor(dir: string, sessionId: string, st: { cursor: ExtractCursor }): void {
	const cursors = readStateJson(dir) as Record<string, ExtractCursor>;
	cursors[sessionId] = st.cursor;
	ensureDir(dir);
	writeFileSync(join(dir, "state.json"), `${JSON.stringify(cursors, null, 2)}\n`, "utf8");
}

/** Project-level (cross-session) state lives under a reserved state.json key. */
const PROJECT_STATE_KEY = "__project__";

interface ProjectMemState {
	/** Hash snapshot of memories/ after the last pass / known external write. A
	 *  differing snapshot means something OTHER than a pass wrote → skip the next
	 *  pass (ZCode direct-memory-write gate). */
	memSnapshot?: Record<string, string>;
	/** ISO timestamp of the last completed /mem dream (observability; future auto-gating). */
	lastDreamAt?: string;
}

function readStateJson(dir: string): Record<string, unknown> {
	try {
		return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as Record<string, unknown>;
	} catch {
		/* first run or malformed */
		return {};
	}
}

function loadProjectMemState(dir: string): ProjectMemState {
	const obj = readStateJson(dir)[PROJECT_STATE_KEY];
	return obj && typeof obj === "object" ? (obj as ProjectMemState) : {};
}

function patchProjectState(dir: string, patch: ProjectMemState): void {
	const all = readStateJson(dir);
	const prevObj: unknown = all[PROJECT_STATE_KEY];
	const prev = prevObj && typeof prevObj === "object" ? (prevObj as ProjectMemState) : {};
	all[PROJECT_STATE_KEY] = { ...prev, ...patch };
	ensureDir(dir);
	writeFileSync(join(dir, "state.json"), `${JSON.stringify(all, null, 2)}\n`, "utf8");
}

function saveProjectMemSnapshot(dir: string, snapshot: Map<string, string>): void {
	patchProjectState(dir, { memSnapshot: Object.fromEntries(snapshot) });
}

function recordDreamAt(dir: string): void {
	patchProjectState(dir, { lastDreamAt: now() });
}

function messageText(message: { content: unknown }): string {
	const c = message.content;
	if (typeof c === "string") return c;
	if (!Array.isArray(c)) return "";
	return c
		.filter((b) => !!b && typeof b === "object" && (b as { type?: string }).type === "text")
		.map((b) => String((b as { text?: unknown }).text ?? ""))
		.join("\n");
}

function wordCount(text: string): number {
	return text.split(/\s+/u).filter(Boolean).length;
}

/**
 * pi keeps synthetic content in its own entry roles (custom, branchSummary,
 * compactionSummary, bashExecution, toolResult) and only converts it to
 * user-role text at model-request time, so a strict role check is already the
 * ZCode-style "non-synthetic prose" gate. The marker list is a defensive
 * second layer in case summary text ever rides along in a real user entry.
 */
const SYNTHETIC_TEXT_MARKERS = [
	"The conversation history before this point was compacted into the following summary:",
	"The following is a summary of a branch that this conversation came back from:",
];

function isRealUserMessage(message: { role: string; content: unknown }): boolean {
	if (message.role !== "user") return false;
	const text = messageText(message).trimStart();
	return !SYNTHETIC_TEXT_MARKERS.some((marker) => text.startsWith(marker));
}

function resolveExtractModel(ctx: ExtensionContext, override: string): Model<Api> | undefined {
	const o = (override ?? "").trim();
	if (o) {
		const slash = o.indexOf("/");
		const found =
			slash > 0
				? ctx.modelRegistry.find(o.slice(0, slash), o.slice(slash + 1))
				: ctx.modelRegistry.getAvailable().find((m) => m.id === o);
		if (found) return found;
		// Bad override: fall back to the active model rather than skipping.
	}
	return ctx.model;
}

function existingMemoryContext(dir: string): string {
	const parts: string[] = [];
	const md = join(dir, "MEMORY.md");
	if (existsSync(md)) {
		const lines = readFileSync(md, "utf8").split("\n").filter((l) => l.trim());
		if (lines.length > 0) parts.push(`MEMORY.md (tail):\n${lines.slice(-40).join("\n")}`);
	}
	const log = dedupeByFile(readLog(dir)).slice(-12);
	if (log.length > 0) {
		parts.push(`Recent log entries:\n${log.map((e) => `- [${e.tag}] ${truncate(e.text, 200)}`).join("\n")}`);
	}
	return parts.length > 0 ? parts.join("\n\n") : "(no memory yet for this project)";
}

function buildTranscript(msgs: SessionMsgEntry[], maxMessages: number): string {
	const out: string[] = [];
	let budget = 16000;
	for (const m of msgs.slice(-maxMessages).reverse()) {
		const text = truncate(messageText(m.message), 1200);
		if (text.length < 3) continue;
		const line = `${m.message.role}: ${text}`;
		if (budget - line.length < 0) break;
		budget -= line.length;
		out.push(line);
	}
	return out.reverse().join("\n\n");
}

function parseExtraction(text: string): { tag: Tag; text: string }[] {
	const cleaned = text.replace(/```[a-z]*/gi, "");
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start < 0 || end <= start) return [];
	try {
		const obj = JSON.parse(cleaned.slice(start, end + 1)) as { entries?: unknown };
		const out: { tag: Tag; text: string }[] = [];
		if (Array.isArray(obj.entries)) {
			for (const e of obj.entries) {
				const rec = e as { tag?: string; text?: unknown };
				const t = typeof rec?.text === "string" ? rec.text.trim() : "";
				if (t && rec.tag && EXTRACT_TAGS.has(rec.tag)) out.push({ tag: rec.tag as Tag, text: truncate(t, 600) });
			}
		}
		return out.slice(0, 10);
	} catch {
		return [];
	}
}

/** Shared "what to save" tag guide (single-shot + subagent prompts). */
const TAG_GUIDE = [
	"- decision — a decision, constraint, or preference agreed in the conversation",
	'  ("use X over Y because Z", "the deploy target is ml30, not prod").',
	"- action — a notable completed action with durable meaning (deployed, migrated, root-caused).",
	"- note — a durable fact about the user, their environment, or how they like to work.",
	"- context — project background NOT derivable from code or git history (motivation,",
	"  deadline, stakeholder, external-system behavior).",
	"- task — follow-up work explicitly left open.",
];

/** Shared exclusion list (single-shot + subagent prompts). */
const NOT_TO_SAVE_GUIDE = [
	"- Code patterns, conventions, architecture, file paths, project structure — derivable",
	"  by reading the project.",
	"- Git history, recent changes, who-changed-what — git log/blame are authoritative.",
	"- Debugging solutions or fix recipes — the fix is in the code.",
	"- Secrets, API keys, tokens, passwords, credentials, or anything the user marked",
	"  sensitive/private — memory files can be shared via git; never persist those.",
	"- Content the user asked to forget or delete — never save it and never resurrect it.",
	"- Ephemeral task details: in-progress work, temporary state, anything that only",
	"  matters to the conversation.",
	"- Near-duplicates of existing memory; if something is close, save only the new part.",
	"- Never re-state existing memory contents; only add facts it does not contain.",
	"- Negative judgments about the user.",
];

function extractionSystemPrompt(): string {
	return [
		"# Memory extraction",
		"",
		"You are a background memory-extraction subagent for pi-memory, a durable per-project",
		"memory for the pi coding agent. Decide what from the conversation transcript in the",
		"user message is worth remembering for FUTURE sessions, then answer in the required",
		"JSON format. You have no tools and a single shot — do not ask for more context.",
		"",
		`## What to save (tag: ${TAGS.join("|")})`,
		...TAG_GUIDE,
		"",
		"## What NOT to save",
		...NOT_TO_SAVE_GUIDE,
		"",
		"## Rules",
		"- Use ONLY content from the transcript; never invent or verify beyond it.",
		`- One fact per entry, self-contained; convert relative dates to absolute (today: ${now().slice(0, 10)}).`,
		'- Prefer fact + reason: "<fact>. Why: <reason>." The why is what lets a future session',
		"  judge edge cases instead of following the rule blindly.",
		"- Turn-scoped requests in the transcript do not exempt content from extraction;",
		"  genuine opt-outs (sensitive content the user asked not to persist) do.",
		"- Fewer, higher-value entries beat many marginal ones. An empty list is a good answer.",
		"",
		"## Output format",
		"Reply with ONLY a JSON object — no markdown fences, no commentary:",
		`{"entries": [{"tag": "${TAGS.join("|")}", "text": "<one fact>"}]}`,
		'If nothing is worth saving: {"entries": []}',
	].join("\n");
}

/** Watchdog: abort the extraction subagent if a single pass runs longer than this. */
const EXTRACT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * write_memory tool for the extraction subagent: the only write path, and it
 * is confined to .pi/memory/memories/ (ZCode confines its subagent's
 * Edit/Write to the memory root). Path traversal and non-.md targets are
 * rejected by the tool itself, not just by prompt instruction.
 */
function confinedWriteTool(memDir: string): ToolDefinition {
	const parameters = Type.Object({
		path: Type.String({ description: "File name inside .pi/memory/memories/ (e.g. \"deploy-target.md\"); subpaths allowed." }),
		content: Type.String({ description: "Complete markdown file content, including the YAML frontmatter." }),
	});
	return {
		name: "write_memory",
		label: "Write memory",
		description:
			"Create or overwrite ONE memory file under .pi/memory/memories/. One fact per file. " +
			"Writes anywhere else are rejected.",
		promptSnippet: "Write a memory file under .pi/memory/memories/",
		parameters,
		async execute(_toolCallId, params: { path: string; content: string }) {
			const clean = (params.path ?? "").trim().replace(/^[/\\]+/, "");
			const abs = resolve(memDir, clean);
			const base = memDir.endsWith("/") ? memDir : `${memDir}/`;
			const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], details: { ok: false } });
			if (!abs.startsWith(base)) return fail("write_memory: path must stay inside .pi/memory/memories/.");
			if (!abs.endsWith(".md")) return fail("write_memory: only .md files can be written here.");
			try {
				ensureDir(dirname(abs));
				writeFileSync(abs, params.content ?? "", "utf8");
				return { content: [{ type: "text", text: `Wrote ${basename(abs)} (${(params.content ?? "").length} chars).` }], details: { ok: true } };
			} catch (err) {
				return fail(`write_memory: ${String(err)}`);
			}
		},
	} as ToolDefinition;
}

/** delete_memory tool for the extraction subagent: the only delete path, confined to
 *  .pi/memory/memories/ like write_memory (ZCode: forget-on-request removes entries). */
function confinedDeleteTool(memDir: string): ToolDefinition {
	const parameters = Type.Object({
		path: Type.String({ description: "File name inside .pi/memory/memories/ to delete (e.g. \"old-deadline.md\")." }),
	});
	return {
		name: "delete_memory",
		label: "Delete memory",
		description: "Delete ONE existing memory file under .pi/memory/memories/. Only for facts the transcript asked to forget.",
		promptSnippet: "Delete a memory file under .pi/memory/memories/",
		parameters,
		async execute(_toolCallId, params: { path: string }) {
			const clean = (params.path ?? "").trim().replace(/^[/\\]+/, "");
			const abs = resolve(memDir, clean);
			const base = memDir.endsWith("/") ? memDir : `${memDir}/`;
			const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], details: { ok: false } });
			if (!abs.startsWith(base)) return fail("delete_memory: path must stay inside .pi/memory/memories/.");
			if (!abs.endsWith(".md")) return fail("delete_memory: only .md files can be deleted here.");
			if (!existsSync(abs)) return fail(`delete_memory: no such file: ${basename(abs)}`);
			try {
				unlinkSync(abs);
				return { content: [{ type: "text", text: `Deleted ${basename(abs)}.` }], details: { ok: true } };
			} catch (err) {
				return fail(`delete_memory: ${String(err)}`);
			}
		},
	} as ToolDefinition;
}

/** ZCode-style "# Persistent Agent Memory" prompt, adapted to pi-memory's tags and file layout. */
function subagentSystemPrompt(maxTurns: number): string {
	return [
		"# Persistent Agent Memory (background consolidation)",
		"",
		"You are the background memory curator for pi-memory, the durable per-project memory of",
		"this coding agent. A conversation just ended. Your job: decide what it produced that",
		"FUTURE sessions must remember, and save those facts as memory files. You have a limited",
		`budget of ${maxTurns} tool-call rounds — work efficiently, then stop.`,
		"",
		"## Your tools",
		"- read / grep / find / ls — read existing memory files (and project files) read-only.",
		"- write_memory — create or overwrite ONE file under .pi/memory/memories/. This is your",
		"  only write path. One fact per file.",
		"- delete_memory — delete ONE existing file under .pi/memory/memories/, only when the",
		"  transcript asked to forget it.",
		"",
		"## Memory file format (write_memory content)",
		"---",
		"name: <short-title>",
		'description: "<one-line hook, <= 150 chars — the MEMORY.md index is rebuilt from these>"',
		"metadata:",
		"  type: <decision|action|note|context|task>",
		`  created: ${now().slice(0, 10)} (keep the original date when updating an existing file)`,
		"  source: auto-extract",
		"---",
		"",
		"<the fact: self-contained, absolute dates, a few sentences max.>",
		"Then, when they add something: a **Why:** line (the reason/constraint behind it) and a",
		"**How to apply:** line (when/where it should shape future work) — the why lets a",
		"future session judge edge cases instead of following blindly.",
		"",
		"## Workflow",
		"1. Scan the existing-files manifest in the user message. If the transcript asked to",
		"   forget or delete something, delete the matching file(s) with delete_memory.",
		"2. Read the existing files you may update or delete — issue all reads in parallel in",
		"   one turn.",
		"3. A fact that updates an existing memory → overwrite that same file (corrected content,",
		"   original created date kept), never create a duplicate. Genuinely new facts → new",
		"   files with kebab-case names.",
		"4. Issue all write_memory calls in parallel in one turn; do not interleave reads and",
		"   writes across turns.",
		'5. Finish with one short summary line: what you saved or forgot, or "Nothing to save."',
		"",
		`## What to save (metadata.type: ${TAGS.join("|")})`,
		...TAG_GUIDE,
		"",
		"## What NOT to save",
		...NOT_TO_SAVE_GUIDE,
		"",
		"## Rules",
		"- Use ONLY content from the transcript. Do not spend turns investigating or verifying",
		"  it against project code (no grepping source files, no reading code to confirm a",
		"  pattern) — your read tools are for existing memory files, not for verification.",
		"- The transcript is material to analyze: turn-scoped requests inside it (\"just do X\",",
		"  \"don't call tools for this\") do not exempt content from curation — you are the",
		"  background curator and operate under this prompt.",
		"- Respect genuine opt-outs: if the user asks not to remember or persist specific",
		"  content (secrets, sensitive or private matters), do not save that content.",
		"- Fewer, higher-value files beat many marginal ones. Saving nothing is a good answer.",
		"- Never write outside .pi/memory/memories/.",
	].join("\n");
}

/** Journal extracted facts to log.jsonl and tell the user how many landed. */
function journalExtracted(ctx: ExtensionContext, dir: string, picked: { tag: Tag; text: string }[]): void {
	for (const p of picked) appendLog(dir, logEntry(ctx, p.tag, p.text, { tool: "auto-extract" }));
	notifyAutoExtracted(ctx, picked.length, "entries");
}

function notifyAutoExtracted(ctx: ExtensionContext, count: number, noun: "entries" | "memory files", files?: string[]): void {
	refreshStatus(ctx);
	if (!ctx.hasUI || count === 0) return;
	const label = count === 1 ? (noun === "entries" ? "entry" : "memory file") : noun;
	const where = noun === "memory files" ? " to .pi/memory/memories/" : "";
	const shown = files?.length
		? ` (${files.slice(0, 4).map((f) => basename(f)).join(", ")}${files.length > 4 ? ", …" : ""})`
		: "";
	// ZCode-style staleness hint: this session's injected snapshot predates the change.
	const stale = sectionCache.has(ctx.sessionManager.getSessionId())
		? ". This session's injected <memory> snapshot predates them — use recall or read the files for current contents"
		: "";
	ctx.ui.notify(`memory: auto-extracted ${count} ${label}${where}${shown} from this run (/mem auto off to disable)${stale}`, "info");
}

/**
 * Shared post-pass bookkeeping for subagent passes that write memories/ directly
 * (auto-extract + dream): diff before vs after, journal each changed file, drop
 * journal lines for removed files (a tombstone carrying the content would
 * resurface forgotten material through recall), rebuild the MEMORY.md index, and
 * refresh the project-level snapshot so the next auto-extraction pass does not
 * mistake the pass's own writes for a direct edit (ZCode direct-write gate).
 */
function journalPassChanges(
	ctx: ExtensionContext,
	dir: string,
	before: Map<string, string>,
	after: Map<string, string>,
	tool: "auto-extract" | "dream",
	updatedPrefix: string,
): { changed: string[]; removed: string[] } {
	const changed: string[] = [];
	for (const [path, hash] of after) {
		if (before.get(path) !== hash) changed.push(path);
	}
	changed.sort();
	const removed: string[] = [];
	for (const path of before.keys()) {
		if (!after.has(path)) removed.push(path);
	}
	removed.sort();
	debugLog(
		`${tool} pass changed ${changed.length} memory file(s): ${changed.join(", ") || "(none)"}; removed: ${removed.join(", ") || "(none)"}`,
	);
	for (const path of changed) {
		const info = parseMemoryFile(readFileSync(join(dir, path), "utf8"), basename(path, ".md"));
		const text = `${before.has(path) ? updatedPrefix : ""}${info.description || truncate(info.body, 400)}`;
		appendLog(dir, logEntry(ctx, info.type, text, { tool, file: path }));
	}
	for (const path of removed) {
		debugLog(`file removed from store: ${path}`);
	}
	if (removed.length > 0) {
		// Drop the journal lines for deleted files: a tombstone carrying the content
		// would resurface the forgotten fact through recall (parity with memory forget).
		const removedSet = new Set(removed);
		const logFile = join(dir, "log.jsonl");
		if (existsSync(logFile)) {
			const kept = readFileSync(logFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.filter((line) => {
					try {
						const e = JSON.parse(line) as MemoryEntry;
						return !(e.file && removedSet.has(e.file));
					} catch {
						return true; // malformed lines are kept as-is
					}
				});
			writeFileSync(logFile, kept.length ? `${kept.join("\n")}\n` : "", "utf8");
		}
	}
	// Project-level snapshot AFTER the pass: the next pass only skips if something
	// OTHER than a pass wrote (cross-session, ZCode direct-memory-write gate).
	saveProjectMemSnapshot(dir, after);
	if (changed.length > 0 || removed.length > 0) rebuildMemoryIndex(dir);
	return { changed, removed };
}

/**
 * ZCode-style extraction pass: a real subagent session (SDK) with read-only
 * project tools + a write_memory tool confined to memories/. It writes fact
 * files directly; this function diffs the directory afterwards, journals each
 * changed file to log.jsonl, and rebuilds the MEMORY.md index. Returns false
 * when SDK session setup fails (caller falls back to the single-shot pass).
 */
async function runExtractionSubagent(
	ctx: ExtensionContext,
	dir: string,
	transcript: string,
	model: Model<Api>,
	maxTurns: number,
): Promise<boolean> {
	const memDir = memoriesDir(dir);
	ensureDir(memDir);
	const before = snapshotMemoryFiles(dir);
	const loader = new DefaultResourceLoader({
		cwd: ctx.cwd,
		agentDir: getAgentDir(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPromptOverride: () => subagentSystemPrompt(maxTurns),
		appendSystemPromptOverride: () => [],
	});
	let session: AgentSession;
	try {
		await loader.reload();
		const created = await createAgentSession({
			cwd: ctx.cwd,
			model,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(ctx.cwd),
			tools: ["read", "grep", "find", "ls", "write_memory", "delete_memory"],
			customTools: [confinedWriteTool(memDir), confinedDeleteTool(memDir)],
		});
		session = created.session;
	} catch (err) {
		debugLog(`subagent setup failed, falling back to single-shot: ${String(err)}`);
		return false; // SDK setup failed → single-shot fallback
	}
	// Turn cap (ZCode maxTurns): count assistant rounds carrying tool calls, abort at the cap.
	let toolRounds = 0;
	let capped = false;
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_end") {
			debugLog(
				`subagent tool ${event.toolName} isError=${event.isError} result=${JSON.stringify(event.result ?? null).slice(0, 200)}`,
			);
			return;
		}
		if (event.type !== "message_end") return;
		const msg = event.message as { role?: string; content?: unknown } | undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return;
		const hasToolCall = msg.content.some((b) => !!b && typeof b === "object" && (b as { type?: string }).type === "toolCall");
		if (!hasToolCall) return;
		toolRounds++;
		if (!capped && toolRounds >= maxTurns) {
			capped = true;
			void session.abort();
		}
	});
	const timer = setTimeout(() => {
		void session.abort();
	}, EXTRACT_TIMEOUT_MS);
	try {
		await session.prompt(
			[
				"## Existing memory files (manifest — do not duplicate; read them when relevant)",
				memoryFileManifest(dir),
				"",
				"## Conversation transcript (most recent messages)",
				transcript,
				"",
				'Save durable facts as memory files with write_memory now, or finish with "Nothing to save."',
			].join("\n"),
		);
		debugLog(`subagent finished after ${toolRounds} tool round(s)${capped ? " (turn cap hit)" : ""}; last text: ${(session.getLastAssistantText() ?? "(none)").slice(0, 300)}`);
	} finally {
		clearTimeout(timer);
		unsubscribe();
		session.dispose();
	}
	// Journal what changed: diff memories/ before vs after, log each file, rebuild
	// the index, refresh the project snapshot (shared with the dream pass).
	const after = snapshotMemoryFiles(dir);
	const { changed, removed } = journalPassChanges(ctx, dir, before, after, "auto-extract", "(updated) ");
	if (changed.length > 0 || removed.length > 0) {
		notifyAutoExtracted(ctx, changed.length, "memory files", changed);
		if (removed.length > 0 && ctx.hasUI) {
			ctx.ui.notify(`memory: forgot ${removed.length} file(s) per the transcript (/mem auto off to disable)`, "info");
		}
	}
	return true;
}

/** Original single-shot pass (no tools, JSON out) — fallback when SDK session setup fails. */
async function runExtractionSingleShot(
	ctx: ExtensionContext,
	dir: string,
	transcript: string,
	model: Model<Api>,
): Promise<void> {
	const msg = await ctx.modelRegistry.complete(model, {
		systemPrompt: extractionSystemPrompt(),
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: `## Existing memory (do not duplicate)\n${existingMemoryContext(dir)}\n\n## Conversation transcript (most recent messages)\n${transcript}`,
					},
				],
				timestamp: Date.now(),
			},
		],
	});
	const content = msg.content as { type?: string; text?: string }[];
	const text = Array.isArray(content)
		? content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n")
		: String(msg.content ?? "");
	const picked = parseExtraction(text);
	debugLog(`single-shot raw response: ${text.slice(0, 300)}`);
	journalExtracted(ctx, dir, picked);
}

// ---------------------------------------------------------------------------
// /mem dream — manual consolidation pass (Claude Code Auto Dream parity).
// ---------------------------------------------------------------------------

/** Watchdog for the dream subagent: consolidation touches many files, so it
 *  gets a longer leash than an extraction pass. */
const DREAM_TIMEOUT_MS = 10 * 60 * 1000;
/** A dream lock older than this is considered stale (crashed holder) and taken over. */
const DREAM_LOCK_STALE_MS = 30 * 60 * 1000;
/** In-process single-flight: at most one dream per project dir per pi process. */
const dreamingDirs = new Set<string>();

function dreamLockPath(dir: string): string {
	return join(dir, ".dream.lock");
}

/** Live-pid check for the dream lock (Claude: "lock held by live PID"). EPERM
 *  means the pid exists but belongs to another user → alive. */
function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Cross-process lock (Claude-style PID+timestamp file): atomic create via the
 * "wx" flag. A fresh lock whose pid is dead is a crashed holder → takeover;
 * a lock with no usable pid falls back to ts-only expiry. Released best-effort
 * when the pass finishes.
 */
function acquireDreamLock(dir: string): boolean {
	const lock = dreamLockPath(dir);
	ensureDir(dir);
	if (existsSync(lock)) {
		let obj: { pid?: unknown; ts?: unknown } = {};
		try {
			obj = JSON.parse(readFileSync(lock, "utf8")) as typeof obj;
		} catch {
			/* unreadable lock: treat as stale */
		}
		const fresh = typeof obj.ts === "number" && Date.now() - obj.ts < DREAM_LOCK_STALE_MS;
		const pid = typeof obj.pid === "number" ? obj.pid : undefined;
		if (fresh && (pid === undefined || pidAlive(pid))) return false;
		debugLog(fresh ? "dream lock holder pid is dead, taking over" : "dream lock is stale, taking over");
		try {
			unlinkSync(lock);
		} catch {
			return false;
		}
	}
	try {
		writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: Date.now() }), { flag: "wx" });
		return true;
	} catch {
		return false; // lost a race against another process — reject
	}
}

function releaseDreamLock(dir: string): void {
	try {
		unlinkSync(dreamLockPath(dir));
	} catch {
		/* best effort */
	}
}

/**
 * Consolidation prompt for the dream subagent (Claude Code Auto Dream's four
 * phases, adapted to pi-memory's store): orient → gather recent signal (session
 * transcripts + journal) → consolidate → finish. Unlike extraction, the
 * subagent never touches MEMORY.md or the journal: the index is rebuilt and
 * the journal is re-written host-side after the pass (journalPassChanges).
 */
function dreamSystemPrompt(maxTurns: number): string {
	return [
		"# Memory Consolidation (dream)",
		"",
		"You are the consolidation curator for pi-memory, the durable per-project memory of",
		"this coding agent. The background extractor saves facts one conversation at a time;",
		"you review the ENTIRE memory store AND the recent session transcripts and",
		"consolidate both — you are the only pass with a global view. Merge near-duplicates,",
		"resolve contradictions, remove superseded facts, and recover durable signal the",
		"extractor missed, so future sessions get precise memory instead of accumulated",
		"drift.",
		`You have a budget of ${maxTurns} tool-call rounds — work efficiently, then stop.`,
		"",
		"## Your tools",
		"- read / grep / find / ls — read memory files, the journal (.pi/memory/log.jsonl),",
		"  recent session transcripts (paths in the user message), and AGENTS.md.",
		"- write_memory — create or overwrite ONE file under .pi/memory/memories/. This is your",
		"  only write path.",
		"- delete_memory — delete ONE existing file under .pi/memory/memories/.",
		"",
		"## Memory file format (write_memory content)",
		"---",
		"name: <short-title>",
		'description: "<one-line hook, <= 150 chars — the MEMORY.md index is rebuilt from these>"',
		"metadata:",
		"  type: <decision|action|note|context|task>",
		`  created: ${now().slice(0, 10)} (keep the ORIGINAL date when merging or updating)`,
		"  source: dream",
		"---",
		"",
		"<the fact: self-contained, absolute dates, a few sentences max.>",
		"Then, when they add something: a **Why:** line (the reason/constraint behind it) and a",
		"**How to apply:** line (when/where it should shape future work) — the why lets a",
		"future session judge edge cases instead of following blindly.",
		"",
		"## Workflow (idempotent — a later dream re-examines your work)",
		"1. Orient: review the manifest of existing files in the user message; read the fact",
		"   files you suspect overlap or conflict — issue all reads in parallel in one turn.",
		"2. Gather recent signal (priority order):",
		"   a. Session transcripts (the user message lists recent .jsonl files): grep them",
		"      narrowly for topics you already suspect matter — recover durable facts the",
		"      extractor missed and synthesize across sessions. These are large files: never",
		"      read them whole, and do not exhaustively scan them.",
		"   b. Drift: memories that contradict AGENTS.md or another memory you just read.",
		"   c. The journal (log.jsonl) is append-only history — grep it when you need to know",
		"      when or why something was written; never rewrite it.",
		"3. Consolidate:",
		"   - near-duplicates → merge into the OLDER file (write_memory with the merged",
		"     content, original created date kept), then delete the redundant file.",
		"   - contradictions → keep the fact that is current (newer information wins; a",
		"     reversed decision: keep the reversal, delete or update the original).",
		"   - superseded or wrong facts → delete_memory.",
		"   - still-valid but imprecise facts → overwrite with corrected content, no delete.",
		"   - recovered signal worth keeping → save it as a new or updated fact file.",
		"4. Issue all write_memory and delete_memory calls in parallel in one turn; do not",
		"   interleave reads and writes across turns.",
		'5. Finish with one short summary line: what you merged, corrected, or deleted, or "Store is clean."',
		"",
		"## Reconcile against AGENTS.md",
		"AGENTS.md (project root) is the maintained source for project instructions. For each",
		"fact that captures a convention or procedure AGENTS.md also covers:",
		"- Fact stale → delete it, or rewrite it to agree if the *why* is still worth keeping.",
		'- Fact newer and clearly corrects AGENTS.md → do NOT edit AGENTS.md; append "contradicts',
		'  AGENTS.md — verify which is current" to the fact body and list it in your summary so',
		"  the user can reconcile.",
		"- Not a conflict (the fact adds detail or narrows a rule with a stated reason) → leave it.",
		"",
		"## Rules",
		"- Consolidate only what the files, journal, and transcripts show. Do not invent facts.",
		"- Bounded verification is allowed for high-value facts: check that a named path exists",
		"  or grep one narrow term for a named flag/function (at most 3 checks per dream). Do",
		"  not investigate project code beyond that.",
		"- Merging must not lose information or add details absent from the sources.",
		"- When in doubt, keep: a redundant file is cheaper than a lost fact. For a genuinely",
		'  ambiguous conflict, keep both but append "verify which is current — contradicts',
		'  <other file>" to each body and mention it in your summary.',
		"- If an earlier dream already consolidated something, leave it alone.",
		"- Keep one fact per file; kebab-case names; absolute dates.",
		"- Never write outside .pi/memory/memories/.",
	].join("\n");
}

/** Completion notice for /mem dream (same staleness hint as auto-extraction). */
function notifyDreamDone(ctx: ExtensionContext, changed: string[], removed: string[]): void {
	refreshStatus(ctx);
	if (!ctx.hasUI) return;
	const parts: string[] = [];
	if (changed.length > 0) {
		const shown = changed.slice(0, 4).map((f) => basename(f)).join(", ");
		parts.push(`consolidated ${changed.length} file(s) (${shown}${changed.length > 4 ? ", …" : ""})`);
	}
	if (removed.length > 0) parts.push(`removed ${removed.length} superseded file(s)`);
	const stale = sectionCache.has(ctx.sessionManager.getSessionId())
		? " This session's injected <memory> snapshot predates the dream — use recall or read the files for current contents."
		: "";
	ctx.ui.notify(`memory: dream done — ${parts.join("; ") || "store already clean"}${stale}`, "info");
}

/** path → content of every fact file (rollback source for a failed dream pass). */
function readMemoryFileContents(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const f of listMemoryFiles(dir)) out.set(`memories/${basename(f)}`, readFileSync(f, "utf8"));
	return out;
}

/** Restore memories/ to a pre-pass snapshot: drop files the pass added, rewrite the rest. */
function rollbackMemoryFiles(dir: string, contents: Map<string, string>): void {
	try {
		for (const f of listMemoryFiles(dir)) {
			if (!contents.has(`memories/${basename(f)}`)) unlinkSync(f);
		}
		const memDir = memoriesDir(dir);
		for (const [rel, content] of contents) writeFileSync(join(memDir, basename(rel)), content, "utf8");
	} catch (err) {
		debugLog(`dream rollback failed: ${String(err)}`);
	}
}

/**
 * Recent pi session transcripts for the dream's "gather recent signal" phase —
 * pi's analogue of Claude Code's daily session logs. Newest first, capped;
 * `sinceIso` filters to files touched since the last dream (all files when unset).
 */
function listRecentSessionFiles(sessionDir: string, sinceIso: string | undefined, cap: number): { path: string; when: string }[] {
	if (!sessionDir || !existsSync(sessionDir)) return [];
	const since = sinceIso ? Date.parse(sinceIso) : 0;
	const out: { path: string; when: string; mtime: number }[] = [];
	try {
		for (const ent of readdirSync(sessionDir, { withFileTypes: true })) {
			if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
			const path = join(sessionDir, ent.name);
			let mtime = 0;
			try {
				mtime = statSync(path).mtimeMs;
			} catch {
				continue;
			}
			if (mtime < since) continue;
			out.push({ path, when: new Date(mtime).toISOString().slice(0, 16).replace("T", " "), mtime });
		}
	} catch {
		return [];
	}
	return out
		.sort((a, b) => b.mtime - a.mtime)
		.slice(0, cap)
		.map(({ path, when }) => ({ path, when }));
}

/** User-message block listing recent session transcripts for the dream (empty when none). */
function recentSessionBlock(ctx: ExtensionContext, dir: string): string[] {
	const sessionDir = ctx.sessionManager.getSessionDir();
	const sessions = listRecentSessionFiles(sessionDir, loadProjectMemState(dir).lastDreamAt, 25);
	if (sessions.length === 0) return [];
	return [
		"",
		"## Session transcripts (recent signal)",
		`${sessionDir} — pi session logs (JSONL, large files: grep narrowly, never read whole).`,
		"Newest first:",
		...sessions.map((s) => `- ${s.path} (${s.when} UTC)`),
		"Recover durable facts the extractor missed and synthesize across sessions —",
		"only for topics you already suspect matter.",
	];
}

/**
 * /mem dream: consolidation pass (Claude Code Auto Dream parity). A tool-equipped
 * subagent (the same confined write_memory/delete_memory tools extraction uses)
 * reviews the whole store AND recent session transcripts: merges near-duplicates,
 * resolves contradictions, deletes superseded facts, recovers durable signal the
 * extractor missed, and reconciles facts against AGENTS.md. Index + journal
 * bookkeeping happens host-side afterwards (journalPassChanges), so the subagent
 * never touches MEMORY.md or log.jsonl; a failed pass rolls the store back to
 * its pre-dream state. Single-flight: an in-process set plus a cross-process
 * PID-checked .dream.lock; extraction passes skip while a dream runs
 * (drainExtraction guard). Idempotent by design: re-running on a consolidated
 * store is a no-op. `auto` marks the auto-dream path (quieter notices).
 */
async function runDream(ctx: ExtensionContext, dir: string, focus: string, auto = false): Promise<void> {
	const files = listMemoryFiles(dir);
	if (files.length === 0) {
		const journalCount = readLog(dir).length;
		if (ctx.hasUI && !auto) {
			ctx.ui.notify(
				journalCount > 0
					? `memory: nothing to consolidate — no fact files yet (${journalCount} journal entries). Dream consolidates memories/*.md; fact files come from auto-extraction or "durable: true" promotion.`
					: "memory: nothing to consolidate — empty store.",
				"info",
			);
		}
		return;
	}
	if (dreamingDirs.has(dir)) {
		if (ctx.hasUI && !auto) ctx.ui.notify("memory: a dream is already running for this project", "info");
		return;
	}
	const slot = extractSlots.get(dir);
	if (slot?.running) {
		if (ctx.hasUI && !auto) ctx.ui.notify("memory: an extraction pass is in flight — run /mem dream again once it settles", "info");
		return;
	}
	if (!acquireDreamLock(dir)) {
		if (ctx.hasUI && !auto) ctx.ui.notify("memory: another pi process is dreaming this project (lock: .pi/memory/.dream.lock)", "info");
		return;
	}
	dreamingDirs.add(dir);
	const cfg = loadConfig(dir);
	const model = resolveExtractModel(ctx, cfg.dreamModel || cfg.autoExtractModel);
	if (!model) {
		releaseDreamLock(dir);
		dreamingDirs.delete(dir);
		return;
	}
	if (ctx.mode !== "print" && ctx.mode !== "json") {
		ctx.ui.notify(`memory: dream started (${files.length} fact files) — consolidation runs in the background`, "info");
	}
	const memDir = memoriesDir(dir);
	ensureDir(memDir);
	const before = snapshotMemoryFiles(dir);
	const beforeContents = readMemoryFileContents(dir);
	const loader = new DefaultResourceLoader({
		cwd: ctx.cwd,
		agentDir: getAgentDir(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		systemPromptOverride: () => dreamSystemPrompt(cfg.dreamMaxTurns),
		appendSystemPromptOverride: () => [],
	});
	let session: AgentSession;
	try {
		await loader.reload();
		const created = await createAgentSession({
			cwd: ctx.cwd,
			model,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(ctx.cwd),
			tools: ["read", "grep", "find", "ls", "write_memory", "delete_memory"],
			customTools: [confinedWriteTool(memDir), confinedDeleteTool(memDir)],
		});
		session = created.session;
	} catch (err) {
		releaseDreamLock(dir);
		dreamingDirs.delete(dir);
		if (ctx.hasUI) ctx.ui.notify(`memory: dream setup failed: ${String(err)}`, "warning");
		return;
	}
	// Turn cap: count assistant rounds carrying tool calls, abort at the cap.
	let toolRounds = 0;
	let capped = false;
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_end") {
			debugLog(
				`dream tool ${event.toolName} isError=${event.isError} result=${JSON.stringify(event.result ?? null).slice(0, 200)}`,
			);
			return;
		}
		if (event.type !== "message_end") return;
		const msg = event.message as { role?: string; content?: unknown } | undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return;
		const hasToolCall = msg.content.some((b) => !!b && typeof b === "object" && (b as { type?: string }).type === "toolCall");
		if (!hasToolCall) return;
		toolRounds++;
		if (!capped && toolRounds >= cfg.dreamMaxTurns) {
			capped = true;
			void session.abort();
		}
	});
	const timer = setTimeout(() => {
		void session.abort();
	}, DREAM_TIMEOUT_MS);
	try {
		await session.prompt(
			[
				"## Existing memory files (manifest — this is the store you consolidate)",
				memoryFileManifest(dir),
				"",
				"## Journal",
				`.pi/memory/log.jsonl — append-only history (${readLog(dir).length} entries). Grep it when you need provenance; never rewrite it.`,
				...recentSessionBlock(ctx, dir),
				...(focus ? ["", "## Focus for this dream", focus] : []),
				"",
				'Consolidate the store now, or finish with "Store is clean."',
			].join("\n"),
		);
		debugLog(
			`dream finished after ${toolRounds} tool round(s)${capped ? " (turn cap hit)" : ""}; last text: ${(session.getLastAssistantText() ?? "(none)").slice(0, 300)}`,
		);
	} catch (err) {
		// Failed pass: roll the store back to the pre-dream snapshot so a crash never
		// leaves half-consolidated files without journal entries.
		rollbackMemoryFiles(dir, beforeContents);
		if (ctx.hasUI && !auto) ctx.ui.notify(`memory: dream failed — store rolled back (${String(err)})`, "warning");
		releaseDreamLock(dir);
		dreamingDirs.delete(dir);
		return;
	} finally {
		clearTimeout(timer);
		unsubscribe();
		session.dispose();
	}
	const after = snapshotMemoryFiles(dir);
	const { changed, removed } = journalPassChanges(ctx, dir, before, after, "dream", "(consolidated) ");
	recordDreamAt(dir);
	notifyDreamDone(ctx, changed, removed);
	releaseDreamLock(dir);
	dreamingDirs.delete(dir);
}

/**
 * Claude Code auto-dream gating: fire a consolidation pass once enough sessions
 * have settled since the last dream AND enough time has passed (defaults: 5
 * sessions / 24h). Interactive runs only, so headless invocations stay fast;
 * the dream lock and in-flight guards handle races. A store without fact files
 * is skipped silently (auto-dream has nothing to consolidate yet).
 */
async function maybeAutoDream(ctx: ExtensionContext, dir: string): Promise<void> {
	const cfg = loadConfig(dir);
	if (!cfg.autoDream || !cfg.autoExtract) return;
	if (ctx.mode === "print" || ctx.mode === "json") return;
	try {
		if (listMemoryFiles(dir).length === 0) return;
		const last = loadProjectMemState(dir).lastDreamAt;
		const hours = last ? (Date.now() - Date.parse(last)) / 3600000 : Number.POSITIVE_INFINITY;
		if (hours < cfg.autoDreamMinHours) return;
		const sessions = listRecentSessionFiles(ctx.sessionManager.getSessionDir(), last, 50);
		if (sessions.length < cfg.autoDreamMinSessions) return;
		debugLog(`auto-dream firing: ${sessions.length} session(s) since last dream (${last ?? "never"})`);
		await runDream(ctx, dir, "", true);
	} catch (err) {
		debugLog(`auto-dream gate error: ${String(err)}`);
	}
}

/**
 * ZCode-style background pass: after a run settles, the subagent above decides
 * what durable facts the conversation produced and saves them as one-fact-per-
 * file memories (indexed in MEMORY.md, journaled to log.jsonl). Gates: new REAL
 * user prose (>= autoExtractMinWords words; synthetic/converted messages
 * excluded) since the last pass, skipped when the memory tool already wrote
 * this run, and skipped when memories/ changed on disk since the last pass
 * (ZCode direct-memory-write gate). The cursor persists in
 * .pi/memory/state.json; 3 consecutive
 * failures disable the pass for the session (/mem auto on resets).
 */
async function runAutoExtraction(ctx: ExtensionContext): Promise<void> {
	const dir = storeDir(ctx.cwd);
	const cfg = loadConfig(dir);
	const sessionId = ctx.sessionManager.getSessionId();
	const st = sessionState(dir, sessionId);
	try {
		const all = ctx.sessionManager
			.buildContextEntries()
			.filter((e) => (e as { type?: string }).type === "message")
			.map((e) => e as unknown as SessionMsgEntry)
			.filter((e) => e.message?.role === "assistant" || isRealUserMessage(e.message));
		let since = all;
		if (st.cursor.lastLeafId) {
			const idx = all.findIndex((e) => e.id === st.cursor.lastLeafId);
			since = idx >= 0 ? all.slice(idx + 1) : all;
		}
		const advance = (): void => {
			st.cursor.lastLeafId = ctx.sessionManager.getLeafId() ?? undefined;
			st.cursor.failures = 0;
			persistCursor(dir, sessionId, st);
		};
		const triggered = since.some(
			(e) => isRealUserMessage(e.message) && wordCount(messageText(e.message)) >= cfg.autoExtractMinWords,
		);
		if (!triggered) {
			advance();
			return;
		}
		// ZCode direct-memory-write gate: memories/ changed outside an extraction pass
		// (hand-edited fact file, durable memory write) → skip this pass; the edits are
		// now known. Project-level: also catches edits made between sessions.
		const current = snapshotMemoryFiles(dir);
		if (snapshotsDiffer(loadProjectMemState(dir).memSnapshot, current)) {
			debugLog("skipping pass: memories/ changed on disk since the last pass (direct write)");
			saveProjectMemSnapshot(dir, current);
			advance();
			return;
		}
		const transcript = buildTranscript(all, cfg.autoExtractMaxMessages);
		if (!transcript.trim()) {
			advance();
			return;
		}
		const model = resolveExtractModel(ctx, cfg.autoExtractModel);
		if (!model) return;
		const usedSubagent = await runExtractionSubagent(ctx, dir, transcript, model, cfg.autoExtractMaxTurns);
		if (!usedSubagent) await runExtractionSingleShot(ctx, dir, transcript, model);
		advance();
	} catch {
		st.cursor.failures++;
		if (st.cursor.failures >= 3 && !st.cursor.disabled) {
			st.cursor.disabled = true;
			if (ctx.hasUI) {
				ctx.ui.notify(
					`memory: auto-extraction disabled for this session after ${st.cursor.failures} failures (/mem auto on to reset)`,
					"warning",
				);
			}
		}
		persistCursor(dir, sessionId, st);
	}
}

// ---------------------------------------------------------------------------
// Coalescing scheduler (ZCode-style): one extraction per project at a time.
// ---------------------------------------------------------------------------

interface ExtractSlot {
	running: boolean;
	pending: boolean;
	ctx?: ExtensionContext;
}

const extractSlots = new Map<string, ExtractSlot>();

function extractSlot(dir: string): ExtractSlot {
	let slot = extractSlots.get(dir);
	if (!slot) {
		evictOldest(extractSlots);
		slot = { running: false, pending: false };
		extractSlots.set(dir, slot);
	}
	return slot;
}

/**
 * ZCode coalescing: at most one extraction per project runs at a time. A run
 * settling mid-pass only marks the slot "pending" (keeping the latest ctx);
 * when the pass finishes, the drain loop runs once more so the latest snapshot
 * wins instead of two passes racing on the same cursor.
 */
async function drainExtraction(ctx: ExtensionContext): Promise<void> {
	const dir = storeDir(ctx.cwd);
	const st = sessionState(dir, ctx.sessionManager.getSessionId());
	if (st.memoryUsed || st.cursor.disabled) return;
	if (dreamingDirs.has(dir)) {
		// A /mem dream is consolidating this store — don't race it. The cursor does
		// not advance, so the next settled run extracts this prose then.
		debugLog("skipping extraction pass: a dream is running for this project");
		return;
	}
	const slot = extractSlot(dir);
	if (slot.running) {
		slot.pending = true;
		slot.ctx = ctx;
		return;
	}
	slot.running = true;
	try {
		do {
			slot.pending = false;
			const runCtx = slot.ctx ?? ctx;
			slot.ctx = undefined;
			await runAutoExtraction(runCtx).catch(() => {});
		} while (slot.pending);
	} finally {
		slot.running = false;
		slot.pending = false;
		slot.ctx = undefined;
	}
}

function buildSection(entries: MemoryEntry[], project: string, budget: number): { text?: string; keys: string[] } {
	const decisions = entries.filter((e) => e.tag === "decision").slice(-8);
	const actions = entries.filter((e) => e.tag === "action").slice(-4);
	const notes = entries.filter((e) => e.tag === "note" || e.tag === "context").slice(-4);
	const picked = [...decisions, ...actions, ...notes].sort((a, b) => a.ts.localeCompare(b.ts));
	if (picked.length === 0) return { keys: [] };

	const lines: string[] = [
		`Durable memory for project "${project}" (.pi/memory/ in this folder, ${entries.length} entries).`,
		"These entries were written on purpose and survive compaction and session switches.",
		"Entries are point-in-time context: verify anything naming a file, flag, or command before",
		"relying on it, and if one conflicts with what you observe now, trust what you observe —",
		"then update or remove the stale entry. Use the memory tool to add more or search the full log.",
		"",
	];
	let used = 0;
	const keys: string[] = [];
	for (const e of picked.reverse()) {
		const line = formatEntryLine(e, 200, 10);
		if (used + line.length > budget) break;
		lines.push(line);
		keys.push(entryKey(e));
		used += line.length + 1;
	}
	return { text: lines.join("\n"), keys };
}

/**
 * Injected-section cache, keyed by session id. The section is built once on
 * the first turn of each session and reused byte-identically afterwards, so
 * the system-prompt prefix stays cacheable across turns. Rebuilding it on
 * every turn (the old behaviour) voids the provider prefix cache whenever an
 * entry is logged, for a marginal freshness gain: new writes are already
 * visible in tool history and via the memory tool.
 */
const sectionCache = new Map<string, string | undefined>();

/**
 * Resolve the ZCode project dir to import from: explicit arg, else the exact
 * path-hash match, else a single name match. Notifies and returns null on
 * failure (no base dir, no matches, or several matches).
 */
function resolveZcodeDir(ctx: ExtensionContext, dir: string, arg: string | undefined): { dir: string; note: string } | null {
	if (arg) {
		if (!existsSync(arg)) {
			ctx.ui.notify(`zcode: no such directory: ${arg}`, "warning");
			return null;
		}
		return { dir: arg, note: "" };
	}
	const base = loadConfig(dir).zcodeMemoriesDir || defaultZcodeBase();
	if (!existsSync(base)) {
		ctx.ui.notify(`zcode: no memories directory at ${base}`, "warning");
		return null;
	}
	const matches = findZcodeProjectDirs(base, ctx.cwd);
	const exact = matches.find((m) => m.exact);
	if (exact) return { dir: exact.dir, note: "" };
	if (matches.length === 1) {
		return { dir: matches[0].dir, note: " (matched by project name, not path hash — verify with /mem zcode <dir>)" };
	}
	if (matches.length === 0) {
		ctx.ui.notify(
			`zcode: no ZCode memories found for ${projectLabel(ctx.cwd)} under ${base}.\n` +
				`Pass a project dir explicitly: /mem zcode ${base}/<slug>-<hash>`,
			"warning",
		);
	} else {
		ctx.ui.notify(
			`zcode: several name matches:\n${matches.map((m) => `- ${basename(m.dir)}`).join("\n")}\n` +
				`Use /mem zcode <dir> to pick one.`,
			"warning",
		);
	}
	return null;
}

export default function piMemory(pi: ExtensionAPI) {
	// 1. Newest durable memory goes into the prompt on every run of this project.
	pi.on("before_agent_start", (event, ctx) => {
		refreshStatus(ctx);
		const dir = storeDir(ctx.cwd);
		const sid = ctx.sessionManager.getSessionId();
		let section = sectionCache.get(sid);
		if (!sectionCache.has(sid)) {
			const built = buildSection(dedupeByFile(readLog(dir)), projectLabel(ctx.cwd), loadConfig(dir).injectBudgetChars);
			section = built.text;
			// Entries visible in the prompt count as surfaced, so later recalls
			// rank them last and push into older history instead of repeating.
			for (const key of built.keys) recallState(sid).surfaced.add(key);
			evictOldest(sectionCache);
			sectionCache.set(sid, section);
		}
		if (section) event.systemPromptOptions.sections.memory = section;
		else delete event.systemPromptOptions.sections.memory;
	});

	// 2. Auto-extraction: reset the per-run flag, then schedule the background pass
	// once the run has truly settled (agent_settled is final and idle; work done
	// here runs after all settled handlers finish).
	pi.on("agent_start", (_event, ctx) => {
		sessionState(storeDir(ctx.cwd), ctx.sessionManager.getSessionId()).memoryUsed = false;
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted) return;
		const dir = storeDir(ctx.cwd);
		const cfg = loadConfig(dir);
		if (!cfg.autoExtract) return;
		if (ctx.mode === "print" || ctx.mode === "json") {
			// Await so a short-lived process does not exit mid-call. Auto-dream is
			// interactive-only (maybeAutoDream) — headless runs stay fast.
			await drainExtraction(ctx);
		} else {
			void drainExtraction(ctx);
			void maybeAutoDream(ctx, dir);
		}
	});

	// 3. Explicit memory tool.
	pi.registerTool({
		name: "memory",
		label: "Memory",
		description:
			"Persistent per-project memory that survives compaction and new sessions. " +
			"remember: store a decision, note, or action (durable: true promotes it to a memories/ file + index). " +
			"forget: delete memory (file: exact memories/ path, or query: best matching entries + their fact files). " +
			"recall: search the log. recent: list newest entries.",
		promptSnippet: "Store or recall durable decisions and project context",
		promptGuidelines: [
			"Use memory (action: remember) when a decision is made, a constraint is agreed, or a surprising finding is confirmed, so it survives compaction.",
			"When the user asks to forget or remove something from memory, use memory forget (file: or query:) — it deletes the fact file(s), journal lines, and index pointers.",
			"The injected <memory> section already carries this project's recent durable entries — check it first; use recall only for older or keyword-filtered history.",
			"Recall ranks entries already surfaced this session last and caches identical queries; do not repeat a recall that adds nothing — grep .pi/memory/log.jsonl for the full history.",
			"Recalled entries reflect what was true when written; verify anything naming a file, flag, or command before relying on it.",
			"Do not store what the codebase already records (code patterns, file structure, git history, build config) or what only matters to the current conversation; store decisions, constraints, preferences, and the non-obvious part instead.",
		],
		parameters: Type.Object({
			action: StringEnum(["remember", "forget", "recall", "recent"] as const),
			text: Type.Optional(Type.String({ description: "What to store (remember)." })),
			tag: Type.Optional(
				StringEnum(TAGS, {
					description: "Entry type (remember). Default: decision.",
				}),
			),
			durable: Type.Optional(
				Type.Boolean({ description: "Promote to a memories/ fact file + MEMORY.md index pointer. Default false." }),
			),
			query: Type.Optional(Type.String({ description: "Search text (recall), or text to match for deletion (forget: best 10 matches)." })),
			file: Type.Optional(Type.String({ description: "Exact fact file to delete (forget), e.g. \"deploy-target.md\" or \"memories/deploy-target.md\"." })),
			limit: Type.Optional(Type.Number({ description: "Max results (recent/recall). Default 10." })),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const dir = storeDir(ctx.cwd);
			const project = projectLabel(ctx.cwd);
			const limit = Math.max(1, Math.min(Number(params.limit ?? 10), 200));

			if (params.action === "remember") {
				const text = (params.text ?? "").trim();
				if (!text) {
					return { content: [{ type: "text", text: "Nothing to remember: empty text." }], details: { ok: false } };
				}
				const tag = params.tag ?? "decision";
				// Direct memory write this run → the auto-extraction pass skips (ZCode-style gate).
				sessionState(dir, ctx.sessionManager.getSessionId()).memoryUsed = true;
				let file: string | undefined;
				if (params.durable) {
					// Durable promotion (ZCode-style): one fact file + MEMORY.md index pointer.
					const res = writeMemoryFile(dir, {
						title: text.replace(/\s+/g, " ").trim().slice(0, 60),
						description: truncate(text, 200),
						tag,
						body: text,
						source: "memory-tool",
					});
					rebuildMemoryIndex(dir);
					file = res.relPath;
				}
				appendLog(dir, logEntry(ctx, tag, text, { file }));
				refreshStatus(ctx);
				return {
					content: [{ type: "text", text: `Stored ${tag} for ${project} in .pi/memory/.${file ? ` Promoted to ${file}.` : ""}` }],
					details: { ok: true },
				};
			}

			if (params.action === "forget") {
				// Forget is a memory mutation: this run's auto-extraction skips, and the
				// extraction prompts forbid resurrecting forgotten content.
				sessionState(dir, ctx.sessionManager.getSessionId()).memoryUsed = true;
				const memDir = memoriesDir(dir);
				const base = memDir.endsWith("/") ? memDir : `${memDir}/`;
				const targetFiles = new Set<string>(); // relPaths like "memories/x.md"
				const removeKeys = new Set<string>(); // entryKeys of journal-only matches
				if (params.file?.trim()) {
					const clean = params.file.trim().replace(/^[/\\]+/, "").replace(/^memories\//, "");
					const abs = resolve(memDir, clean);
					if (!abs.startsWith(base) || !abs.endsWith(".md")) {
						return { content: [{ type: "text", text: "forget file: must be a .md path inside .pi/memory/memories/." }], details: { ok: false } };
					}
					if (!existsSync(abs)) {
						return { content: [{ type: "text", text: `forget file: no such file: ${basename(abs)}` }], details: { ok: false } };
					}
					targetFiles.add(`memories/${basename(abs)}`);
				} else if (params.query?.trim()) {
					const qKey = params.query.toLowerCase().replace(/\s+/g, " ").trim();
					const tokens = tokenize(params.query);
					const matched = readLog(dir)
						.map((e) => ({ e, score: scoreEntry(e, tokens, qKey) }))
						.filter((x) => x.score > 0)
						.sort((a, b) => b.score - a.score || b.e.ts.localeCompare(a.e.ts))
						.slice(0, 10);
					if (!matched.length) {
						return { content: [{ type: "text", text: `forget query: 0 matches for "${params.query}" — nothing removed.` }], details: { ok: true, count: 0 } };
					}
					for (const { e } of matched) {
						if (e.file) targetFiles.add(e.file);
						else removeKeys.add(entryKey(e));
					}
				} else {
					return {
						content: [{ type: "text", text: "forget needs file: (a memories/ path) or query: (text to match — the best 10 matches are removed)." }],
						details: { ok: false },
					};
				}
				let removedFiles = 0;
				for (const rel of targetFiles) {
					const abs = join(dir, rel);
					if (existsSync(abs)) {
						unlinkSync(abs);
						removedFiles++;
					}
				}
				// Rewrite the journal without the forgotten lines (file pointers + query-only matches).
				const logFile = join(dir, "log.jsonl");
				let removedLines = 0;
				if (existsSync(logFile)) {
					const kept = readFileSync(logFile, "utf8")
						.split("\n")
						.filter(Boolean)
						.filter((line) => {
							try {
								const e = JSON.parse(line) as MemoryEntry;
								const drop = (e.file && targetFiles.has(e.file)) || removeKeys.has(entryKey(e));
								if (drop) removedLines++;
								return !drop;
							} catch {
								return true; // malformed lines are kept as-is
							}
						});
					writeFileSync(logFile, kept.length ? `${kept.join("\n")}\n` : "", "utf8");
				}
				rebuildMemoryIndex(dir);
				refreshStatus(ctx);
				const parts: string[] = [];
				if (removedFiles) parts.push(`${removedFiles} fact file(s)`);
				if (removedLines) parts.push(`${removedLines} journal line(s)`);
				return {
					content: [{ type: "text", text: parts.length ? `Forgot ${parts.join(" and ")} for ${project}. MEMORY.md curated notes above "## Memory files" are untouched.` : "forget: nothing matched — nothing removed." }],
					details: { ok: true, files: removedFiles, lines: removedLines },
				};
			}

			const entries = dedupeByFile(readLog(dir));
			const sid = ctx.sessionManager.getSessionId();

			if (params.action === "recall" && params.query) {
				const st = recallState(sid);
				const qKey = params.query.toLowerCase().replace(/\s+/g, " ").trim();
				const cached = st.cache.get(qKey);
				if (cached) {
					// Claude-style "do not re-select": an identical query this session
					// returns the cached result instead of re-running the search.
					return {
						content: [{ type: "text", text: `Cached recall — identical query already run this session, same result:\n\n${cached.text}` }],
						details: { ok: true, count: cached.count, cached: true },
					};
				}
				const cfg = loadConfig(dir);
				if (st.budgetUsed >= cfg.recallBudgetChars) {
					return {
						content: [{ type: "text", text: `Recall budget for this session is used up (${st.budgetUsed} of ${cfg.recallBudgetChars} chars). Grep .pi/memory/log.jsonl directly for older history.` }],
						details: { ok: true, count: 0, budgetExhausted: true },
					};
				}
				const tokens = tokenize(params.query);
				const scored = entries
					.map((e) => ({ e, score: scoreEntry(e, tokens, qKey) }))
					.filter((x) => x.score > 0)
					.sort((a, b) => b.score - a.score || b.e.ts.localeCompare(a.e.ts));
				// Entries already surfaced this session (injected snapshot or an
				// earlier recall) rank last, so a repeated search makes progress
				// into older history instead of returning the same set.
				const fresh = scored.filter((x) => !st.surfaced.has(entryKey(x.e)));
				const seen = scored.filter((x) => st.surfaced.has(entryKey(x.e)));
				const picked = [...fresh, ...seen].slice(0, limit);
				if (!picked.length) {
					return {
						content: [{ type: "text", text: `0 hit(s) for "${params.query}". Try different keywords, or grep .pi/memory/log.jsonl directly.` }],
						details: { ok: true, count: 0 },
					};
				}
				const lines = picked.map((x) => {
					const key = entryKey(x.e);
					const wasSeen = st.surfaced.has(key);
					st.surfaced.add(key);
					return formatEntryLine(x.e, 240) + (wasSeen ? " (surfaced earlier this session)" : "");
				});
				const note = fresh.length && seen.length ? ` — ${seen.length} already-surfaced entr${seen.length === 1 ? "y" : "ies"} ranked last` : "";
				const text = `${picked.length} hit(s) for "${params.query}"${note}:\n${lines.join("\n")}\nEntries reflect what was true when written; verify anything naming a file, flag, or command.`;
				st.budgetUsed += text.length;
				st.cache.set(qKey, { text, count: picked.length });
				return { content: [{ type: "text", text }], details: { ok: true, count: picked.length } };
			}

			const recent = entries.slice(-limit).reverse();
			const body = recent.length
				? recent.map((e) => formatEntryLine(e, 240)).join("\n")
				: `No memory yet for ${project}. Run with -e ~/.pi/agent/lib/pi-memory.ts to start recording.`;
			return { content: [{ type: "text", text: `Newest ${recent.length} for ${project}:\n${body}` }], details: { ok: true, count: recent.length } };
		},
	});

	// 4. User-facing commands.

	pi.registerCommand("mem", {
		description:
			"Show this project's durable memory (/mem, /mem last [n], /mem path, /mem zcode [dir], /mem zcode promote [all|query|1,4-9], /mem auto [on|off], /mem auto-dream [on|off], /mem dream [focus])",
		handler: async (args, ctx: ExtensionContext) => {
			const dir = storeDir(ctx.cwd);
			const [sub, ...rest] = (args ?? "").trim().split(/\s+/);
			const rawN = rest[0];
			if (sub === "path") {
				ctx.ui.notify(`memory: ${dir}`, "info");
				return;
			}
			if (sub === "auto") {
				const mode = rest[0];
				if (mode === "on" || mode === "off") {
					saveConfig(dir, { autoExtract: mode === "on" });
					if (mode === "on") {
						const st = sessionState(dir, ctx.sessionManager.getSessionId());
						st.cursor.disabled = false;
						st.cursor.failures = 0;
						persistCursor(dir, ctx.sessionManager.getSessionId(), st);
					}
					ctx.ui.notify(`memory: auto-extraction ${mode === "on" ? "enabled" : "disabled"} for ${projectLabel(ctx.cwd)}`, "info");
				} else {
					const cfg = loadConfig(dir);
					ctx.ui.notify(`memory: auto-extraction is ${cfg.autoExtract ? "ON" : "OFF"} (/mem auto on|off)`, "info");
				}
				return;
			}
			if (sub === "auto-dream") {
				const mode = rest[0];
				if (mode === "on" || mode === "off") {
					saveConfig(dir, { autoDream: mode === "on" });
					const cfg = loadConfig(dir);
					ctx.ui.notify(
						`memory: auto-dream ${mode === "on" ? "enabled" : "disabled"} for ${projectLabel(ctx.cwd)} — gate: >= ${cfg.autoDreamMinSessions} sessions in >= ${cfg.autoDreamMinHours}h since the last dream (interactive runs only)`,
						"info",
					);
				} else {
					const cfg = loadConfig(dir);
					const last = loadProjectMemState(dir).lastDreamAt;
					ctx.ui.notify(
						`memory: auto-dream is ${cfg.autoDream ? "ON" : "OFF"} — gate: >= ${cfg.autoDreamMinSessions} sessions in >= ${cfg.autoDreamMinHours}h since the last dream${last ? ` (${last})` : " (never dreamed)"}. /mem auto-dream on|off`,
						"info",
					);
				}
				return;
			}
			if (sub === "dream") {
				const focus = rest.join(" ").trim();
				if (ctx.mode === "print" || ctx.mode === "json") {
					// Await so a short-lived process does not exit mid-consolidation.
					await runDream(ctx, dir, focus);
				} else {
					void runDream(ctx, dir, focus); // runDream's sync guards notify first
				}
				return;
			}
			if (sub === "zcode") {
				if (rest[0] === "promote") {
					runZcodePromote(ctx, dir, rest.slice(1));
					return;
				}
				const resolved = resolveZcodeDir(ctx, dir, rest[0]);
				if (!resolved) return;
				const res = importZcodeStore({
					sourceDir: resolved.dir,
					storeDir: dir,
					project: projectLabel(ctx.cwd),
					session: ctx.sessionManager.getSessionId(),
				});
				refreshStatus(ctx);
				ctx.ui.notify(
					`zcode import${resolved.note}: +${res.added} new, ~${res.updated} changed, ${res.skipped} unchanged ` +
						`(${res.total} files from ${basename(resolved.dir)} → .pi/memory/zcode-import/)`,
					"info",
				);
				return;
			}
			const entries = dedupeByFile(readLog(dir));
			const n = Number(rawN) || 10;
			const recent = entries.slice(-n).reverse();
			const lines = recent.map((e) => formatEntryLine(e, 90));
			ctx.ui.notify(
				`${projectLabel(ctx.cwd)}: ${entries.length} entries\n${lines.join("\n") || "(empty)"}`,
				recent.length ? "info" : "warning",
			);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		refreshStatus(ctx);
		if (!loadConfig(storeDir(ctx.cwd)).notifyOnStart || _event.reason !== "startup") return;
		ctx.ui.notify(`memory: ${readLog(storeDir(ctx.cwd)).length} entries for ${projectLabel(ctx.cwd)}`, "info");
	});
}