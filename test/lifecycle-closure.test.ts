/**
 * Tests: lifecycle closure — journal-only materialization, lazy store
 * migration v1→v2, usage/verify/stale feedback, and decay-aware ranking.
 *
 * Run: node --test test/lifecycle-closure.test.ts   (full suite: npm test)
 *
 * The extension imports @earendil-works/* peer deps; if the repo has no
 * node_modules, this file symlinks the newest pi release's node_modules into
 * place (gitignored) and skips only when no pi install is found.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const mod = (await import("../extensions/pi-memory.ts")) as typeof import("../extensions/pi-memory.ts");
const {
	writeMemoryFile,
	parseMemoryFile,
	migrateStore,
	maybePromotePendingPromotions,
	recordPendingPromotions,
	recordUsage,
	loadUsageMap,
	usageSummary,
	buildSection,
	auditMemoryStore,
} = mod;

const root = mkdtempSync(join(tmpdir(), "pi-mem-lifecycle-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const hoursAgo = (h: number): string => new Date(Date.now() - h * 3600_000).toISOString();

function freshStore(name: string): string {
	const dir = join(root, name);
	mkdirSync(join(dir, "memories"), { recursive: true });
	return dir;
}

function mockCtx(cwd: string, sessionId = "test-session"): any {
	return {
		cwd,
		hasUI: true,
		mode: "interactive",
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: () => {},
			notify: () => {},
		},
		sessionManager: { getSessionId: () => sessionId, getSessionDir: () => cwd },
	};
}

function writeJournal(dir: string, entries: object[]): void {
	writeFileSync(join(dir, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function readJournal(dir: string): any[] {
	if (!existsSync(join(dir, "log.jsonl"))) return [];
	return readFileSync(join(dir, "log.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
}

function findFactByBody(dir: string, needle: string): string | undefined {
	for (const f of readdirSync(join(dir, "memories")).filter((x) => x.endsWith(".md"))) {
		if (readFileSync(join(dir, "memories", f), "utf8").includes(needle)) return `memories/${f}`;
	}
	return undefined;
}

test("writeMemoryFile: preserveExistingStatus stops auto-extraction downgrading consolidated facts", () => {
	const dir = freshStore("preserve-status");
	const first = writeMemoryFile(dir, { title: "Standing decision", description: "d", tag: "decision", body: "v1", source: "memory-tool" });
	assert.equal(parseMemoryFile(readFileSync(join(dir, first.relPath), "utf8"), "x").status, "consolidated");

	const restated = writeMemoryFile(dir, {
		title: "Standing decision",
		description: "d",
		tag: "decision",
		body: "v2 restated by extractor",
		source: "single-shot",
		status: "provisional",
		preserveExistingStatus: true,
	});
	assert.equal(restated.relPath, first.relPath);
	assert.equal(
		parseMemoryFile(readFileSync(join(dir, first.relPath), "utf8"), "x").status,
		"consolidated",
		"auto-extraction re-stating a fact must not downgrade it",
	);

	const fresh = writeMemoryFile(dir, {
		title: "Fresh provisional",
		description: "d",
		tag: "note",
		body: "new",
		source: "single-shot",
		status: "provisional",
		preserveExistingStatus: true,
	});
	assert.equal(parseMemoryFile(readFileSync(join(dir, fresh.relPath), "utf8"), "x").status, "provisional", "new files still start provisional");

	// Default (explicit memory-tool) upsert upgrades provisional → consolidated.
	const fragile = writeMemoryFile(dir, { title: "Fragile fact", description: "d", tag: "note", body: "b1", source: "single-shot", status: "provisional" });
	assert.equal(parseMemoryFile(readFileSync(join(dir, fragile.relPath), "utf8"), "x").status, "provisional");
	writeMemoryFile(dir, { title: "Fragile fact", description: "d", tag: "note", body: "b2 confirmed", source: "memory-tool" });
	assert.equal(
		parseMemoryFile(readFileSync(join(dir, fragile.relPath), "utf8"), "x").status,
		"consolidated",
		"explicit remember upsert confirms a provisional fact",
	);
});

test("migrateStore: legacy journal-only entries materialize, bookkeeping/secret lines stay, version stamped", () => {
	const dir = freshStore("migrate");
	const legacyRaw = `---\nname: Legacy fact\ndescription: "old style"\nmetadata:\n  type: context\n  created: 2024-01-15\n---\n\nLegacy body.\n`;
	writeFileSync(join(dir, "memories", "legacy.md"), legacyRaw);
	writeJournal(dir, [
		{ ts: hoursAgo(200), project: "p", session: "s-old", tag: "decision", text: "Deploy target is ml30 not prod" },
		{ ts: hoursAgo(50), project: "p", session: "s-old", tag: "decision", text: "Deploy target is ml30 not prod" }, // duplicate — one fact file
		{ ts: hoursAgo(100), project: "p", session: "s-auto", tag: "note", text: "User prefers concise PR descriptions", tool: "auto-extract" },
		{ ts: hoursAgo(80), project: "p", tag: "note", text: "zcode: Imported thing — summary", tool: "zcode-import" },
		{ ts: hoursAgo(70), project: "p", tag: "note", text: "api_key = fakekey123456789" },
	]);

	const res = migrateStore(mockCtx(dir), dir);
	assert.equal(res.alreadyMigrated, false);
	assert.equal(res.storeVersion, 3);
	assert.equal(res.materialized, 2, "explicit + legacy auto-extract entries materialize; zcode/secret lines do not");

	const explicitRel = findFactByBody(dir, "Deploy target is ml30 not prod");
	assert.ok(explicitRel, "explicit remember entry became a fact file");
	assert.equal(parseMemoryFile(readFileSync(join(dir, explicitRel), "utf8"), "x").status, "consolidated", "explicit entries materialize confirmed");

	const autoRel = findFactByBody(dir, "User prefers concise PR descriptions");
	assert.ok(autoRel, "legacy single-shot entry became a fact file");
	assert.equal(parseMemoryFile(readFileSync(join(dir, autoRel), "utf8"), "x").status, "provisional", "auto-extract entries materialize unconfirmed");

	assert.equal(readFileSync(join(dir, "memories", "legacy.md"), "utf8"), legacyRaw, "legacy fact files are not rewritten by migration");

	const journal = readJournal(dir);
	const deployLines = journal.filter((e) => e.text === "Deploy target is ml30 not prod");
	assert.equal(deployLines.length, 1, "journal line replaced by a single file-backed promotion line (no duplicates)");
	assert.equal(deployLines[0].tool, "promotion");
	assert.equal(deployLines[0].file, explicitRel);
	assert.ok(journal.some((e) => e.tool === "zcode-import"), "zcode import bookkeeping stays journal-only (deliberate two-step import→promote)");
	assert.ok(journal.some((e) => e.text.includes("fakekey")), "secret-like entry left journal-only for audit, not materialized");

	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as any;
	assert.equal(state.__project__.storeVersion, 3);
	assert.ok(
		(state.__project__.pendingPromotions ?? []).some((r: any) => r.sessionId === "s-auto" && r.files.includes(autoRel)),
		"materialized provisional fact queued under its original session",
	);

	const again = migrateStore(mockCtx(dir), dir);
	assert.equal(again.alreadyMigrated, true);
	assert.equal(again.materialized, 0, "migration is idempotent");

	const report = auditMemoryStore(dir);
	assert.ok(report.issues.some((i) => i.kind === "journal-only" && i.detail.includes("fakekey")), "audit still flags the unmaterialized secret entry");
	assert.ok(!report.issues.some((i) => i.detail.includes("Imported thing")), "audit does not flag zcode bookkeeping as journal-only");
});

test("promotion checkpoint migrates legacy stores end-to-end (materialize provisional → flip same pass)", () => {
	const dir = freshStore("checkpoint-migration");
	writeJournal(dir, [
		{ ts: hoursAgo(30), project: "p", session: "s-old", tag: "note", text: "Legacy auto-extracted preference", tool: "auto-extract" },
		{ ts: hoursAgo(30), project: "p", tag: "decision", text: "Legacy explicit decision" },
	]);
	const advanced = maybePromotePendingPromotions(mockCtx(dir), dir);
	assert.ok(advanced >= 2, `expected migration+promotion to advance both entries, got ${advanced}`);
	for (const needle of ["Legacy auto-extracted preference", "Legacy explicit decision"]) {
		const rel = findFactByBody(dir, needle);
		assert.ok(rel, `${needle} materialized`);
		assert.equal(parseMemoryFile(readFileSync(join(dir, rel), "utf8"), "x").status, "consolidated", `${needle} consolidated after one checkpoint pass`);
	}
});

test("verify/stale tool actions: stamps usage, verify promotes provisional, stale blocks promotion + injection", async () => {
	const proj = join(root, "tool-proj");
	const dir = join(proj, ".pi", "memory");
	mkdirSync(join(dir, "memories"), { recursive: true });
	const written = writeMemoryFile(dir, {
		title: "Deploy target",
		description: "Deploys go to ml30",
		tag: "decision",
		body: "Deploys go to ml30, not prod.",
		source: "single-shot",
		status: "provisional",
	});
	const rel = written.relPath;

	// Capture the registered memory tool from the extension entrypoint.
	const cap: { tool?: any } = {};
	const piMemoryFn = (mod as any).default as (pi: any) => void;
	piMemoryFn({
		registerTool: (def: any) => {
			cap.tool = def;
		},
		registerCommand: () => {},
		on: () => {},
	});
	assert.ok(cap.tool, "memory tool registered");
	const ctx = mockCtx(proj, "tool-session");
	const exec = (params: any) => cap.tool.execute("id", params, undefined, undefined, ctx);

	const bad = await exec({ action: "verify" });
	assert.equal(bad.details.ok, false, "verify without file/query is an error");

	const verified = await exec({ action: "verify", file: rel });
	assert.equal(verified.details.ok, true);
	assert.deepEqual(verified.details.flipped, [rel], "verifying a provisional fact promotes it");
	assert.equal(parseMemoryFile(readFileSync(join(dir, rel), "utf8"), "x").status, "consolidated");
	let usage = loadUsageMap(dir).get(rel);
	assert.ok(usage?.verifiedAt && usage.stale === false, "verify stamps verifiedAt and clears stale");

	const staled = await exec({ action: "stale", query: "deploy target ml30" });
	assert.equal(staled.details.ok, true);
	usage = loadUsageMap(dir).get(rel);
	assert.equal(usage?.stale, true, "stale query stamp lands on the fact file");

	const entry = { ts: "2025-01-01T00:00:00.000Z", project: "p", tag: "decision" as const, text: "Deploys go to ml30", file: rel };
	const builtStale = buildSection([entry], "p", 10_000, new Map([[rel, "consolidated"]]), loadUsageMap(dir));
	assert.ok(!(builtStale.text ?? "").includes("Deploys go to ml30"), "stale facts excluded from injection");

	await exec({ action: "verify", file: rel });
	assert.equal(loadUsageMap(dir).get(rel)?.stale, false, "re-verify clears stale");

	recordUsage(dir, [rel], "recalled");
	recordUsage(dir, [rel], "recalled");
	assert.equal(loadUsageMap(dir).get(rel)?.recalled, 2);
});

test("stale provisional facts never promote (dropped from queue, left for dream to archive)", async () => {
	const dir = freshStore("stale-no-promote");
	await (async () => {
		const w = writeMemoryFile(dir, { title: "Wrong fact", description: "d", tag: "note", body: "wrong", source: "single-shot", status: "provisional" });
		recordPendingPromotions(dir, [{ sessionId: "s1", extractedAt: hoursAgo(48), files: [w.relPath] }]);
		recordUsage(dir, [w.relPath], "stale");
	})();
	const file = readdirSync(join(dir, "memories"))[0];
	assert.equal(maybePromotePendingPromotions(mockCtx(dir), dir), 0, "stale facts are not flipped");
	assert.equal(parseMemoryFile(readFileSync(join(dir, "memories", file), "utf8"), "x").status, "provisional");
	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as any;
	assert.deepEqual(state.__project__.pendingPromotions ?? [], [], "stale entry dropped from the queue");
});

test("usageSummary: tracked facts only — legacy facts are unknown, not unused", () => {
	const dir = freshStore("usage-summary");
	const tracked = writeMemoryFile(dir, { title: "Tracked fact", description: "d", tag: "note", body: "b", source: "test" });
	writeFileSync(join(dir, "memories", "untracked-legacy.md"), `---\nname: Untracked legacy\ndescription: "d"\nmetadata:\n  type: note\n  created: 2024-01-01\n---\n\nBody.\n`);
	recordUsage(dir, [tracked.relPath], "injected");
	recordUsage(dir, [tracked.relPath], "stale");

	const summary = usageSummary(dir, 90);
	assert.ok(summary.includes("tracked-fact.md") && summary.includes("STALE"), `summary flags stale tracked fact:\n${summary}`);
	assert.ok(!summary.includes("untracked-legacy"), "untracked legacy facts are not reported as unused");
});
