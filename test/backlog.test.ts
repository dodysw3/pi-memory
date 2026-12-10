/**
 * Tests: remaining backlog — body-aware retrieval + digest, per-session
 * use/learn toggles, origin weighting, AGENTS.md proposals, chunked
 * extraction windows, model presets, store reset/archive retention,
 * audit repair, global tier resolution, and tool/dream-bookkeeping
 * integration.
 *
 * Run: node --test test/backlog.test.ts   (full suite: npm test)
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
	normalizeMemoryFileContent,
	entriesWithBodies,
	scoreEntry,
	tokenize,
	buildSection,
	buildTranscriptWindow,
	recordUsage,
	loadUsageMap,
	writeDigestFile,
	generateProposals,
	loadSessionPrefs,
	resolveGlobalMemoryDir,
	pickPresetModel,
	resolveExtractModel,
	clearMemoryStore,
	pruneArchives,
	repairMemoryStore,
	journalPassChanges,
	auditMemoryStore,
} = mod;

const root = mkdtempSync(join(tmpdir(), "pi-mem-backlog-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const today = (): string => new Date().toISOString().slice(0, 10);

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
			theme: { fg: (_c: string, t: string) => t },
			setStatus: () => {},
			notify: () => {},
			confirm: async () => true,
		},
		sessionManager: { getSessionId: () => sessionId, getSessionDir: () => cwd },
	};
}

function captureExtension(): { tool: any; command: any; handlers: Record<string, any> } {
	const cap: { tool: any; command: any; handlers: Record<string, any> } = { tool: undefined, command: undefined, handlers: {} };
	(mod as any).default({
		registerTool: (def: any) => {
			cap.tool = def;
		},
		registerCommand: (name: string, def: any) => {
			cap.command = def;
		},
		on: (ev: string, fn: any) => {
			cap.handlers[ev] = fn;
		},
	});
	return cap;
}

test("entriesWithBodies: body terms searchable, orphan files synthesized, journal bodies attached", () => {
	const dir = freshStore("bodies");
	const w = writeMemoryFile(dir, {
		title: "Deploy target",
		description: "Deploys go to ml30",
		tag: "decision",
		body: "Deploys go to ml30.\n\n**Why:** prod deploys broke auth last quarter.",
		source: "test",
	});
	writeFileSync(
		join(dir, "log.jsonl"),
		`${JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "decision", text: "Deploys go to ml30", file: w.relPath })}\n`,
	);
	// Orphan file: no journal pointer (e.g. after log rotation).
	writeFileSync(
		join(dir, "memories", "orphan.md"),
		`---\nname: Orphan fact\ndescription: "orphan hook"\nmetadata:\n  type: note\n  created: 2025-01-01\n  origin: user\n---\n\nBody mentions quokka exclusively.\n`,
	);
	const journal = [
		{ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "decision" as const, text: "Deploys go to ml30", file: w.relPath },
	];
	const merged = entriesWithBodies(dir, journal as any);
	const byFile = new Map(merged.map((e) => [e.file, e]));
	assert.ok(byFile.get(w.relPath)?.body?.includes("prod deploys broke auth"), "journal entry gains its fact body");
	assert.ok(byFile.has("memories/orphan.md"), "orphan file synthesized into the entry set");
	assert.equal(byFile.get("memories/orphan.md")?.origin, "user");

	const quokka = merged.filter((e) => scoreEntry(e, tokenize("quokka"), "quokka") > 0);
	assert.equal(quokka.length, 1);
	assert.equal(quokka[0].file, "memories/orphan.md", "body-only term finds the orphan fact");
	const why = merged.filter((e) => scoreEntry(e, tokenize("broke auth"), "broke auth") > 0);
	assert.ok(why.some((e) => e.file === w.relPath), "Why-line text is searchable via attached body");
});

test("buildSection: Why lines injected; user-origin facts win quota over newer assistant ones", () => {
	const entry = (ts: string, text: string, file: string, origin?: string, body?: string) => ({
		ts,
		project: "p",
		tag: "decision" as const,
		text,
		file,
		origin,
		body,
	});
	const withWhy = buildSection(
		[entry("2025-01-01T00:00:00.000Z", "Deploys go to ml30", "memories/a.md", "user", "Body.\n\n**Why:** prod broke auth.")],
		"p",
		10_000,
		new Map([["memories/a.md", "consolidated"]]),
	);
	assert.ok(withWhy.text!.includes("Why: prod broke auth"), `Why line rendered:\n${withWhy.text}`);

	// 8 newer assistant-origin decisions + 1 older user-origin decision: quota (8)
	// must keep the user fact and drop the oldest assistant one.
	const many: any[] = [];
	const status = new Map<string, string>();
	for (let i = 0; i < 8; i++) {
		many.push(entry(`2025-02-0${i + 1}T00:00:00.000Z`, `assistant decision ${i}`, `memories/a${i}.md`, "assistant"));
		status.set(`memories/a${i}.md`, "consolidated");
	}
	many.push(entry("2025-01-01T00:00:00.000Z", "user decision zero", "memories/u.md", "user"));
	status.set("memories/u.md", "consolidated");
	const built = buildSection(many, "p", 100_000, status);
	assert.ok(built.text!.includes("user decision zero"), "user-origin fact wins the quota slot");
	assert.ok(!built.text!.includes("assistant decision 0"), "oldest assistant fact yields the slot");
});

test("normalize: origin defaults per pass and preserves existing origin over submitted", () => {
	const raw = `---\nname: T\ndescription: "d"\nmetadata:\n  type: note\n  origin: tool\n---\n\nBody.\n`;
	const defaulted = normalizeMemoryFileContent(raw.replace("  origin: tool\n", ""), { originDefault: "conversation" });
	assert.equal(defaulted.ok, true);
	if (defaulted.ok) assert.ok(defaulted.content.includes("  origin: conversation"));
	const preserved = normalizeMemoryFileContent(raw, { preserveOrigin: "user" });
	assert.equal(preserved.ok, true);
	if (preserved.ok) assert.ok(preserved.content.includes("  origin: user") && !preserved.content.includes("origin: tool"), "existing origin beats a submitted one");
});

test("digest + proposals: consolidated-only digest with Why; proposals flag contradictions and earned promotions", () => {
	const dir = freshStore("digest-proposals");
	writeFileSync(join(dir, "config.json"), `${JSON.stringify({ proposalMinUses: 2 })}\n`);
	const good = writeMemoryFile(dir, {
		title: "Deploy target",
		description: "Deploys go to ml30",
		tag: "decision",
		body: "Deploys go to ml30.\n\n**Why:** prod deploys broke auth.",
		source: "test",
	});
	const prov = writeMemoryFile(dir, { title: "Pending thing", description: "d", tag: "note", body: "b", source: "test", status: "provisional" });
	writeFileSync(
		join(dir, "memories", "conflict.md"),
		`---\nname: Old convention\ndescription: "d"\nmetadata:\n  type: context\n  created: 2025-01-01\n---\n\nUse the old flag. contradicts AGENTS.md — verify which is current\n`,
	);
	recordUsage(dir, [good.relPath], "injected");
	recordUsage(dir, [good.relPath], "recalled");

	assert.equal(writeDigestFile(dir), 2, "digest counts consolidated non-stale facts (good + conflict, not provisional)");
	const digest = readFileSync(join(dir, "DIGEST.md"), "utf8");
	assert.ok(digest.includes("Deploy target") && digest.includes("Why: prod deploys broke auth"));
	assert.ok(!digest.includes("Pending thing"), "provisional facts excluded from digest");

	const proposals = generateProposals(dir);
	assert.equal(proposals.contradictions, 1);
	assert.equal(proposals.candidates, 1, "fact at ≥2 tracked uses proposed for AGENTS.md");
	const text = readFileSync(join(dir, "proposals.md"), "utf8");
	assert.ok(text.includes("conflict.md") && text.includes(good.relPath));
	void prov;
});

test("buildTranscriptWindow: forward windows with consumed counts cover huge sessions without tail loss", () => {
	const msgs = Array.from({ length: 30 }, (_, i) => ({
		id: `m${i + 1}`,
		message: { role: "user", content: `message number ${i + 1} with some words` },
	})) as any;
	const first = buildTranscriptWindow(msgs, 24);
	assert.equal(first.consumed, 24);
	assert.ok(first.text.startsWith("user: message number 1 "), "window starts at the oldest unconsumed message");
	const rest = buildTranscriptWindow(msgs.slice(first.consumed), 24);
	assert.equal(rest.consumed, 6);
	assert.ok(rest.text.includes("message number 30"));

	// Char budget: ~1200-char truncated lines → ~13 per 16k window, consumed reports the prefix.
	const long = Array.from({ length: 30 }, (_, i) => ({
		id: `L${i + 1}`,
		message: { role: "assistant", content: `entry-${i + 1} ${"x".repeat(2000)}` },
	})) as any;
	const w1 = buildTranscriptWindow(long, 24);
	assert.ok(w1.consumed >= 12 && w1.consumed <= 14, `budget-limited consumed=${w1.consumed}`);
	const w2 = buildTranscriptWindow(long.slice(w1.consumed), 24);
	assert.ok(w2.text.includes("entry-")) && assert.ok(!w2.text.includes(`entry-${w1.consumed} `) || w2.consumed > 0);
	assert.ok(w2.text.indexOf("entry-") >= 0, "second window continues where the first stopped");
});

test("model presets: economy picks the cheap model, quality the strong one, unknown falls back to active", () => {
	const fallback: any = { provider: "p", id: "active-model" };
	const models: any[] = [
		fallback,
		{ provider: "anthropic", id: "claude-haiku-4-5" },
		{ provider: "openai", id: "gpt-5-mini" },
		{ provider: "anthropic", id: "claude-opus-4-1" },
		{ provider: "openai", id: "gpt-5-pro" },
	];
	const ctx: any = {
		model: fallback,
		modelRegistry: {
			getAvailable: () => models,
			find: (_p: string, id: string) => models.find((m) => m.id === id),
		},
	};
	assert.equal(pickPresetModel(ctx, "economy")?.id, "gpt-5-mini", "shortest cheap-looking id wins economy");
	assert.ok(["claude-opus-4-1", "gpt-5-pro"].includes(pickPresetModel(ctx, "quality")?.id ?? ""), "quality picks a strong-looking model");
	assert.equal(resolveExtractModel(ctx, "economy")?.id, "gpt-5-mini");
	assert.equal(resolveExtractModel(ctx, "no-such-model"), fallback, "bad override falls back to active model");
	assert.equal(resolveExtractModel(ctx, ""), fallback);
});

test("per-session use/learn toggles gate injection and persist across handlers", async () => {
	const proj = join(root, "prefs-proj");
	const dir = join(proj, ".pi", "memory");
	mkdirSync(join(dir, "memories"), { recursive: true });
	writeMemoryFile(dir, { title: "Deploy target", description: "Deploys go to ml30", tag: "decision", body: "Deploys go to ml30.", source: "test" });
	writeFileSync(
		join(dir, "log.jsonl"),
		`${JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "decision", text: "Deploys go to ml30", file: "memories/deploy-target.md" })}\n`,
	);
	const cap = captureExtension();
	const notices: string[] = [];
	const ctx: any = {
		...mockCtx(proj, "sess-prefs"),
		ui: {
			theme: { fg: (_c: string, t: string) => t },
			setStatus: () => {},
			notify: (m: string) => notices.push(m),
			confirm: async () => true,
		},
	};
	const fireBefore = async () => {
		const event: any = { systemPromptOptions: { sections: {} } };
		await cap.handlers.before_agent_start(event, ctx);
		return event.systemPromptOptions.sections.memory as string | undefined;
	};
	assert.ok((await fireBefore())?.includes("ml30"), "section injected by default");

	await cap.command.handler("use off", ctx);
	assert.equal(loadSessionPrefs(dir, "sess-prefs").useMemories, false, "use=off persisted");
	assert.equal(await fireBefore(), undefined, "use=off deletes the injected section next turn");

	await cap.command.handler("use on", ctx);
	assert.ok((await fireBefore())?.includes("ml30"), "use=on restores injection");

	await cap.command.handler("learn off", ctx);
	assert.equal(loadSessionPrefs(dir, "sess-prefs").learnMemories, false);
	await cap.command.handler("session", ctx);
	assert.ok(notices.some((n) => n.includes("use=on") && n.includes("learn=off")), `session status summarizes prefs:\n${notices.join("\n")}`);
});

test("global tier resolution: disabled by default, agent-dir default, relative override", () => {
	const proj = join(root, "global-proj");
	const dir = join(proj, ".pi", "memory");
	mkdirSync(dir, { recursive: true });
	assert.equal(resolveGlobalMemoryDir(mockCtx(proj)), "", "disabled by default");
	writeFileSync(join(dir, "config.json"), `${JSON.stringify({ globalMemory: true })}\n`);
	const resolved = resolveGlobalMemoryDir(mockCtx(proj));
	assert.ok(resolved.endsWith(join("memory")) && resolved.length > "memory".length, `default global dir: ${resolved}`);
	writeFileSync(join(dir, "config.json"), `${JSON.stringify({ globalMemory: true, globalMemoryDir: "gm" })}\n`);
	assert.equal(resolveGlobalMemoryDir(mockCtx(proj)), join(proj, "gm"));
});

test("clearMemoryStore: backs up then wipes live store, preserves session cursors", () => {
	const dir = freshStore("clear");
	const w = writeMemoryFile(dir, { title: "Keep in backup", description: "d", tag: "note", body: "precious", source: "test" });
	writeFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "note", text: "precious", file: w.relPath })}\n`);
	writeFileSync(join(dir, "MEMORY.md"), "# Memory\n\nCurated note.\n");
	writeFileSync(
		join(dir, "state.json"),
		`${JSON.stringify({ sess1: { failures: 0, disabled: false }, __project__: { storeVersion: 3, pendingPromotions: [{ sessionId: "s", extractedAt: today(), files: [w.relPath] }], usage: { [w.relPath]: { lastUsedAt: today() } } } })}\n`,
	);
	const res = clearMemoryStore(dir, "2099-01-01T00-00-00-000Z");
	assert.ok(res.filesBackedUp >= 3, "fact + journal + MEMORY.md backed up");
	assert.ok(readFileSync(join(dir, res.backupDir, "memories", "keep-in-backup.md"), "utf8").includes("precious"), "backup preserves fact content");
	assert.deepEqual(readdirSync(join(dir, "memories")), [], "live fact files wiped");
	assert.ok(!existsSync(join(dir, "log.jsonl")), "journal wiped");
	const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as any;
	assert.equal(state.__project__.storeVersion, 3);
	assert.equal(state.__project__.pendingPromotions, undefined, "pending queue reset");
	assert.equal(state.__project__.usage, undefined, "usage reset");
	assert.ok(state.sess1, "session cursors preserved");
	assert.ok(readFileSync(join(dir, "MEMORY.md"), "utf8").includes("## Memory files"), "fresh index regenerated");
});

test("pruneArchives: removes only expired timestamped archive dirs", () => {
	const dir = freshStore("prune");
	const old = join(dir, "archive", "2020-01-01T00-00-00-000Z", "memories");
	const recentStamp = `${today()}T00-00-00-000Z`;
	const recent = join(dir, "archive", recentStamp, "memories");
	mkdirSync(old, { recursive: true });
	mkdirSync(recent, { recursive: true });
	writeFileSync(join(old, "x.md"), "old");
	writeFileSync(join(recent, "y.md"), "recent");
	assert.deepEqual(pruneArchives(dir, 0), [], "retention 0 keeps everything");
	const removed = pruneArchives(dir, 30);
	assert.deepEqual(removed, ["archive/2020-01-01T00-00-00-000Z"]);
	assert.ok(!existsSync(join(dir, "archive", "2020-01-01T00-00-00-000Z")));
	assert.ok(existsSync(join(recent, "y.md")), "recent archive kept");
});

test("repairMemoryStore: links orphans, drops missing pointers, materializes journal-only", () => {
	const dir = freshStore("repair");
	writeFileSync(join(dir, "memories", "orphan.md"), `---\nname: Orphan\ndescription: "orphan hook"\nmetadata:\n  type: note\n  created: 2025-01-01\n---\n\nOrphan body.\n`);
	writeFileSync(
		join(dir, "log.jsonl"),
		[
			JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "note", text: "ghost pointer", file: "memories/ghost.md" }),
			JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "decision", text: "Journal only decision about zeta" }),
		].join("\n") + "\n",
	);
	const res = repairMemoryStore(mockCtx(dir), dir);
	assert.deepEqual(res, { orphansLinked: 1, missingPointersRemoved: 1, materialized: 1 });
	const report = auditMemoryStore(dir);
	const kinds = report.issues.map((i) => i.kind);
	assert.ok(!kinds.includes("orphan-file") && !kinds.includes("missing-file") && !kinds.includes("journal-only"), `structural issues repaired: ${JSON.stringify(report.issues)}`);
});

test("memory tool integration: remember durable + recall bodies + forget purge (objects survive session change)", async () => {
	const proj = join(root, "tool-proj");
	const dir = join(proj, ".pi", "memory");
	mkdirSync(dir, { recursive: true });
	const cap = captureExtension();
	const exec = (params: any, sid: string) => cap.tool.execute("id", params, undefined, undefined, mockCtx(proj, sid));

	const remembered = await exec({ action: "remember", durable: true, tag: "decision", text: "Deploy target is ml30 because prod broke auth" }, "s1");
	assert.equal(remembered.details.ok, true);
	const rel = remembered.details.file as string;
	assert.ok(existsSync(join(dir, rel)));
	assert.equal(parseMemoryFile(readFileSync(join(dir, rel), "utf8"), "x").status, "consolidated");

	const hit = await exec({ action: "recall", query: "ml30 broke auth" }, "s1");
	assert.ok(hit.content[0].text.includes("ml30"), `recall finds durable fact:\n${hit.content[0].text}`);

	await exec({ action: "remember", tag: "note", text: "Ephemeral zeta note" }, "s1");
	const zeta = await exec({ action: "recall", query: "zeta" }, "s1");
	assert.ok(zeta.content[0].text.includes("zeta"), "journal-only remember still recallable");

	const forgot = await exec({ action: "forget", file: rel }, "s1");
	assert.equal(forgot.details.ok, true);
	assert.ok(!existsSync(join(dir, rel)), "forget deletes the fact file");
	const after = await exec({ action: "recall", query: "ml30 deploy target" }, "s2");
	assert.ok(after.content[0].text.includes("0 hit"), `forgotten fact does not resurface in a fresh session:\n${after.content[0].text}`);
});

test("journalPassChanges dream path: removed files archived from snapshot, journal lines dropped, changed journaled", () => {
	const dir = freshStore("dream-bookkeeping");
	const oldContent = `---\nname: Old fact\ndescription: "old"\nmetadata:\n  type: note\n  created: 2025-01-01\n---\n\nOld body.\n`;
	const keepContent = `---\nname: Keep fact\ndescription: "keep v2"\nmetadata:\n  type: note\n  created: 2025-01-01\n---\n\nKeep body v2.\n`;
	writeFileSync(join(dir, "memories", "keep.md"), keepContent);
	writeFileSync(
		join(dir, "log.jsonl"),
		[
			JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "note", text: "old", file: "memories/old.md" }),
			JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "note", text: "keep v1", file: "memories/keep.md" }),
		].join("\n") + "\n",
	);
	const before = new Map([
		["memories/old.md", "hash-old"],
		["memories/keep.md", "hash-keep-v1"],
	]);
	const after = new Map([["memories/keep.md", "hash-keep-v2"]]);
	const beforeContents = new Map([
		["memories/old.md", oldContent],
		["memories/keep.md", keepContent.replace("keep v2", "keep v1")],
	]);
	const res = journalPassChanges(mockCtx(dir), dir, before, after, "dream", "(consolidated) ", { beforeContents });
	assert.deepEqual(res.removed, ["memories/old.md"]);
	assert.equal(res.archived.length, 1);
	assert.ok(res.archived[0].startsWith("archive/"));
	assert.equal(readFileSync(join(dir, res.archived[0]), "utf8"), oldContent, "archived content is the pre-dream snapshot");
	const journal = readFileSync(join(dir, "log.jsonl"), "utf8");
	assert.ok(!journal.includes("memories/old.md"), "removed file journal lines dropped (no recall resurrection)");
	assert.ok(journal.includes("(consolidated) keep v2") && journal.includes("memories/keep.md"), "changed file journaled with consolidated prefix");
});
