/**
 * Tests: integrity slice — host-side validation + secret redaction, fact-file
 * upsert/supersede, archive-instead-of-delete, and /mem audit.
 *
 * Run: node --test test/memory-integrity.test.ts   (or together with the zcode
 * suite: node --test test/zcode-reimport.test.ts test/memory-integrity.test.ts)
 *
 * The extension imports @earendil-works/* peer deps; if the repo has no
 * node_modules, this file symlinks the newest pi release's node_modules into
 * place (gitignored) and skips only when no pi install is found.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
	scanForSecrets,
	normalizeMemoryFileContent,
	parseMemoryFile,
	writeMemoryFile,
	archiveMemoryFiles,
	auditMemoryStore,
	confinedWriteTool,
} = (await import("../extensions/pi-memory.ts")) as typeof import("../extensions/pi-memory.ts");

const root = mkdtempSync(join(tmpdir(), "pi-mem-integrity-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const today = (): string => new Date().toISOString().slice(0, 10);

function freshStore(name: string): string {
	const dir = join(root, name);
	mkdirSync(join(dir, "memories"), { recursive: true });
	return dir;
}

const baseWrite = { description: "d", tag: "context" as const, source: "test" };
const fact = (extra: string[]) => `---\nname: Deploy target\ndescription: "Deploys go to ml30"\n${extra.join("\n")}\n---\n\nBody fact.\n`;

test("secret scan: catches real-looking secrets, ignores placeholders and prose", () => {
	const bad = [
		"api_key = fakekey123456789",
		"token: sk-proj-abcdefghijklmnop1234",
		`ghp_${"A".repeat(24)}`,
		"Authorization: Bearer abcdefghijklmnop",
		"-----BEGIN RSA PRIVATE KEY-----",
		"password = `sk-proj-abcdefghijklmnop1234`",
	];
	for (const line of bad) {
		assert.ok(scanForSecrets(line).length > 0, `expected secret-like finding: ${line.slice(0, 40)}`);
	}
	const ok = [
		"Set api_key: <your-key> from the environment (${API_KEY})",
		"token bucket rate limits and password reset flows are documented in the wiki",
		"Bearer token authentication is required for the API",
		"deploy target is ml30, not prod",
		"stored web password = `sha1(<password>+<same fixed key>)` documented in the wiki",
	];
	for (const line of ok) {
		assert.deepEqual(scanForSecrets(line), [], `expected no findings: ${line}`);
	}
	// Findings never echo the secret beyond a 4-char prefix.
	const [finding] = scanForSecrets(bad[0]);
	assert.ok(finding.redacted.length <= 7 && !finding.redacted.includes("fakekey"), "redacted preview must not leak the value");
});

test("normalizeMemoryFileContent: fills metadata, preserves created, rejects bad schema/secrets", () => {
	const minimal = fact([]);
	const filled = normalizeMemoryFileContent(minimal, { source: "dream" });
	assert.equal(filled.ok, true);
	if (filled.ok) {
		assert.ok(filled.content.includes("  type: note"), "missing type normalized to note");
		assert.ok(filled.content.includes(`  created: ${today()}`), "missing created stamped today");
		assert.ok(filled.content.includes(`  updated: ${today()}`), "updated stamped today");
		assert.ok(filled.content.includes("  source: dream"), "missing source filled from pass");
	}

	const preserved = normalizeMemoryFileContent(fact(["metadata:", "  type: decision", "  created: 2026-01-01"]), { existingCreated: "2025-03-04" });
	assert.equal(preserved.ok, true);
	if (preserved.ok) assert.ok(preserved.content.includes("  created: 2025-03-04"), "existing file created date wins over submitted");

	const noDesc = normalizeMemoryFileContent(`---\nname: X\n---\n\nBody.\n`, {});
	assert.equal(noDesc.ok, false);
	if (!noDesc.ok) assert.match(noDesc.error, /missing description/);

	const badType = normalizeMemoryFileContent(fact(["metadata:", "  type: banana"]), {});
	assert.equal(badType.ok, false);
	if (!badType.ok) assert.match(badType.error, /invalid metadata\.type/);

	const noFm = normalizeMemoryFileContent("just a body, no frontmatter\n", {});
	assert.equal(noFm.ok, false);
	if (!noFm.ok) assert.match(noFm.error, /frontmatter/);

	const secret = normalizeMemoryFileContent(fact(["metadata:", "  type: note"]).replace("Body fact.", "api_key = fakekey123456789"), {});
	assert.equal(secret.ok, false);
	if (!secret.ok) assert.match(secret.error, /secret-like/);
});

test("parseMemoryFile carries updated/source/status/supersedes", () => {
	const info = parseMemoryFile(
		`---\nname: T\ndescription: "d"\nmetadata:\n  type: decision\n  created: 2025-01-02\n  updated: 2025-06-07\n  source: dream\n  status: superseded\n  supersedes: old-one.md, old-two.md\n---\n\nBody.\n`,
		"fallback",
	);
	assert.equal(info.updated, "2025-06-07");
	assert.equal(info.source, "dream");
	assert.equal(info.status, "superseded");
	assert.deepEqual(info.supersedes, ["old-one.md", "old-two.md"]);
});

test("writeMemoryFile: same-title correction upserts instead of forking -2", () => {
	const dir = freshStore("upsert-name");
	const r1 = writeMemoryFile(dir, { ...baseWrite, title: "Deploy target", body: "Deploys go to ml30 (v1)." });
	assert.equal(r1.isNew, true);
	assert.equal(r1.relPath, "memories/deploy-target.md");

	// Backdate created, then correct the same fact.
	const p = join(dir, r1.relPath);
	writeFileSync(p, readFileSync(p, "utf8").replace(/created: \d{4}-\d{2}-\d{2}/, "created: 2025-03-04"));
	const r2 = writeMemoryFile(dir, { ...baseWrite, title: "Deploy target", body: "Deploys go to ml30 (v2 corrected)." });
	assert.equal(r2.isNew, false);
	assert.equal(r2.relPath, "memories/deploy-target.md", "correction must update the same file, not a -2 fork");
	assert.deepEqual(readdirSync(join(dir, "memories")), ["deploy-target.md"]);

	const info = parseMemoryFile(readFileSync(p, "utf8"), "deploy-target");
	assert.equal(info.created, "2025-03-04", "created date preserved on upsert");
	assert.equal(info.updated, today(), "updated stamped on upsert");
	assert.ok(info.body.includes("v2 corrected") && !info.body.includes("v1)"), "body replaced");
});

test("writeMemoryFile: explicit targetFile updates in place, name/created preserved", () => {
	const dir = freshStore("upsert-target");
	const r1 = writeMemoryFile(dir, { ...baseWrite, title: "Old display name", body: "v1" });
	const r2 = writeMemoryFile(dir, {
		...baseWrite,
		title: "Totally different corrected title",
		body: "v2",
		targetFile: "memories/old-display-name.md",
	});
	assert.equal(r2.relPath, r1.relPath);
	assert.equal(r2.isNew, false);
	const info = parseMemoryFile(readFileSync(join(dir, r2.relPath), "utf8"), "x");
	assert.equal(info.name, "Old display name", "display name stable across in-place corrections");
	assert.ok(info.body.includes("v2"));
	assert.throws(() => writeMemoryFile(dir, { ...baseWrite, title: "T", body: "b", targetFile: "../escape.md" }), /file:/);
});

test("writeMemoryFile: supersedes archives the old file and records the link", () => {
	const dir = freshStore("supersede");
	const old = writeMemoryFile(dir, { ...baseWrite, title: "Old deadline", body: "Deadline is Friday (stale)." });
	const res = writeMemoryFile(dir, {
		...baseWrite,
		title: "New deadline",
		body: "Deadline moved to Monday.",
		supersedes: [old.relPath, "memories/never-existed.md"],
	});
	assert.equal(res.isNew, true);
	assert.deepEqual(res.superseded, [old.relPath]);
	assert.deepEqual(res.missingSuperseded, ["memories/never-existed.md"]);
	assert.equal(res.archived.length, 1);
	assert.ok(res.archived[0].startsWith("archive/"), "superseded content archived, not deleted");
	assert.ok(!existsSync(join(dir, old.relPath)), "old file leaves the live store");
	assert.ok(readFileSync(join(dir, res.archived[0]), "utf8").includes("Deadline is Friday (stale)."), "archive preserves old content for recovery");

	const info = parseMemoryFile(readFileSync(join(dir, res.relPath), "utf8"), "x");
	assert.deepEqual(info.supersedes, ["old-deadline.md"], "new file records what it superseded");
});

test("writeMemoryFile: secret-like content refused before anything touches disk", () => {
	const dir = freshStore("secret-write");
	const old = writeMemoryFile(dir, { ...baseWrite, title: "Keep me", body: "precious" });
	assert.throws(
		() => writeMemoryFile(dir, { ...baseWrite, title: "Leak", body: "api_key = fakekey123456789", supersedes: [old.relPath] }),
		/secret-like/,
	);
	assert.ok(existsSync(join(dir, old.relPath)), "supersede target untouched when the new write is refused");
	assert.ok(!existsSync(join(dir, "archive")), "nothing archived on refusal");
	assert.deepEqual(readdirSync(join(dir, "memories")), ["keep-me.md"], "no leak file created");
});

test("confinedWriteTool: validates schema + secrets, preserves existing created", async () => {
	const memDir = join(freshStore("confined"), "memories");
	const tool = confinedWriteTool(memDir, { source: "dream" }) as unknown as {
		execute: (id: string, params: { path: string; content: string }) => Promise<{ details: { ok: boolean }; content: { text: string }[] }>;
	};

	const good = await tool.execute("1", { path: "deploy-target.md", content: fact([]) });
	assert.equal(good.details.ok, true);
	const written = parseMemoryFile(readFileSync(join(memDir, "deploy-target.md"), "utf8"), "deploy-target");
	assert.equal(written.source, "dream");
	assert.equal(written.updated, today());

	const badDesc = await tool.execute("2", { path: "no-desc.md", content: `---\nname: X\n---\n\nBody.\n` });
	assert.equal(badDesc.details.ok, false);
	assert.ok(!existsSync(join(memDir, "no-desc.md")), "schema-invalid write never reaches disk");

	const badSecret = await tool.execute("3", { path: "leak.md", content: fact([]).replace("Body fact.", "password = hunter2hunter2") });
	assert.equal(badSecret.details.ok, false);
	assert.ok(!existsSync(join(memDir, "leak.md")), "secret-bearing write never reaches disk");

	const updated = await tool.execute("4", { path: "deploy-target.md", content: fact(["metadata:", "  type: decision", "  created: 2099-01-01"]) });
	assert.equal(updated.details.ok, true);
	const after2 = parseMemoryFile(readFileSync(join(memDir, "deploy-target.md"), "utf8"), "deploy-target");
	assert.equal(after2.created, today(), "existing created wins over a backdated/forged submitted date");
});

test("archiveMemoryFiles: archives pre-pass contents of already-deleted files (dream path)", () => {
	const dir = freshStore("archive-dream");
	const rel = "memories/gone.md";
	const content = fact([]).replace("Body fact.", "merged away by dream");
	writeFileSync(join(dir, rel), content);
	const contents = new Map([[rel, content]]);
	unlinkSync(join(dir, rel)); // simulate the dream subagent's delete_memory

	const archived = archiveMemoryFiles(dir, [rel], { contents, stamp: "2099-01-01T00-00-00-000Z" });
	assert.deepEqual(archived, ["archive/2099-01-01T00-00-00-000Z/memories/gone.md"]);
	assert.equal(readFileSync(join(dir, archived[0]), "utf8"), content);
});

test("auditMemoryStore: flags secret/schema/orphan/missing issues; clean store passes", () => {
	const dir = freshStore("audit");
	writeFileSync(
		join(dir, "memories", "bad.md"),
		`---\nname: Bad\nmetadata:\n  type: banana\n---\n\napi_key = fakekey123456789\n`,
	);
	writeFileSync(
		join(dir, "memories", "orphan.md"),
		`---\nname: Orphan\ndescription: "valid but unreferenced"\nmetadata:\n  type: note\n  created: 2025-01-01\n---\n\nValid body.\n`,
	);
	writeFileSync(join(dir, "MEMORY.md"), "# Memory\n");
	writeFileSync(
		join(dir, "log.jsonl"),
		[
			JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "note", text: "bad", file: "memories/bad.md" }),
			JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "note", text: "ghost", file: "memories/missing.md" }),
		].join("\n") + "\n",
	);

	const report = auditMemoryStore(dir);
	assert.equal(report.filesChecked, 2);
	assert.equal(report.journalEntries, 2);
	const kinds = new Set(report.issues.map((i) => i.kind));
	for (const k of ["secret-like", "missing-description", "invalid-type", "missing-created", "orphan-file", "missing-file"]) {
		assert.ok(kinds.has(k), `expected audit kind ${k}; got ${[...kinds].join(", ")}`);
	}
	// Audit details must not echo the secret value.
	assert.ok(!report.issues.some((i) => i.detail.includes("fakekey")), "audit output must redact secret values");

	const cleanDir = freshStore("audit-clean");
	const good = writeMemoryFile(cleanDir, { ...baseWrite, title: "Good fact", body: "All good." });
	writeFileSync(join(cleanDir, "log.jsonl"), `${JSON.stringify({ ts: `${today()}T00:00:00.000Z`, project: "p", tag: "context", text: "All good.", file: good.relPath })}\n`);
	const clean = auditMemoryStore(cleanDir);
	assert.deepEqual(clean.issues, [], `expected clean audit, got ${JSON.stringify(clean.issues)}`);
});
