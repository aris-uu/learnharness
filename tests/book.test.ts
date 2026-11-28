/**
 * Book packs and book courses (docs/book-courses-plan.md, docs/book-pack-format.md):
 * the section parser and validator, the spine and its map, the seed, set_goals
 * warnings, plan_init's book branch, and the course operations around them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { indexBook, latexSpans, parseSection, validateBook, type BookPack, type BookStore } from "../src/core/book.ts";
import { bookDoctrine, bookGoalWarnings, bookPosition, bookSeed, bookSpine, newCourseBook, scopeLeaves, spineMap, type CourseBook } from "../src/core/book-course.ts";
import { createBookCourse, handoffTextFor, joinCourse, seedForChat, type CoursePorts } from "../src/core/course-ops.ts";
import { emptyCourse, upsertSitting, type CourseRecord, type CourseStore } from "../src/core/course.ts";
import { BOOK_HANDOFF_TEXT, COURSE_CONTINUATION_HANDOFF_TEXT } from "../src/core/contracts/chat.ts";
import { readBookDir } from "../src/store/books.ts";
import { planTools } from "../src/agent/tools/plan.ts";
import { bookTools } from "../src/agent/tools/book.ts";
import { attempt, concept, graphOf, memoryMathStore } from "./math-store-fixture.ts";

const NOW = "2026-11-27T10:00:00.000Z";
const FIXTURE = path.join(import.meta.dirname, "fixtures", "book-pack");

function fixturePack(): BookPack {
	const read = readBookDir(FIXTURE);
	assert.deepEqual(read.problems, []);
	return { manifest: read.manifest as BookPack["manifest"], notation: read.notation as BookPack["notation"], sections: read.sections, checked: new Set(["def:1.1.1"]) };
}
const pack = fixturePack();
const index = indexBook(pack);
const books: BookStore = { list: () => [{ id: pack.manifest.id, title: pack.manifest.title, authors: pack.manifest.authors, sections: pack.sections.size }], get: (id) => (id === pack.manifest.id ? pack : null) };

function memoryCourses(): CourseStore {
	const byId = new Map<string, CourseRecord>();
	return {
		list: () => [...byId.values()].map((c) => structuredClone(c)),
		get: (id) => (byId.has(id) ? structuredClone(byId.get(id)!) : null),
		save: (course) => { byId.set(course.id, structuredClone(course)); },
		delete: (id) => byId.delete(id),
	};
}
function fakeChats(chats: any[]) {
	const byId = new Map(chats.map((c) => [c.id, c]));
	return {
		getChat: (id: string) => byId.get(id) ?? null,
		listChats: () => [...byId.values()],
		saveSettings: (id: string, settings: unknown) => { byId.get(id)!.settings = settings; },
		saveTree: (id: string, tree: unknown) => { byId.get(id)!.tree = tree; },
	} as any;
}
const chat = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, createdAt: NOW, messages: [], settings: { timeboxMin: 60, profile: "math" }, ...extra });

function bookCourseFixture(options: { attempts?: ReturnType<typeof attempt>[]; existing?: string[]; book?: Partial<CourseBook> } = {}) {
	const chatStore = fakeChats([chat("c1")]);
	const ports: CoursePorts & { mathStore: ReturnType<typeof memoryMathStore> } = {
		chatStore,
		courseStore: memoryCourses(),
		bookStore: books,
		mathStore: memoryMathStore({ graph: graphOf((options.existing ?? []).map((id) => concept(id))), attempts: options.attempts ?? [] }),
		now: () => Date.parse(NOW),
	};
	const made = createBookCourse(ports, { bookId: pack.manifest.id, from: "1", to: "1" });
	assert.ok(!("error" in made));
	if (options.book) ports.courseStore.save({ ...made, book: { ...made.book!, ...options.book } });
	joinCourse(ports, "c1", made.id);
	return { ports, courseId: made.id };
}
const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("");

// ─── The pack ────────────────────────────────────────────────────────────────

test("parseSection: fenced items with ids, numbers, pages, uses; proofs get an id from `of`", () => {
	const { items, problems } = parseSection("1.1", pack.sections.get("1.1")!);
	assert.deepEqual(problems, []);
	assert.deepEqual(items.map((i) => i.id), ["def:1.1.1", "ex-in-text:1.1.a", "lem:1.1.2", "proof:1.1.2", "exr:1.1.1", "exr:1.1.2"]);
	const lemma = items.find((i) => i.id === "lem:1.1.2")!;
	assert.equal(lemma.number, "Lemma 1.1.2");
	assert.equal(lemma.page, 4);
	assert.deepEqual(lemma.uses, ["def:1.1.1"]);
	assert.equal(items.find((i) => i.kind === "proof")!.of, "lem:1.1.2");
	assert.match(items[0]!.text, /^A \*metric\* on a set/);
});

test("parseSection: an unclosed block, a nested block and a missing id are problems", () => {
	const broken = "::: definition {#def:1 page=1}\nA\n::: theorem {#thm:2}\nB\n:::\n::: remark {page=3}\nC\n:::\n::: lemma {#lem:4}\nD";
	const { problems } = parseSection("x", broken);
	assert.ok(problems.some((p) => p.includes("opens inside")));
	assert.ok(problems.some((p) => p.includes("has no id")));
	assert.ok(problems.some((p) => p.includes("never closed")));
});

test("validateBook: the fixture pack is clean", () => {
	const read = readBookDir(FIXTURE);
	const report = validateBook({ manifest: read.manifest, notation: read.notation, sections: read.sections, files: read.files }, { checkLatex: () => null });
	assert.deepEqual(report.errors, []);
	assert.deepEqual(report.warnings, []);
	assert.equal(report.stats.items, 13);
});

test("validateBook: dangling uses are errors; numbering jumps, stray references, bad pages and LaTeX are warnings", () => {
	const sections = new Map(pack.sections);
	sections.set("1.2", sections.get("1.2")!
		.replace('uses="def:1.2.1"}', 'uses="def:9.9.9"}')
		.replace('number="Theorem 1.2.3" page=12', 'number="Theorem 1.2.5" page=99')
		.replace("Every open ball is an open set.", "Every open ball is an open set, by Lemma 7.7. $\\frac{1}{$"));
	const report = validateBook({ manifest: pack.manifest, notation: pack.notation, sections }, { checkLatex: (tex) => (tex.includes("\\frac{1}{") && !tex.includes("}{1}") ? "unbalanced" : null) });
	assert.ok(report.errors.some((e) => e.includes("def:9.9.9")));
	assert.ok(report.warnings.some((w) => w.includes("numbering jumps")));
	assert.ok(report.warnings.some((w) => w.includes("Lemma 7.7")));
	assert.ok(report.warnings.some((w) => w.includes("page 99")));
	assert.ok(report.warnings.some((w) => w.includes("LaTeX does not parse")));
});

test("validateBook: a section without its file is a warning (packs are imported chapter by chapter)", () => {
	const sections = new Map(pack.sections);
	sections.delete("2.1");
	const report = validateBook({ manifest: pack.manifest, notation: pack.notation, sections });
	assert.deepEqual(report.errors, []);
	assert.ok(report.warnings.some((w) => w.includes("not transcribed yet") && w.includes("2.1")));
	assert.equal(report.stats.transcribed, 2);
});

test("validateBook: number-first labels (\"1.1.1 Definition\") match in-text references; axiom is a concept kind", () => {
	const sections = new Map(pack.sections);
	sections.set("1.1", sections.get("1.1")!.replace('number="Definition 1.1.1"', 'number="1.1.1 Definition"').replace("::: example {#ex-in-text:1.1.a page=3}", "::: axiom {#ax:1.1.9 number=\"1.1.9 Axiom\" page=3}"));
	sections.set("1.2", sections.get("1.2")!.replace("Every open ball is an open set.", "Every open ball is an open set (see Definition 1.1.1)."));
	const report = validateBook({ manifest: pack.manifest, notation: pack.notation, sections });
	assert.deepEqual(report.errors, []);
	assert.ok(!report.warnings.some((w) => w.includes("Definition 1.1.1")), report.warnings.join("\n"));
	assert.equal(report.stats.byKind.axiom, 1);
});

test("latexSpans: inline and display, escaped dollars are text", () => {
	assert.deepEqual(latexSpans("costs \\$5, $x^2$ and $$\\int f$$").map((s) => [s.tex, s.display]), [["x^2", false], ["\\int f", true]]);
});

// ─── The spine ───────────────────────────────────────────────────────────────

test("scope and spine: concept items only, in book order; examples, exercises and proofs stay out", () => {
	const book = newCourseBook(pack, { from: "1", to: "1" }) as CourseBook;
	assert.deepEqual(scopeLeaves(pack.manifest.toc, book.scope).map((l) => l.id), ["1.1", "1.2"]);
	assert.deepEqual(bookSpine(pack, index, book).map((s) => s.item.id), ["def:1.1.1", "lem:1.1.2", "def:1.2.1", "def:1.2.2", "thm:1.2.3"]);
	assert.ok("error" in newCourseBook(pack, { from: "2", to: "1" }));
});

test("spineMap: bound items become nodes; uses become edges, followed through unbound items", () => {
	const book: CourseBook = {
		...(newCourseBook(pack, {}) as CourseBook),
		bindings: { "def:1.1.1": { conceptId: "metric-def", relation: "new" }, "thm:1.2.3": { conceptId: "balls-are-open", relation: "new" } },
	};
	const map = spineMap(index, bookSpine(pack, index, book));
	assert.deepEqual(map.nodes.map((n) => [n.id, n.origin]), [["metric-def", "book"], ["balls-are-open", "book"]]);
	// thm:1.2.3 uses def:1.2.2 → def:1.2.1 → def:1.1.1 (unbound in between) and lem:1.1.2 → def:1.1.1.
	assert.deepEqual(map.edges, [{ from: "metric-def", to: "balls-are-open" }]);
});

test("bookPosition: after the last item taught in the course; next skips skipped items", () => {
	const book: CourseBook = { ...(newCourseBook(pack, {}) as CourseBook), skip: ["def:1.2.1"], bindings: { "lem:1.1.2": { conceptId: "lip", relation: "new" } } };
	const pos = bookPosition(bookSpine(pack, index, book), new Set(["lip"]));
	assert.equal(pos.after?.item.id, "lem:1.1.2");
	assert.equal(pos.next?.item.id, "def:1.2.2");
});

test("bookSeed: conventions, notation reached so far with its banned forms, and the spine with the next item", () => {
	const book: CourseBook = { ...(newCourseBook(pack, {}) as CourseBook), bindings: { "def:1.1.1": { conceptId: "metric-def", relation: "new" }, "lem:1.1.2": { conceptId: "lip", relation: "new" } } };
	const seed = bookSeed({ pack, index, book, states: new Map([["metric-def", "done"]]), taughtHere: new Set(["metric-def", "lip"]) });
	assert.match(seed, /A Fixture Book on Metric Spaces/);
	assert.match(seed, /The book assumes:\*\* Basic set theory/);
	assert.match(seed, /✓ `def:1\.1\.1` Definition 1\.1\.1 \(metric\)/);
	assert.match(seed, /`def:1\.2\.1` .*← NEXT/);
	// B(x, r) is introduced at def:1.2.1, the next item: shown, with its banned forms.
	assert.match(seed, /`B\(x, r\)`.*never `B_r\(x\)`/);
	assert.match(seed, /lem:1\.1\.2.*unverified/);
	assert.match(seed, /exercises 1, 2/);
});

test("bookGoalWarnings: skipping earlier items and oversized slices are flagged", () => {
	const book: CourseBook = { ...(newCourseBook(pack, {}) as CourseBook), bindings: { "def:1.1.1": { conceptId: "metric-def", relation: "new" }, "thm:1.2.3": { conceptId: "balls-are-open", relation: "new" } } };
	const warnings = bookGoalWarnings({ pack, index, book, goalNodeIds: ["balls-are-open"], states: new Map(), budgetMin: 5 });
	assert.ok(warnings.some((w) => w.includes("skip") && w.includes("def:1.1.1")));
	assert.ok(warnings.some((w) => w.includes("5-minute")));
	// The jump names what the goal builds on through uses: def:1.2.2 → def:1.2.1 → def:1.1.1, and lem:1.1.2.
	const depends = warnings.find((w) => w.includes("depend on"));
	assert.ok(depends && ["def:1.2.2", "def:1.2.1", "def:1.1.1", "lem:1.1.2"].every((id) => depends.includes(id)), depends);
	assert.deepEqual(bookGoalWarnings({ pack, index, book, goalNodeIds: ["metric-def"], states: new Map(), budgetMin: 60 }), []);
});

test("bookDoctrine: order, verbatim quotes, notation, spoiler guard, detours; start and recap clauses by state", () => {
	const first = bookDoctrine({ continuation: false, proofMode: "mixed", spoilers: "guard", started: false });
	for (const phrase of ["The book sets the order", "book_item", "No spoilers", "Detour (not in the book):", "book_start"]) assert.ok(first.includes(phrase), phrase);
	assert.ok(!first.includes("recap, don't re-place"));
	const later = bookDoctrine({ continuation: true, proofMode: "read", spoilers: "off", started: true });
	assert.ok(later.includes("recap, don't re-place") && later.includes("Spoiler guard off") && !later.includes("book_start`. Items before"));
});

// ─── Course operations ───────────────────────────────────────────────────────

test("createBookCourse + joinCourse: a course with no sittings; the first chat joins it directly", () => {
	const { ports, courseId } = bookCourseFixture();
	const course = ports.courseStore.get(courseId)!;
	assert.equal(course.title, pack.manifest.title);
	assert.equal(course.book?.proofMode, "mixed");
	assert.deepEqual(course.sittings.map((s) => s.chatId), ["c1"]);
	assert.equal((ports.chatStore as any).getChat("c1").settings.courseId, courseId);
	assert.ok("error" in createBookCourse(ports, { bookId: "bk_missing" }));
});

test("seedForChat in a book course: the spine replaces the map, and the book doctrine inputs come back", () => {
	const { ports } = bookCourseFixture();
	const seeded = seedForChat(ports, "c1")!;
	assert.match(seeded.seed, /# Book: A Fixture Book/);
	assert.match(seeded.seed, /follows a book/);
	assert.ok(!seeded.seed.includes("## Course map"));
	assert.deepEqual(seeded.book, { proofMode: "mixed", spoilers: "guard", started: false });
});

test("handoffTextFor: book courses get the book wake, continuations the keep-the-map wake, others the default", () => {
	const { ports } = bookCourseFixture();
	assert.equal(handoffTextFor(ports, "c1"), BOOK_HANDOFF_TEXT);
	const plain = { chatStore: fakeChats([chat("a"), chat("b")]), courseStore: memoryCourses() };
	let course = emptyCourse({ title: "PDE", nowIso: NOW });
	course = upsertSitting(course, { chatId: "a", startedAt: "2026-11-20T00:00:00.000Z", goals: [] }, NOW);
	course = upsertSitting(course, { chatId: "b", startedAt: "2026-11-21T00:00:00.000Z", goals: [] }, NOW);
	plain.courseStore.save(course);
	assert.equal(handoffTextFor(plain, "a"), undefined);
	assert.equal(handoffTextFor(plain, "b"), COURSE_CONTINUATION_HANDOFF_TEXT);
	assert.equal(handoffTextFor(plain, "zzz"), undefined);
});

// ─── Tools ───────────────────────────────────────────────────────────────────

test("plan_init in a book course: bookItems build the map from the spine; new concepts take the book's statement", async () => {
	const { ports, courseId } = bookCourseFixture();
	const tools = planTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, mathStore: ports.mathStore, bookStore: books }, { mathMode: true });
	const res = await tools.plan_init!.execute("t1", {
		bookItems: [{ itemId: "def:1.1.1", conceptId: "metric-space-metric" }, { itemId: "lem:1.1.2", conceptId: "reverse-triangle-metric" }],
		mermaid: "graph TD\n  abs-value-review[Absolute value review] --> metric-space-metric\n",
		concepts: [{ id: "abs-value-review", kind: "fact", statement: "|a - b| is the distance between a and b on the real line; |a + b| <= |a| + |b|." }],
	});
	assert.equal((res.details as { ok?: boolean }).ok, true, textOf(res as any));
	const tree = (ports.chatStore as any).getChat("c1").tree;
	assert.deepEqual(tree.nodes.map((n: { id: string; origin?: string }) => [n.id, n.origin]), [["metric-space-metric", "book"], ["reverse-triangle-metric", "book"], ["abs-value-review", "detour"]]);
	assert.ok(tree.edges.some((e: { from: string; to: string }) => e.from === "metric-space-metric" && e.to === "reverse-triangle-metric"));
	const created = ports.mathStore.graph().concepts["metric-space-metric"]!;
	assert.equal(created.kind, "definition");
	assert.match(created.statement, /^A \*metric\* on a set/);
	const course = ports.courseStore.get(courseId)!;
	assert.deepEqual(course.book!.bindings["lem:1.1.2"], { conceptId: "reverse-triangle-metric", relation: "new" });
	assert.equal(course.map.nodes.length, 3);
});

test("plan_init in a book course: reusing an existing concept needs relation same and the learner's confirmation; then the book wording is its rendering", async () => {
	const { ports, courseId } = bookCourseFixture({ existing: ["metric-def"] });
	const tools = planTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, mathStore: ports.mathStore, bookStore: books }, { mathMode: true });
	const refused = await tools.plan_init!.execute("t1", { bookItems: [{ itemId: "def:1.1.1", conceptId: "metric-def" }] });
	assert.match(textOf(refused as any), /already exists/);
	const unconfirmed = await tools.plan_init!.execute("t2", { bookItems: [{ itemId: "def:1.1.1", conceptId: "metric-def", relation: "same" }] });
	assert.match(textOf(unconfirmed as any), /confirmation/);
	const ok = await tools.plan_init!.execute("t3", { bookItems: [{ itemId: "def:1.1.1", conceptId: "metric-def", relation: "same", learnerConfirmed: true }] });
	assert.equal((ok.details as { ok?: boolean }).ok, true, textOf(ok as any));
	const rendering = ports.mathStore.graph().concepts["metric-def"]!.renderings?.[pack.manifest.id];
	assert.equal(rendering?.itemId, "def:1.1.1");
	assert.equal(ports.courseStore.get(courseId)!.book!.bindings["def:1.1.1"]!.relation, "same");
	const rebind = await tools.plan_init!.execute("t4", { bookItems: [{ itemId: "def:1.1.1", conceptId: "other-id" }] });
	assert.match(textOf(rebind as any), /permanent/);
});

test("plan_init in a book course: a variant gets its own id and is linked as confusable; non-concept items are refused", async () => {
	const { ports } = bookCourseFixture({ existing: ["open-set-topology"] });
	const tools = planTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, mathStore: ports.mathStore, bookStore: books }, { mathMode: true });
	const example = await tools.plan_init!.execute("t1", { bookItems: [{ itemId: "ex-in-text:1.1.a", conceptId: "abs-metric-example" }] });
	assert.match(textOf(example as any), /only definitions/);
	const ok = await tools.plan_init!.execute("t2", { bookItems: [{ itemId: "def:1.2.2", conceptId: "open-set-metric", variantOf: "open-set-topology" }] });
	assert.equal((ok.details as { ok?: boolean }).ok, true, textOf(ok as any));
	const g = ports.mathStore.graph().concepts;
	assert.deepEqual(g["open-set-metric"]!.confusableWith, ["open-set-topology"]);
	assert.deepEqual(g["open-set-topology"]!.confusableWith, ["open-set-metric"]);
});

test("book tools: item verbatim with its proof and binding, section ranges, search, start and skip", async () => {
	const { ports, courseId } = bookCourseFixture();
	const tools = bookTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, bookStore: books, mathStore: ports.mathStore });
	const item = textOf(await tools.book_item!.execute("t", { itemId: "lem:1.1.2" }) as any);
	assert.match(item, /\*\*Lemma 1\.1\.2 · p\. 4 · unverified transcription\*\*/);
	assert.match(item, /Proof: `proof:1\.1\.2`/);
	const range = textOf(await tools.book_read!.execute("t", { section: "1.1", fromItem: "lem:1.1.2", toItem: "lem:1.1.2" }) as any);
	assert.match(range, /^::: lemma/);
	assert.ok(!range.includes("definition {#def:1.1.1") && !range.includes("exr:1.1.1"));
	assert.match(textOf(await tools.book_search!.execute("t", { query: "open ball" }) as any), /§1\.2 `def:1\.2\.1`/);
	assert.match(textOf(await tools.book_toc!.execute("t", {}) as any), /`2\.1` .*out of scope/);
	await tools.book_start!.execute("t", { itemId: "1.2", learnerChose: true });
	assert.equal(ports.courseStore.get(courseId)!.book!.start, "def:1.2.1");
	assert.match(textOf(await tools.book_start!.execute("t", { itemId: "def:2.1.1", learnerChose: true }) as any), /outside this course's scope/);
	await tools.book_skip!.execute("t", { ids: ["thm:1.2.3"], learnerAgreed: true });
	assert.deepEqual(ports.courseStore.get(courseId)!.book!.skip, ["thm:1.2.3"]);
	assert.equal(seedForChat(ports, "c1")!.book!.started, true);
});

test("set_goals in a book course: book-order and time warnings ride the result", async () => {
	const { ports } = bookCourseFixture({ attempts: [] });
	const plan = planTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, mathStore: ports.mathStore, bookStore: books }, { mathMode: true });
	await plan.plan_init!.execute("p", { bookItems: [{ itemId: "def:1.1.1", conceptId: "metric-space-metric" }, { itemId: "thm:1.2.3", conceptId: "balls-are-open-metric" }] });
	const { timeboxTools } = await import("../src/agent/tools/timebox.ts");
	const tb = timeboxTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, mathStore: ports.mathStore, bookStore: books });
	const res = await tb.set_goals!.execute("g", { goals: [{ id: "g1", text: "Theorem 1.2.3", nodeIds: ["balls-are-open-metric"] }] });
	assert.match(textOf(res as any), /skip .*earlier item/);
});
