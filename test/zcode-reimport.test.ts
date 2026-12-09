/**
 * Regression tests: ZCode import → promote identity stability.
 *
 * Bug (fixed on fix/zcode-reimport-identity): re-importing an edited ZCode note
 * forked its copy to a `-2.md` path instead of reusing the path already assigned
 * to that source. Promotion keys identity by the copy's basename, so the fork
 * became a "new" card and both versions stayed active in memories/.
 *
 * Run: node --test test/  (or: node test/zcode-reimport.test.ts)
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
const { importZcodeStore, promoteZcodeFiles } = (await import("../extensions/pi-memory.ts")) as typeof import("../extensions/pi-memory.ts");

const root = mkdtempSync(join(tmpdir(), "pi-mem-zcode-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

function freshStore(name: string): { srcDir: string; storeDir: string; importDir: string } {
	const srcDir = join(root, `${name}-src`);
	const storeDir = join(root, `${name}-store`);
	mkdirSync(srcDir, { recursive: true });
	return { srcDir, storeDir, importDir: join(storeDir, "zcode-import") };
}

const importFiles = (importDir: string): string[] =>
	existsSync(importDir) ? readdirSync(importDir).filter((f) => f.endsWith(".md")).sort() : [];
const cardFiles = (storeDir: string): string[] =>
	existsSync(join(storeDir, "memories"))
		? readdirSync(join(storeDir, "memories")).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").sort()
		: [];

const noteV1 = (body: string) => `---
name: Deploy target
description: Deploys go to ml30
type: project
---
${body}
`;

test("reimport of an edited note reuses its copy path; promote refreshes the same card", () => {
	const { srcDir, storeDir, importDir } = freshStore("reimport");
	writeFileSync(join(srcDir, "note.md"), noteV1("ORIGINAL-BODY-V1"));

	const r1 = importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	assert.equal(r1.added, 1);
	assert.deepEqual(importFiles(importDir), ["deploy-target.md"]);

	const p1 = promoteZcodeFiles(storeDir, [join(importDir, "deploy-target.md")], { project: "p" });
	assert.equal(p1.promoted, 1);
	assert.deepEqual(cardFiles(storeDir), ["deploy-target.md"]);

	// Edit the source note (same title/path) and reimport.
	writeFileSync(join(srcDir, "note.md"), noteV1("REVISED-BODY-V2"));
	const r2 = importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	assert.equal(r2.updated, 1);
	assert.equal(r2.added, 0);
	// The copy must be updated in place — no -2 fork (the bug: this forked to deploy-target-2.md).
	assert.deepEqual(importFiles(importDir), ["deploy-target.md"]);

	const p2 = promoteZcodeFiles(storeDir, [join(importDir, "deploy-target.md")], { project: "p" });
	assert.equal(p2.updated, 1);
	assert.equal(p2.promoted, 0);
	// Regression assertion: the original card path contains only the revised text.
	assert.deepEqual(cardFiles(storeDir), ["deploy-target.md"]);
	const card = readFileSync(join(storeDir, "memories", "deploy-target.md"), "utf8");
	assert.ok(card.includes("REVISED-BODY-V2"), "card body should be the revised text");
	assert.ok(!card.includes("ORIGINAL-BODY-V1"), "card body should not keep the stale text");
});

test("reimport that also changes the title still reuses the assigned copy path", () => {
	const { srcDir, storeDir, importDir } = freshStore("retitled");
	writeFileSync(join(srcDir, "note.md"), noteV1("BODY-A"));
	importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	promoteZcodeFiles(storeDir, [join(importDir, "deploy-target.md")], { project: "p" });

	// Same source file, different title in frontmatter.
	writeFileSync(join(srcDir, "note.md"), noteV1("BODY-B").replace("name: Deploy target", "name: New Title"));
	const r = importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	assert.equal(r.updated, 1);
	assert.deepEqual(importFiles(importDir), ["deploy-target.md"]);

	const p = promoteZcodeFiles(storeDir, [join(importDir, "deploy-target.md")], { project: "p" });
	assert.equal(p.updated, 1);
	assert.deepEqual(cardFiles(storeDir), ["deploy-target.md"]);
	assert.ok(readFileSync(join(storeDir, "memories", "deploy-target.md"), "utf8").includes("BODY-B"));
});

test("a copy shared by two sources is not reused on edit; the edit forks instead", () => {
	const { srcDir, storeDir, importDir } = freshStore("shared");
	writeFileSync(join(srcDir, "a.md"), noteV1("SHARED-BODY"));
	writeFileSync(join(srcDir, "b.md"), noteV1("SHARED-BODY")); // identical title + content
	importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	// identical title + content → both sources land on the same copy
	assert.deepEqual(importFiles(importDir), ["deploy-target.md"]);

	// Edit only source a: the shared copy must stay intact for b, so a forks.
	writeFileSync(join(srcDir, "a.md"), noteV1("SHARED-BODY-REVISED"));
	importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	assert.deepEqual(importFiles(importDir), ["deploy-target-2.md", "deploy-target.md"]);
	assert.ok(readFileSync(join(importDir, "deploy-target.md"), "utf8").includes("SHARED-BODY\n"));
	assert.ok(readFileSync(join(importDir, "deploy-target-2.md"), "utf8").includes("SHARED-BODY-REVISED"));

	promoteZcodeFiles(storeDir, [join(importDir, "deploy-target.md"), join(importDir, "deploy-target-2.md")], { project: "p" });
	assert.deepEqual(cardFiles(storeDir), ["deploy-target-2.md", "deploy-target.md"]);
});

test("unchanged reimport is still skipped and promote stays idempotent", () => {
	const { srcDir, storeDir, importDir } = freshStore("unchanged");
	writeFileSync(join(srcDir, "note.md"), noteV1("STABLE-BODY"));
	importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	const again = importZcodeStore({ sourceDir: srcDir, storeDir, project: "p" });
	assert.equal(again.skipped, 1);
	assert.equal(again.updated, 0);

	const f = join(importDir, "deploy-target.md");
	promoteZcodeFiles(storeDir, [f], { project: "p" });
	const p2 = promoteZcodeFiles(storeDir, [f], { project: "p" });
	assert.equal(p2.skipped, 1);
	assert.equal(p2.promoted, 0);
	assert.equal(p2.updated, 0);
});