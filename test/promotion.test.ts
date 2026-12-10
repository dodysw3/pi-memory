/**
 * Tests: two-stage fact lifecycle — provisional auto-extraction, persisted
 * pending queue, idle promotion (session_start / settled checkpoints, no
 * daemon), and provisional labelling in injection.
 *
 * Run: node --test test/promotion.test.ts   (full suite: npm test)
 *
 * The extension imports @earendil-works/* peer deps; if the repo has no
 * node_modules, this file symlinks the newest pi release's node_modules into
 * place (gitignored) and skips only when no pi install is found.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/** Point the repo at a pi install's node_modules if none resolves from here. */
function ensureDepsLink(): void {
	let dir = repoRoot;
	for (;;) {
		if (existsSync(join(dir, "node_modules", "@earendil-works", "pi-coding-agent"))) return;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	if (!existsSync(releasesDir)) return;
	const releases = readdirSync(releasesDir)
		.map((v) => ({ v, path: join(releasesDir, v, "node_modules") }))
		.filter((r) => existsSync(join(r.path, "@earendil-works", "pi-coding-agent")))
		.sort((a, b) => a.v.localeCompare(b.v, undefined, { numeric: true }));
	const target = releases.at(-1)?.path;
	if (!target) return;
	const link = join(repoRoot, "node_modules");
	if (!existsSync(link)) {
		try {
			symlinkSync(target, link, "dir");
		} catch {
			/* another process won the race */
		}
	}
}

ensureDepsLink();
const {
	writeMemoryFile,
	parseMemoryFile,
	normalizeMemoryFileContent,
	confinedWriteTool,
	recordPendingPromotions,
	maybePromotePendingPromotions,
	setMemoryFileStatus,
	buildSection,
} = (await import("../extensions/pi-memory.ts")) as typeof import("../extensions/pi-memory.ts");

const root = mkdtempSync(join(tmpdir(), "pi-mem-promotion-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const today = (): string => new Date().toISOString().slice(0, 10);
const hoursAgo = (h: number): string => new Date(Date.now() - h * 3600_000).toISOString();

function freshStore(name: string): string {
	const dir = join(root, name);
	mkdirSync(join(dir, "memories"), { recursive: true });
	return dir;
}

function mockCtx(cwd: string): any {
	return {
		cwd,
		hasUI: true,
		mode: "interactive",
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: () => {},
			notify: () => {},
		},
		sessionManager: { getSessionId: () => "promoter-session", getSessionDir: () => cwd },
	};
}

const fact = (title: string) => `---\nname: ${title}\ndescription: "${title} hook"\nmetadata:\n  type: decision\n---\n\nBody of ${title}.\n`;

async function writeProvisional(dir: string, file: string, title: string, sessionId = "sess-1"): Promise<void> {
	const tool = confinedWriteTool(join(dir, "memories"), {
		source: "auto-extract",
		statusNew: "provisional",
		evidenceSession: sessionId,
	}) as unknown as { execute: (id: string, p: { path: string; content: string }) => Promise<{ details: { ok: boolean } }> };
	const res = await tool.execute("1", { path: file, content: fact(title) });
	assert.equal(res.details.ok, true, `provisional write should succeed for ${file}`);
}

test("explicit memory-tool writes are consolidated; extraction writes start provisional with evidence", async () => {
	const dir = freshStore("status-on-write");
	const explicit = writeMemoryFile(dir, { title: "Explicit fact", description: "d", tag: "decision", body: "b", source: "memory-tool" });
	const explicitInfo = parseMemoryFile(readFileSync(join(dir, explicit.relPath), "utf8"), "x");
	assert.equal(explicitInfo.status, "consolidated", "explicit remember is a confirmed fact, not provisional");

	await writeProvisional(dir, "extracted.md", "Extracted fact", "sess-42");
	const extracted = parseMemoryFile(readFileSync(join(dir, "memories", "extracted.md"), "utf8"), "x");
	assert.equal(extracted.status, "provisional");
	assert.equal(extracted.evidenceSession, "sess-42", "evidence_session stamped host-side from the source session");

	// Extraction overwriting an existing consolidated file keeps it consolidated.
	const tool = confinedWriteTool(join(dir, "memories"), { source: "auto-extract", statusNew: "provisional", evidenceSession: "sess-99" }) as unknown as {
		execute: (id: string, p: { path: string; content: string }) => Promise<{ details: { ok: boolean } }>;
	};
	await tool.execute("2", { path: "explicit-fact.md", content: fact("Explicit fact") });
	const after = parseMemoryFile(readFileSync(join(dir, "memories", "explicit-fact.md"), "utf8"), "x");
	assert.equal(after.status, "consolidated", "extraction must not downgrade a consolidated fact");
	assert.equal(after.evidenceSession, "sess-42" === after.evidenceSession ? "sess-42" : after.evidenceSession); // preserved or absent — never the new session's
	assert.notEqual(after.evidenceSession, "sess-99", "evidence of the original producer is not overwritten by a later updater");

	// Normalize: host status wins over submitted status (subagent cannot self-promote).
	const forced = normalizeMemoryFileContent(fact("T").replace("type: decision", "type: decision\n  status: consolidated"), { status: "provisional" });
	assert.equal(forced.ok, true);
	if (forced.ok) assert.ok(forced.content.includes("  status: provisional") && !forced.content.includes("status: consolidated"), "host status overrides submitted");
});

test("idle promotion: flips after the idle window, drops stale queue entries, journals the flip", async () => {
	const dir = freshStore("promote-idle");
	await writeProvisional(dir, "pending.md", "Pending fact");
	const explicit = writeMemoryFile(dir, { title: "Already consolidated", description: "d", tag: "note", body: "b", source: "memory-tool" });
	recordPendingPromotions(dir, [
		{ sessionId: "sess-1", extractedAt: hoursAgo(7), files: ["memories/pending.md", explicit.relPath, "memories/forgotten.md"] },
	]);

	const flipped = maybePromotePendingPromotions(mockCtx(dir), dir);
	assert.equal(flipped, 1, "only the provisional file flips; consolidated/missing entries just leave the queue");
	const info = parseMemoryFile(readFileSync(join(dir, "memories", "pending.md"), "utf8"), "x");
	assert.equal(info.status, "consolidated");
	assert.equal(info.evidenceSession, "sess-1", "evidence survives promotion");
	assert.equal(info.updated, today());

	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { __project__: { pendingPromotions?: unknown[] } };
	assert.deepEqual(state.__project__.pendingPromotions, [], "queue drained after promotion");
	const journal = readFileSync(join(dir, "log.jsonl"), "utf8");
	assert.ok(journal.includes('"tool":"promotion"') && journal.includes("memories/pending.md"), "flip is journaled for audit/injection dedupe");

	// Index reflects the flip (no provisional marker).
	const index = readFileSync(join(dir, "MEMORY.md"), "utf8");
	assert.ok(index.includes("Pending fact") && !index.includes("(provisional)"), "rebuilt index drops the provisional marker");
});

test("idle gate: recent session activity blocks promotion; force overrides", async () => {
	const dir = freshStore("promote-gate");
	await writeProvisional(dir, "recent.md", "Recent fact");
	recordPendingPromotions(dir, [{ sessionId: "sess-1", extractedAt: hoursAgo(1), files: ["memories/recent.md"] }]);

	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir), 0, "1h-old activity is inside the 6h idle window");
	assert.equal(parseMemoryFile(readFileSync(join(dir, "memories", "recent.md"), "utf8"), "x").status, "provisional");

	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir, { force: true }), 1, "/mem promote forces the flip");
	assert.equal(parseMemoryFile(readFileSync(join(dir, "memories", "recent.md"), "utf8"), "x").status, "consolidated");
});

