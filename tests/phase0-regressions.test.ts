import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { derivePlanStatuses, derivePlanStatusesLh, type PlanTree } from "../src/core/contracts/plan.ts";
import { nodeStatus, type MathEvidence, type MathOutcome } from "../src/core/math-evidence.ts";
import {
	CONCEPT_ID_PATTERN,
	isConceptGraph,
	mergeInGraph,
	sanitizeChecks,
	type Attempt,
} from "../src/core/math-concepts.ts";
import { nodeIdsOfChat, rewriteChat, rewriteTree } from "../src/core/concept-rewrite.ts";
import { createMathStore } from "../src/store/math.ts";
import { createTeacherTools } from "../src/agent/tools.ts";
import { establishedGlobally, updateConceptTool } from "../src/agent/tools/math.ts";
import { planConcepts } from "../src/agent/tools/plan.ts";
import { startCourseSitting, ungroupChat, type CoursePorts } from "../src/core/course-ops.ts";
import { emptyCourse, type CourseRecord } from "../src/core/course.ts";
import { notationProblems } from "../src/core/book.ts";
import { snapshotItem, memoryItems } from "../src/core/memory/items.ts";
import { attempt, concept, graphOf, memoryMathStore } from "./math-store-fixture.ts";

let seq = 0;
const ev = (nodeId: string, dimension: MathEvidence["dimension"], outcome: MathOutcome, hints = 0): MathEvidence =>
	({ id: `ev_${seq++}`, nodeId, dimension, outcome, hints, note: "n" });

describe("Phase 0: concepts.json protection", () => {
	it("sanitizes checks keys and rejects invalid graphs in saveGraph", (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p0-math-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const store = createMathStore(dir);

		assert.deepEqual(sanitizeChecks({ K: " state it ", bogus: "nope", U: "   ", P: "prove" }), { K: "state it", P: "prove" });
		assert.equal(sanitizeChecks(["K"]), undefined);

		const tree: PlanTree = { version: 1, nodes: [{ id: "group-homomorphism", title: "Group hom" }], edges: [] };
		const planned = planConcepts(store, tree, [{
			id: "group-homomorphism",
			kind: "definition",
			statement: "A map preserving the group operation.",
			checks: { K: "state it", recall: "bad key" } as never,
		}], "chat_1");
		assert.deepEqual(planned.problems, []);
		planned.commit();
		assert.deepEqual(store.graph().concepts["group-homomorphism"]?.checks, { K: "state it" });

		// saveGraph refuses corrupted graphs before they reach disk
		assert.throws(() => store.saveGraph({
			...store.graph(),
			concepts: {
				"group-homomorphism": {
					...store.graph().concepts["group-homomorphism"]!,
					checks: { badKey: "x" } as never,
				},
			},
		}), /invalid concept graph/);

		// isConcept handles checks: null and array concepts without throwing
		assert.equal(isConceptGraph({ format: 1, concepts: [], edges: [] }), false);
		assert.equal(isConceptGraph({
			format: 1,
			concepts: {
				"group-homomorphism": {
					...store.graph().concepts["group-homomorphism"]!,
					checks: null,
				},
			},
			edges: [],
		}), false);

		// CONCEPT_ID_PATTERN matches mermaid SLUG_RE (forbids trailing hyphen and double hyphen)
		assert.equal(CONCEPT_ID_PATTERN.test("compact-hausdorff"), true);
		assert.equal(CONCEPT_ID_PATTERN.test("compact-"), false);
		assert.equal(CONCEPT_ID_PATTERN.test("compact--hausdorff"), false);
	});

	it("update_concept filters invalid checks keys and rejects whitespace-only title", async () => {
		const mathStore = memoryMathStore({ graph: graphOf([concept("group-homomorphism")]) });
		const tool = updateConceptTool({ chatId: "c", chatStore: { getChat: () => null } as never, mathStore });

		const badTitle = await tool.execute("u1", { conceptId: "group-homomorphism", title: "   " });
		assert.match(JSON.stringify(badTitle), /title must not be empty/);

		const ok = await tool.execute("u2", {
			conceptId: "group-homomorphism",
			checks: { K: " state it ", bogus: "drop me" } as never,
		});
		assert.equal((ok.details as { ok?: boolean }).ok, true);
		assert.deepEqual(mathStore.graph().concepts["group-homomorphism"]?.checks, { K: "state it" });
	});

	it("record_evidence rejects unregistered node ids when mathStore is present", async () => {
		const tree: PlanTree = { version: 1, nodes: [{ id: "step1", title: "Step 1" }], edges: [] };
		const chat = { messages: [] as unknown[], tree };
		const mathStore = memoryMathStore({ graph: graphOf([]) });
		const tools = createTeacherTools({
			chatId: "c", chatStore: { getChat: () => chat }, jobStore: {}, spawn: () => {}, searchAvailable: () => false, mathStore,
		} as never, undefined, "math");
		const res = await tools.record_evidence!.execute("r1", {
			nodeId: "step1", dimension: "K", outcome: "learner_override", hints: 0, note: "skip",
		});
		assert.match(JSON.stringify(res), /not a registered global math concept/);
		assert.equal(mathStore.appended.length, 0);
	});
});

