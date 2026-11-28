/**
 * Book courses, phases 2 and 4 (docs/book-courses-plan.md §6, §7): solutions
 * files, the learner's review marks, the page tool, book exercises and their
 * evidence, and book practice sessions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { indexBook, parseSolutions, validateBook, type BookPack, type BookStore } from "../src/core/book.ts";
import { bookPracticeDoctrine, bookPracticeSeed, bookSeed, newCourseBook, type CourseBook } from "../src/core/book-course.ts";
import { bookPracticeFor, bookPracticeProblems, createBookCourse, joinCourse, type CoursePorts } from "../src/core/course-ops.ts";
import type { CourseRecord, CourseStore } from "../src/core/course.ts";
import { createBookStore, readBookDir } from "../src/store/books.ts";
import { bookTools, exerciseConcepts } from "../src/agent/tools/book.ts";
import { practiceTools } from "../src/agent/tools/practice.ts";
import { concept, graphOf, memoryMathStore } from "./math-store-fixture.ts";

const NOW = "2026-11-28T10:00:00.000Z";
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
const chat = (id: string) => ({ id, title: id, createdAt: NOW, messages: [], settings: { timeboxMin: 60, profile: "math" } });

function courseFixture(options: { existing?: string[]; book?: Partial<CourseBook>; bookStore?: BookStore } = {}) {
	const chatStore = fakeChats([chat("c1")]);
	const ports: CoursePorts & { mathStore: ReturnType<typeof memoryMathStore> } = {
		chatStore,
		courseStore: memoryCourses(),
		bookStore: options.bookStore ?? books,
		mathStore: memoryMathStore({ graph: graphOf((options.existing ?? []).map((id) => concept(id))) }),
		now: () => Date.parse(NOW),
	};
	const made = createBookCourse(ports, { bookId: pack.manifest.id, from: "1", to: "1" });
	assert.ok(!("error" in made));
	if (options.book) ports.courseStore.save({ ...made, book: { ...made.book!, ...options.book } });
	joinCourse(ports, "c1", made.id);
	return { ports, courseId: made.id };
}
const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("");

test("parseSolutions and validateBook: solutions name exercises; anything else is an error", () => {
	const ok = parseSolutions("solutions/1.1.md", "::: solution {of=\"exr:1.1.1\"}\nBy the axioms.\n:::\n");
	assert.deepEqual([...ok.solutions.keys()], ["exr:1.1.1"]);
	assert.match(parseSolutions("s.md", "::: theorem {#thm:1}\nx\n:::\n").problems[0]!, /only solution blocks/);
	assert.match(parseSolutions("s.md", "::: solution\nx\n:::\n").problems[0]!, /needs of=/);
	const read = readBookDir(FIXTURE);
	assert.equal(read.solutionFiles.size, 1);
	const clean = validateBook({ manifest: read.manifest, notation: read.notation, sections: read.sections, solutionFiles: read.solutionFiles });
	assert.deepEqual(clean.errors, []);
	assert.equal(clean.stats.solutions, 1);
	const bad = validateBook({ manifest: read.manifest, notation: read.notation, sections: read.sections, solutionFiles: new Map([["solutions/x.md", "::: solution {of=\"def:1.1.1\"}\nx\n:::\n::: solution {of=\"exr:9.9.9\"}\ny\n:::\n"]]) });
	assert.ok(bad.errors.some((e) => /def:1\.1\.1, which is a definition/.test(e)), bad.errors.join("\n"));
	assert.ok(bad.errors.some((e) => /exr:9\.9\.9", which is no item/.test(e)), bad.errors.join("\n"));
});

test("book store: solutions and the PDF path load with the pack; setChecked writes review.json and the next read sees it", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-books-"));
	try {
		const dir = path.join(root, "bk_fixture-metric");
		fs.cpSync(FIXTURE, dir, { recursive: true });
		const store = createBookStore(root);
		const first = store.get("bk_fixture-metric")!;
		assert.equal(first.solutions?.get("exr:1.1.1")?.startsWith("Check the three axioms"), true);
		assert.equal(first.pdfPath, undefined);
		fs.writeFileSync(path.join(dir, "source.pdf"), "%PDF-1.4\n");
		store.setChecked("bk_fixture-metric", ["def:1.1.1", "lem:1.1.2"], true);
		const second = store.get("bk_fixture-metric")!;
		assert.equal(second.pdfPath, path.join(dir, "source.pdf"));
		assert.deepEqual([...second.checked].sort(), ["def:1.1.1", "lem:1.1.2"]);
		store.setChecked("bk_fixture-metric", ["def:1.1.1"], false);
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "review.json"), "utf-8")), { checked: ["lem:1.1.2"] });
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("book_item gives the book-block fence; book_page without a PDF says how to add one", async () => {
	const { ports } = courseFixture();
	const tools = bookTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, bookStore: books, mathStore: ports.mathStore });
	assert.match(textOf(await tools.book_item!.execute("t", { itemId: "def:1.1.1" }) as any), /```book\nbk_fixture-metric\/def:1\.1\.1\n```/);
	assert.match(textOf(await tools.book_page!.execute("t", { page: 4 }) as any), /no PDF: set \\?"pdf\\?"/);
});

test("book_exercise: statuses and parts accumulate; a grade writes evidence on the bound concepts the exercise uses; book_solution", async () => {
	const withSolutions: BookStore = { list: books.list, get: (id) => (id === pack.manifest.id ? { ...pack, solutions: new Map([["exr:1.1.1", "By the axioms."]]) } : null) };
	const { ports, courseId } = courseFixture({ existing: ["metric-space-metric"], bookStore: withSolutions, book: { bindings: { "def:1.1.1": { conceptId: "metric-space-metric", relation: "same" } } } });
	const tools = bookTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, bookStore: withSolutions, mathStore: ports.mathStore });
	const first = await tools.book_exercise!.execute("e1", { exerciseId: "exr:1.1.1", status: "attempted", parts: ["a"] });
	assert.equal((first.details as { ok?: boolean }).ok, true, textOf(first as any));
	assert.equal(ports.mathStore.appended.length, 0);
	const second = await tools.book_exercise!.execute("e2", { exerciseId: "exr:1.1.1", status: "solved", parts: ["b"], grade: { dimension: "P", outcome: "correct", hints: 0, note: "clean proof" } });
	assert.deepEqual((second.details as { evidenceOn?: string[] }).evidenceOn, ["metric-space-metric"], textOf(second as any));
	const record = ports.courseStore.get(courseId)!.book!.exercises!["exr:1.1.1"]!;
	assert.equal(record.status, "solved");
	assert.deepEqual(record.parts, ["a", "b"]);
	const evidence = ports.mathStore.appended[0]!;
	assert.equal(evidence.conceptId, "metric-space-metric");
	assert.equal(evidence.dimension, "P");
	assert.match(evidence.note, /Exercise 1 \(exr:1\.1\.1\)/);
	assert.match(textOf(await tools.book_exercise!.execute("e3", { exerciseId: "def:1.1.1", status: "solved" }) as any), /not an exercise/);
	assert.match(textOf(await tools.book_solution!.execute("s", { exerciseId: "exr:1.1.1" }) as any), /By the axioms\./);
	assert.match(textOf(await tools.book_solution!.execute("s", { exerciseId: "exr:1.1.2" }) as any), /no solution for Exercise 2/);
});

test("exerciseConcepts: uses lead to bound concepts through unbound items; no uses means no concepts", () => {
	const book: CourseBook = { ...(newCourseBook(pack, {}) as CourseBook), bindings: { "def:1.1.1": { conceptId: "metric", relation: "new" } } };
	assert.deepEqual(exerciseConcepts(index, book, index.byId.get("exr:1.1.2")!), ["metric"]);
	assert.deepEqual(exerciseConcepts(index, book, { ...index.byId.get("exr:1.1.2")!, uses: [] }), []);
});

test("book_exercise: an exercise with no uses needs grade.concepts, and credits only those", async () => {
	const noUses: BookStore = { list: books.list, get: (id) => {
		if (id !== pack.manifest.id) return null;
		const sections = new Map([...pack.sections].map(([file, text]) => [file, text.replace(/(::: exercise \{[^}]*?) uses="[^"]*"/g, "$1")] as const));
		return { ...pack, sections };
	} };
	const { ports } = courseFixture({ existing: ["metric-space-metric", "other-concept"], bookStore: noUses, book: { bindings: { "def:1.1.1": { conceptId: "metric-space-metric", relation: "same" }, "lem:1.1.2": { conceptId: "other-concept", relation: "same" } } } });
	const tools = bookTools({ chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, bookStore: noUses, mathStore: ports.mathStore });
	const grade = { dimension: "S" as const, outcome: "correct" as const, hints: 0, note: "fine" };
	const refused = await tools.book_exercise!.execute("e1", { exerciseId: "exr:1.1.1", status: "solved", grade });
	assert.match(textOf(refused as any), /needs grade\.concepts/);
	assert.equal(ports.mathStore.appended.length, 0);
	const ok = await tools.book_exercise!.execute("e2", { exerciseId: "exr:1.1.1", status: "solved", grade: { ...grade, concepts: ["other-concept"] } });
	assert.deepEqual((ok.details as { evidenceOn?: string[] }).evidenceOn, ["other-concept"], textOf(ok as any));
	assert.deepEqual(ports.mathStore.appended.map((a) => a.conceptId), ["other-concept"]);
});

test("book practice: the seed lists the sections' exercises with status and uses; the practice agent gets the book tools", () => {
	const book: CourseBook = { ...(newCourseBook(pack, {}) as CourseBook), bindings: { "def:1.1.1": { conceptId: "metric", relation: "new" } }, exercises: { "exr:1.1.1": { status: "solved", at: NOW } } };
	const seed = bookPracticeSeed({ pack, index, book, sections: ["1.1"] });
	assert.match(seed, /`exr:1\.1\.1` Exercise 1 p\. 7 · solved/);
	assert.match(seed, /`exr:1\.1\.2` Exercise 2 .*not tried.*uses `lem:1\.1\.2`/);
	assert.match(seed, /1 solved, 0 attempted/);
	assert.match(bookPracticeDoctrine({ hasSolutions: false }), /No solution manual/);
	const { ports, courseId } = courseFixture();
	(ports.chatStore as any).getChat("c1").settings = { bookPractice: { courseId, sections: ["1.1"] } };
	const tools = practiceTools({ chatId: "c1", chatStore: ports.chatStore, book: { chatId: "c1", chatStore: ports.chatStore, courseStore: ports.courseStore, bookStore: books, mathStore: ports.mathStore } });
	assert.ok(tools.book_exercise && tools.book_item && tools.book_solution);
	assert.ok(!tools.book_start && !tools.book_skip);
});

test("course-ops: bookPracticeProblems checks the course and scope; bookPracticeFor seeds a practice chat", () => {
	const { ports, courseId } = courseFixture();
	assert.equal(bookPracticeProblems(ports, { courseId, sections: ["1.1"] }), null);
	assert.match(bookPracticeProblems(ports, { courseId, sections: ["2.1"] })!, /Not sections in this course's scope: 2\.1/);
	assert.match(bookPracticeProblems(ports, { courseId: "crs_missing", sections: ["1.1"] })!, /No book course/);
	(ports.chatStore as any).getChat("c1").settings = { bookPractice: { courseId, sections: ["1.1"] } };
	const seeded = bookPracticeFor(ports, "c1")!;
	assert.match(seeded.seed, /# Book practice: A Fixture Book/);
	assert.match(seeded.doctrine, /book's exercises, in order/);
});

test("the sitting seed shows exercise marks", () => {
	const book: CourseBook = { ...(newCourseBook(pack, {}) as CourseBook), exercises: { "exr:1.1.1": { status: "solved", at: NOW }, "exr:1.1.2": { status: "attempted", parts: ["a"], at: NOW } } };
	const seed = bookSeed({ pack, index, book, states: new Map(), taughtHere: new Set() });
	assert.match(seed, /exercises 1✓, 2…\(a\)/);
});