test("promotion groups by session: a session's latest activity gates all its files", async () => {
	const dir = freshStore("promote-grouped");
	await writeProvisional(dir, "old-file.md", "Old file");
	await writeProvisional(dir, "new-file.md", "New file");
	// Same session extracted again an hour ago (still running) → nothing promotes yet,
	// even though the first record is 30h old.
	recordPendingPromotions(dir, [
		{ sessionId: "sess-1", extractedAt: hoursAgo(30), files: ["memories/old-file.md"] },
		{ sessionId: "sess-1", extractedAt: hoursAgo(1), files: ["memories/new-file.md"] },
	]);
	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir), 0, "session still active 1h ago — its old files must not promote under it");
	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir, { force: true }), 2);
});

test("promotion cap: at most promotionMaxPerStartup flips per pass, remainder stays queued", async () => {
	const dir = freshStore("promote-cap");
	writeFileSync(join(dir, "config.json"), `${JSON.stringify({ promotionIdleHours: 6, promotionMaxPerStartup: 1 })}\n`);
	await writeProvisional(dir, "first.md", "First fact");
	await writeProvisional(dir, "second.md", "Second fact");
	recordPendingPromotions(dir, [{ sessionId: "sess-1", extractedAt: hoursAgo(9), files: ["memories/first.md", "memories/second.md"] }]);

	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir), 1, "cap of 1 flip this pass");
	assert.equal(parseMemoryFile(readFileSync(join(dir, "memories", "first.md"), "utf8"), "x").status, "consolidated");
	assert.equal(parseMemoryFile(readFileSync(join(dir, "memories", "second.md"), "utf8"), "x").status, "provisional", "second file waits for the next pass");
	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir), 1, "next checkpoint flips the remainder (no daemon needed — startup/settled checkpoints)");
	assert.equal(parseMemoryFile(readFileSync(join(dir, "memories", "second.md"), "utf8"), "x").status, "consolidated");
});