describe("Phase 0: mastery gate bypasses", () => {
	const tree: PlanTree = {
		version: 1,
		nodes: [{ id: "a", title: "A" }, { id: "b", title: "B" }],
		edges: [{ from: "a", to: "b" }],
	};

	it("refused explain calls never move current position in derivePlanStatuses / derivePlanStatusesLh", async () => {
		const messages = [
			{ role: "assistant", content: [{ type: "toolCall", id: "e1", name: "explain", arguments: { nodeId: "b", conceal: true } }] },
			{ role: "toolResult", toolCallId: "e1", toolName: "explain", isError: true, content: [{ type: "text", text: "Mastery gate" }] },
		];
		assert.equal(derivePlanStatusesLh(tree, messages as never).current, null);
		assert.equal(
			derivePlanStatuses(tree, [{ parts: [{ type: "tool-explain", state: "output-error", input: { nodeId: "b" } }] }]).current,
			null,
		);

		const chat = { messages, tree };
		const tools = createTeacherTools({
			chatId: "c", chatStore: { getChat: () => chat }, jobStore: {}, spawn: () => {}, searchAvailable: () => false,
		} as never, undefined, "math");
		const secondTry = await tools.explain!.execute("e2", { type: "check", nodeId: "b", question: "q", correctAnswer: "ans", conceal: true });
		assert.match(JSON.stringify(secondTry), /Mastery gate/);
	});

	it("nodeStatus reopens on partial or 2+ hints and restores solid on a fresh credited check", () => {
		const base = [ev("a", "K", "correct"), ev("a", "P", "correct")];
		assert.equal(nodeStatus("a", base), "solid");
		assert.equal(nodeStatus("a", [...base, ev("a", "P", "partial")]), "in_progress");
		assert.equal(nodeStatus("a", [...base, ev("a", "P", "correct", 2)]), "in_progress");
		// After incorrect, a partial cannot snap back to solid
		assert.equal(nodeStatus("a", [...base, ev("a", "P", "incorrect"), ev("a", "P", "partial")]), "in_progress");
		// A fresh credited check restores solid
		assert.equal(nodeStatus("a", [...base, ev("a", "P", "incorrect"), ev("a", "P", "correct", 0)]), "solid");
	});

	it("establishedGlobally rejects a stale prerequisite whose latest check was partial / Again", () => {
		const now = Date.parse("2026-12-01T12:00:00.000Z");
		const monthAgo = "2026-11-01T12:00:00.000Z";
		const justNow = "2026-12-01T11:59:00.000Z";
		const g = graphOf([concept("a")]);
		const attempts = [
			attempt("a", monthAgo, { chatId: "c1", dimension: "K", outcome: "correct", rating: 3 }),
			attempt("a", monthAgo, { chatId: "c1", dimension: "P", outcome: "correct", rating: 3 }),
			attempt("a", justNow, { chatId: "c2", dimension: "P", outcome: "partial", rating: 1 }),
		];
		const [item] = memoryItems(g, attempts).map((it) => snapshotItem(it, now));
		assert.equal(item!.mastery, "in_progress");
		assert.equal(establishedGlobally(item), false);
	});
});

