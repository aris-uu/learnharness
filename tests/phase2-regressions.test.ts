import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createMathStore } from "../src/store/math.ts";
import { createFsrsWeightsStore } from "../src/store/fsrs-weights.ts";
import { FSRS_DEFAULT_WEIGHTS } from "../src/core/memory/fsrs.ts";
import { indexBook, parseSection, searchBook, validateBook, type BookManifest, type BookPack } from "../src/core/book.ts";
import { bookSeed, type CourseBook } from "../src/core/book-course.ts";
import { addUses, draftSection, sectionPdfPages, wrapItems } from "../src/core/book-import.ts";
import { bookTools } from "../src/agent/tools/book.ts";
import { isCourseRecord, emptyCourse, type CourseRecord, type CourseStore } from "../src/core/course.ts";
import { buildCourseFactsCache, courseViews } from "../src/core/course-ops.ts";
import { savePastedImage } from "../src/server/pasted-images.ts";
import type { ChatStore } from "../src/core/ports.ts";

const tmpDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe("Phase 2: MathStore caching and invalidation", () => {
	it("returns isolated clones from cache and invalidates on writes", () => {
		const dir = tmpDir("lh-p2-math-");
		const store = createMathStore(dir);
		store.saveGraph({
			format: 1,
			concepts: {
				a: { id: "a", title: "A", kind: "definition", statement: "A.", createdIn: "c1", createdAt: "2026-11-20T00:00:00.000Z", status: "active" },
			},
			edges: [],
		});
		const g1 = store.graph();
		g1.concepts.a!.title = "MUTATED";
		assert.equal(store.graph().concepts.a!.title, "A", "caller mutation must not poison cache");

		store.appendAttempt({
			id: "t1", conceptId: "a", chatId: "c1", at: "2026-11-20T00:00:00.000Z",
			source: "teach", role: "attempt", dimension: "K", outcome: "correct", hints: 0, note: "ok", rating: 3,
		});
		assert.equal(store.attempts().length, 1);
		const list = store.attempts();
		list.pop();
		assert.equal(store.attempts().length, 1, "caller array mutation must not poison cache");
	});
});

describe("Phase 2: FsrsWeightsStore trailing refit queue", () => {
	it("queues a trailing pass when strictly more items arrive mid-fit", async () => {
		const file = path.join(tmpDir("lh-p2-fsrs-"), "fsrs-weights.json");
		const calls: number[] = [];
		let releaseFirst!: () => void;
		const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
		const store = createFsrsWeightsStore(file, {
			fit: async (items) => {
				calls.push(items.length);
				if (calls.length === 1) await gate;
				return { weights: [...FSRS_DEFAULT_WEIGHTS], items: items.length };
			},
		});
		const first = store.refit([[{ rating: 3, deltaT: 0 }, { rating: 3, deltaT: 1 }]]);
		await store.refit([
			[{ rating: 3, deltaT: 0 }, { rating: 3, deltaT: 1 }],
			[{ rating: 3, deltaT: 0 }, { rating: 3, deltaT: 2 }],
		]);
		releaseFirst();
		await first;
		assert.deepEqual(calls, [1, 2]);
	});
});