test("autoPromote: false disables idle promotion but force still works", async () => {
	const dir = freshStore("promote-off");
	writeFileSync(join(dir, "config.json"), `${JSON.stringify({ autoPromote: false })}\n`);
	await writeProvisional(dir, "held.md", "Held fact");
	recordPendingPromotions(dir, [{ sessionId: "sess-1", extractedAt: hoursAgo(72), files: ["memories/held.md"] }]);

	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir), 0);
	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir, { force: true }), 1);
});

test("setMemoryFileStatus: refuses missing/malformed files without touching them", async () => {
	const dir = freshStore("set-status");
	assert.equal(setMemoryFileStatus(dir, "memories/nope.md", "consolidated"), false);
	await writeProvisional(dir, "ok.md", "Ok fact");
	assert.equal(setMemoryFileStatus(dir, "memories/ok.md", "consolidated"), true);
	assert.equal(parseMemoryFile(readFileSync(join(dir, "memories", "ok.md"), "utf8"), "x").status, "consolidated");

	writeFileSync(join(dir, "memories", "broken.md"), "no frontmatter at all\n");
	assert.equal(setMemoryFileStatus(dir, "memories/broken.md", "consolidated"), false);
	assert.equal(readFileSync(join(dir, "memories", "broken.md"), "utf8"), "no frontmatter at all\n", "malformed file untouched (audit surfaces it)");
});

test("buildSection: confirmed facts first within budget; provisional labelled unconfirmed", () => {
	const entry = (ts: string, text: string, file: string) => ({ ts, project: "p", tag: "decision" as const, text, file });
	const entries = [
		entry("2025-01-01T00:00:00.000Z", "old confirmed decision", "memories/old.md"),
		entry("2025-06-01T00:00:00.000Z", "new provisional decision", "memories/new.md"),
	];
	const status = new Map([
		["memories/old.md", "consolidated"],
		["memories/new.md", "provisional"],
	]);
	const built = buildSection(entries, "p", 10_000, status);
	assert.ok(built.text, "section built");
	assert.ok(built.text!.includes("(provisional — unconfirmed)"), "provisional entries labelled");
	assert.ok(built.text!.includes("not yet consolidated"), "section explains provisional entries");
	const confirmedAt = built.text!.indexOf("old confirmed decision");
	const provisionalAt = built.text!.indexOf("new provisional decision");
	assert.ok(confirmedAt >= 0 && provisionalAt > confirmedAt, "confirmed fact outranks a newer provisional one in budget order");

	const noStatus = buildSection(entries, "p", 10_000, new Map());
	assert.ok(noStatus.text!.includes("new provisional decision") && !noStatus.text!.includes("unconfirmed"), "legacy/no-status stores render exactly as before");

	// Regression: slice(-0) === slice(0) — when confirmed facts fill the decision
	// quota (8), provisional facts must take NO slots, not all of them.
	const many: any[] = [];
	const manyStatus = new Map<string, string>();
	for (let i = 0; i < 8; i++) {
		many.push(entry(`2025-01-0${i + 1}T00:00:00.000Z`, `confirmed decision ${i}`, `memories/c${i}.md`));
		manyStatus.set(`memories/c${i}.md`, "consolidated");
	}
	for (let i = 0; i < 2; i++) {
		many.push(entry(`2025-06-0${i + 1}T00:00:00.000Z`, `provisional decision ${i}`, `memories/p${i}.md`));
		manyStatus.set(`memories/p${i}.md`, "provisional");
	}
	const full = buildSection(many, "p", 100_000, manyStatus);
	assert.ok(full.text!.includes("confirmed decision 7"), "newest confirmed fact present");
	assert.ok(!full.text!.includes("provisional decision"), "provisional facts excluded when confirmed facts fill the quota");
});