describe("Phase 0: merges, rewrites, removeChat and book courses", () => {
	it("mergeInGraph and rewriteTree drop cycle-closing edges and merge renderings", () => {
		const g = graphOf(
			[
				concept("from-id", { renderings: { bk_a: { itemId: "thm:1", statement: "S1", label: "Thm 1" } } }),
				concept("mid-id"),
				concept("into-id", { renderings: { bk_b: { itemId: "thm:2", statement: "S2", label: "Thm 2" } } }),
			],
			[{ from: "from-id", to: "mid-id" }, { from: "mid-id", to: "into-id" }],
		);
		const merged = mergeInGraph(g, "from-id", "into-id");
		assert.equal(merged.edges.length, 1, "cycle-closing edge dropped");
		assert.deepEqual(Object.keys(merged.concepts["into-id"]!.renderings ?? {}).sort(), ["bk_a", "bk_b"]);

		const tree: PlanTree = {
			version: 1,
			nodes: [{ id: "from-id", title: "F" }, { id: "mid-id", title: "M" }, { id: "into-id", title: "I" }],
			edges: [{ from: "from-id", to: "mid-id" }, { from: "mid-id", to: "into-id" }],
		};
		const rw = rewriteTree(tree, new Map([["from-id", "into-id"]]));
		assert.equal(rw.edges.length, 1, "rewriteTree drops cycle-closing edge");
	});

	it("rewriteChat & nodeIdsOfChat cover warmUps, contrastPartners, confusedWith, pairWith, update_concept, book_exercise and goals", () => {
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "1", name: "pick_items", arguments: { itemIds: ["old-a", "new-a"], warmUps: ["old-a"], contrastPartners: ["old-a"] } },
					{ type: "toolCall", id: "2", name: "record_review", arguments: { nodeId: "new-a", confusedWith: "old-a", pairWith: "old-a" } },
					{ type: "toolCall", id: "3", name: "book_exercise", arguments: { grade: { concepts: ["old-a", "other-b"] } } },
					{ type: "toolCall", id: "4", name: "update_concept", arguments: { conceptId: "old-a", confusableWith: ["other-b", "new-a"] } },
				],
			},
		];
		const goals = [{ id: "g1", text: "goal", nodeIds: ["old-a"] }];
		assert.equal(nodeIdsOfChat({ messages, goals }).has("old-a"), true);
		const out = rewriteChat({ messages, goals }, new Map([["old-a", "new-a"]]));
		assert.equal(out.changed, true);
		const calls = (out.messages[0] as { content: Array<{ arguments: Record<string, unknown> }> }).content;
		assert.deepEqual(calls[0]!.arguments.itemIds, ["new-a"]);
		assert.deepEqual(calls[0]!.arguments.warmUps, ["new-a"]);
		assert.deepEqual(calls[0]!.arguments.contrastPartners, ["new-a"]);
		assert.equal("confusedWith" in calls[1]!.arguments, false, "self-confusion dropped");
		assert.equal("pairWith" in calls[1]!.arguments, false, "self-pair dropped");
		assert.deepEqual((calls[2]!.arguments.grade as { concepts: string[] }).concepts, ["new-a", "other-b"]);
		assert.equal(calls[3]!.arguments.conceptId, "new-a");
		assert.deepEqual(calls[3]!.arguments.confusableWith, ["other-b"]);
		assert.deepEqual(out.goals![0]!.nodeIds, ["new-a"]);
	});

	it("mathStore.rewriteConcept rewrites pairWith/confusedWith and removeChat cleans surviving confusableWith", (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p0-store-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const store = createMathStore(dir);
		store.saveGraph(graphOf([
			concept("old-id", { createdIn: "c1", confusableWith: ["keep-id"] }),
			concept("keep-id", { createdIn: "c2", confusableWith: ["old-id", "orphan-id"] }),
			concept("orphan-id", { createdIn: "c3", confusableWith: ["keep-id"] }),
		]));
		const a1: Attempt = {
			id: "a1", conceptId: "keep-id", chatId: "c2", at: "2026-11-20T00:00:00.000Z",
			source: "review", role: "check", check: "contrast", dimension: "U", outcome: "incorrect",
			hints: 0, note: "mixed", rating: 1, pairWith: "old-id", confusedWith: "old-id",
		};
		store.appendAttempt(a1);
		store.rewriteConcept("old-id", "keep-id");
		assert.equal(store.attempts()[0]!.pairWith, undefined, "self pairWith stripped");
		assert.equal(store.attempts()[0]!.confusedWith, undefined, "self confusedWith stripped");

		store.removeChat("c3");
		assert.equal(store.graph().concepts["orphan-id"], undefined);
		assert.deepEqual(store.graph().concepts["keep-id"]!.confusableWith, ["old-id"]);
	});

	it("ungroupChat preserves book courses with 0 sittings and startCourseSitting stamps profile=math", () => {
		const courses = new Map<string, CourseRecord>();
		const chats = new Map<string, { id: string; title: string; createdAt: string; messages: unknown[]; settings?: Record<string, unknown>; tree?: PlanTree }>();
		const bookCourse: CourseRecord = {
			...emptyCourse({ title: "Real Analysis", nowIso: "2026-12-01T00:00:00.000Z" }),
			book: { bookId: "bk_test", scope: { from: "1.1", to: "1.2" }, skip: [], proofMode: "mixed", spoilers: "guard", bindings: {} },
			sittings: [{ chatId: "c1", startedAt: "2026-12-01T00:00:00.000Z", goals: [] }],
		};
		courses.set(bookCourse.id, bookCourse);
		chats.set("c1", { id: "c1", title: "Sitting 1", createdAt: "2026-12-01T00:00:00.000Z", messages: [], settings: { courseId: bookCourse.id, profile: "math" } });
		chats.set("c2", { id: "c2", title: "Sitting 2", createdAt: "2026-12-01T01:00:00.000Z", messages: [], settings: {} });

		const ports: CoursePorts = {
			courseStore: {
				get: (id) => courses.get(id) ?? null,
				list: () => [...courses.values()],
				save: (c) => { courses.set(c.id, c); },
				delete: (id) => courses.delete(id),
			},
			chatStore: {
				getChat: (id: string) => (chats.get(id) as never) ?? null,
				listChats: () => [...chats.values()] as never,
				saveSettings: (id: string, s: unknown) => { const c = chats.get(id); if (c) c.settings = s as Record<string, unknown>; },
				saveTree: (id: string, t: PlanTree) => { const c = chats.get(id); if (c) c.tree = t; },
			} as never,
			mathStore: memoryMathStore({ graph: graphOf([]) }),
		};

		// Continuing sitting 2 of a book course enforces profile: "math"
		startCourseSitting(ports, "c2", "c1");
		assert.equal(chats.get("c2")!.settings?.profile, "math");

		// Removing unknown chatId is a no-op; removing all sittings preserves the book course
		ungroupChat(ports, bookCourse.id, "c2");
		ungroupChat(ports, bookCourse.id, "c1");
		assert.ok(courses.has(bookCourse.id), "book course survives 0 sittings");
		ungroupChat(ports, bookCourse.id, "nonexistent");
		assert.ok(courses.has(bookCourse.id), "unknown chatId cannot delete 0-sitting book course");
	});
});

describe("Phase 0: KaTeX macro validation", () => {
	it("rejects array macros and bare active-character keys", () => {
		const base = { conventions: [], symbols: [] };
		assert.equal(notationProblems({ ...base, macros: { "\\R": "\\mathbb{R}", "\\id": "\\operatorname{id}" } }).length, 0);
		assert.ok(notationProblems({ ...base, macros: ["\\R"] }).length > 0);
		assert.ok(notationProblems({ ...base, macros: { R: "\\mathbb{R}" } }).length > 0);
		assert.ok(notationProblems({ ...base, macros: { "\\R1": "\\mathbb{R}" } }).length > 0);
	});
});