describe("Phase 2: Book parser, validator, importer, and tools", () => {
	it("numbers unnamed proofs per target and tracks endLine for searchBook", () => {
		const md = [
			'::: theorem {#thm:1.1.1 number="Theorem 1.1.1"}',
			"Line one.",
			"",
			"",
			"Line with needle.",
			":::",
			'::: proof {of="thm:1.1.1"}',
			"First proof of 1.1.1.",
			":::",
			'::: theorem {#thm:1.1.2 number="Theorem 1.1.2"}',
			"Second theorem.",
			":::",
			'::: proof {of="thm:1.1.2"}',
			"First proof of 1.1.2.",
			":::",
			'::: proof {of="thm:1.1.2"}',
			"Second proof of 1.1.2.",
			":::",
		].join("\n");
		const parsed = parseSection("1.1", md);
		assert.deepEqual(parsed.problems, []);
		assert.deepEqual(parsed.items.filter((i) => i.kind === "proof").map((i) => i.id), [
			"proof:1.1.1",
			"proof:1.1.2",
			"proof:1.1.2-2",
		]);
		const pack: BookPack = {
			manifest: { format: 1, id: "bk_test", title: "Test", authors: ["A"], language: "en", toc: [{ id: "1.1", title: "One", file: "sections/1.1.md" }] },
			notation: { conventions: [], symbols: [] },
			sections: new Map([["1.1", md]]),
			checked: new Set(),
		};
		const idx = indexBook(pack);
		const hits = searchBook(pack, idx, "needle");
		assert.equal(hits.length, 1);
		assert.equal(hits[0]!.itemId, "thm:1.1.1");
	});

	it("flags duplicate solutions across separate solution files", () => {
		const manifest: BookManifest = {
			format: 1, id: "bk_test", title: "Test", authors: ["A"], language: "en",
			toc: [{ id: "1.1", title: "One", file: "sections/1.1.md" }],
		};
		const report = validateBook({
			manifest,
			notation: { conventions: [], symbols: [] },
			sections: new Map([["1.1", '::: exercise {#exr:1.1.1 number="1"}\nSolve $x=1$.\n:::']]),
			solutionFiles: new Map([
				["solutions/a.md", '::: solution {of="exr:1.1.1"}\n$x=1$.\n:::'],
				["solutions/b.md", '::: solution {of="exr:1.1.1"}\nAlso $x=1$.\n:::'],
			]),
		});
		assert.ok(report.errors.some((e) => e.includes("duplicate solution of exr:1.1.1")));
	});

	it("excludes beforeStart items from done count in bookSeed", () => {
		const md = [
			'::: definition {#def:1.1.1 number="Definition 1.1.1"}',
			"Def 1.",
			":::",
			'::: theorem {#thm:1.1.2 number="Theorem 1.1.2"}',
			"Thm 2.",
			":::",
		].join("\n");
		const pack: BookPack = {
			manifest: { format: 1, id: "bk_test", title: "Test", authors: ["A"], language: "en", toc: [{ id: "1.1", title: "One", file: "sections/1.1.md" }] },
			notation: { conventions: [], symbols: [] },
			sections: new Map([["1.1", md]]),
			checked: new Set(),
		};
		const idx = indexBook(pack);
		const book: CourseBook = {
			bookId: "bk_test",
			scope: { from: "1.1", to: "1.1" },
			skip: [],
			start: "thm:1.1.2",
			proofMode: "mixed",
			spoilers: "guard",
			bindings: { "def:1.1.1": { conceptId: "c1", relation: "new" }, "thm:1.1.2": { conceptId: "c2", relation: "new" } },
		};
		const seed = bookSeed({ pack, index: idx, book, states: new Map([["c1", "done"], ["c2", "later"]]), taughtHere: new Set() });
		assert.ok(seed.includes("0/1 items done"), `Expected 0/1 items done, got:\n${seed}`);
	});

	it("handles deferred Proof of, clamps sectionPdfPages, adds uses to proofs, and matches Unicode headings", () => {
		const wrapped = wrapItems("1.1", [
			{ text: "Lemma 1.1.1 Base lemma.", printed: 1 },
			{ text: "1.1.2 A remark before deferred proof.", printed: 1 },
			{ text: "Proof of Lemma 1.1.1. Direct check. □", printed: 1 },
		]);
		assert.ok(wrapped.markdown.includes("::: remark {#rem:1.1.2"), "bare remark must not become theorem for a deferred Proof of an earlier lemma");
		assert.ok(wrapped.markdown.includes('of="lem:1.1.1"'));

		const pages = sectionPdfPages(
			{ format: 1, id: "bk_t", title: "T", authors: ["A"], language: "en", pageOffset: -5, toc: [] },
			{ id: "1.1", title: "T", pages: [1, 10] },
			20,
		);
		assert.equal(pages[0], 1, "PDF pages must be clamped >= 1");

		const withUses = addUses(new Map([["1.1", [
			'::: lemma {#lem:1.1.1 number="1.1.1" page=1}',
			"Helper.",
			":::",
			'::: theorem {#thm:1.1.2 number="1.1.2" page=1}',
			"Main.",
			":::",
			'::: proof {#proof:1.1.2 of="thm:1.1.2" page=1}',
			"By 1.1.1 and 1.1.2, done.",
			":::",
		].join("\n")]]));
		const out = withUses.get("1.1")!;
		assert.ok(out.includes('::: proof {#proof:1.1.2 of="thm:1.1.2" page=1 uses="lem:1.1.1"}'), out);

		const draft = draftSection({
			entry: { id: "1.1", title: "Éléments généraux", pages: [1, 1] },
			pages: [{ pdf: 1, printed: 1, markdown: "1.1 Éléments généraux\nBody text." }],
			running: new Set(),
		});
		assert.equal(draft.notes.length, 0);
	});

	it("rejects inverted fromItem/toItem in book_read and deduplicates concepts in book_exercise", async () => {
		const md = [
			'::: definition {#def:1.1.1 number="Definition 1.1.1"}',
			"Def 1.",
			":::",
			'::: theorem {#thm:1.1.2 number="Theorem 1.1.2"}',
			"Thm 2.",
			":::",
			'::: exercise {#exr:1.1.1 number="1"}',
			"Compute.",
			":::",
		].join("\n");
		const pack: BookPack = {
			manifest: { format: 1, id: "bk_test", title: "Test", authors: ["A"], language: "en", toc: [{ id: "1.1", title: "One", file: "sections/1.1.md" }] },
			notation: { conventions: [], symbols: [] },
			sections: new Map([["1.1", md]]),
			checked: new Set(),
		};
		let course: CourseRecord = {
			...emptyCourse({ id: "crs_1", title: "C", nowIso: "2026-11-20T00:00:00.000Z" }),
			sittings: [{ chatId: "chat1", startedAt: "2026-11-20T00:00:00.000Z", goals: [] }],
			book: { bookId: "bk_test", scope: { from: "1.1", to: "1.1" }, skip: [], proofMode: "mixed", spoilers: "guard", bindings: {} },
		};
		const chatStore = {
			getChat: () => ({ id: "chat1", title: "T", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z", messages: [], settings: { courseId: "crs_1" } }),
		} as unknown as ChatStore;
		const courseStore: CourseStore = {
			list: () => [course],
			get: (id) => (id === course.id ? course : null),
			save: (next) => { course = next; },
			delete: () => true,
		};
		const bookStore = { list: () => [], get: (id: string) => (id === "bk_test" ? pack : null) };
		const mathStore = createMathStore(tmpDir("lh-p2-bookmath-"));
		mathStore.saveGraph({
			format: 1,
			concepts: { c1: { id: "c1", title: "C1", kind: "definition", statement: "S.", createdIn: "chat1", createdAt: "2026-11-20T00:00:00.000Z", status: "active" } },
			edges: [],
		});
		const tools = bookTools({ chatId: "chat1", chatStore, courseStore, bookStore, mathStore });
		const readRes = await tools.book_read!.execute("tc1", { section: "1.1", fromItem: "thm:1.1.2", toItem: "def:1.1.1" });
		assert.match(readRes.content[0]!.type === "text" ? readRes.content[0]!.text : "", /comes after/);

		const exRes = await tools.book_exercise!.execute("tc2", {
			exerciseId: "exr:1.1.1", status: "solved",
			grade: { dimension: "S", outcome: "correct", hints: 0, note: "clean", concepts: ["c1", "c1"] },
		});
		assert.equal((exRes.details as { ok?: boolean }).ok, true);
		assert.equal(mathStore.attempts().length, 1, "duplicate grade.concepts must be deduplicated");
	});
});

describe("Phase 2: Course validation, cache parity, and pasted images", () => {
	it("hardens isCourseRecord and matches cached courseViews", () => {
		const valid = emptyCourse({ id: "crs_valid", title: "T", nowIso: "2026-11-20T00:00:00.000Z" });
		assert.equal(isCourseRecord(valid), true);
		assert.equal(isCourseRecord({ ...valid, mapHistory: undefined }), false);
		assert.equal(isCourseRecord({ ...valid, createdAt: 123 }), false);

		const mathStore = createMathStore(tmpDir("lh-p2-cf-"));
		mathStore.saveGraph({
			format: 1,
			concepts: { a: { id: "a", title: "A", kind: "definition", statement: "A.", createdIn: "c1", createdAt: "2026-11-20T00:00:00.000Z", status: "active" } },
			edges: [],
		});
		mathStore.appendAttempt({
			id: "t1", conceptId: "a", chatId: "c1", at: "2026-11-20T00:00:00.000Z",
			source: "teach", role: "attempt", dimension: "K", outcome: "correct", hints: 0, note: "ok", rating: 3,
		});
		const course: CourseRecord = { ...valid, map: { nodes: [{ id: "a", title: "A", summary: "A" }], edges: [], version: 1 } };
		const ports = {
			chatStore: {} as ChatStore,
			courseStore: {} as CourseStore,
			mathStore,
			now: () => Date.parse("2026-11-21T00:00:00.000Z"),
		};
		const uncached = courseViews(ports, course);
		const cache = buildCourseFactsCache(ports);
		const cached = courseViews(ports, course, { cache });
		assert.deepEqual(cached, uncached);
	});

	it("rejects unsafe extensions in savePastedImage", () => {
		assert.throws(() => savePastedImage(new Uint8Array([1, 2, 3]), "../evil" as "png", tmpDir("lh-p2-img-")), /Unsupported pasted image extension/);
	});
});
