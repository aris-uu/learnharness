/**
 * Retention mode, phase 2: review sessions — the rating table, the attempt
 * log, the reviewer's tools and prompt, and the review phase seam.
 * Design: docs/retention-mode-plan.md §5–§6, docs/global-concepts-plan.md.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { linkConfusable, type Attempt } from "../src/core/math-concepts.ts";
import { memoryItems } from "../src/core/memory/items.ts";
import { ratingFor, retryQueue, reviewTitle } from "../src/core/memory/review.ts";
import { phaseAt3Lh } from "../src/core/phases.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PlanTree } from "../src/core/contracts/plan.ts";
import { createMathStore } from "../src/store/math.ts";
import type { FsrsWeightsStore, TrainingReview } from "../src/core/memory/fsrs.ts";
import { createReviewerTools } from "../src/agent/tools.ts";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { concept, graphOf, memoryMathStore } from "./math-store-fixture.ts";

const DAY = 86_400_000;
const T0 = Date.parse("2026-10-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

const record = (over: Partial<Attempt>): Attempt => ({
	id: "r", conceptId: "compact", chatId: "teach1", at: iso(T0), source: "teach", role: "attempt", dimension: "K", outcome: "correct",
	hints: 0, note: "stated it", rating: 3, ...over,
});

describe("grade → rating", () => {
	it("follows the plan's table", () => {
		assert.equal(ratingFor({ outcome: "incorrect", hints: 0 }), 1);
		assert.equal(ratingFor({ outcome: "correct", hints: 2 }), 1);
		assert.equal(ratingFor({ outcome: "partial", hints: 0 }), 1, "a partial is load-bearing unless said otherwise");
		assert.equal(ratingFor({ outcome: "partial", hints: 0, loadBearing: false }), 2);
		assert.equal(ratingFor({ outcome: "correct_slow", hints: 0 }), 2);
		assert.equal(ratingFor({ outcome: "correct", hints: 1 }), 2);
		assert.equal(ratingFor({ outcome: "correct", hints: 0 }), 3);
		assert.equal(ratingFor({ outcome: "correct", hints: 0, confidence: 95, elapsedSeconds: 40, expectedSeconds: 60 }), 4);
		assert.equal(ratingFor({ outcome: "correct", hints: 0, confidence: 95, elapsedSeconds: 90, expectedSeconds: 60 }), 3, "slow is not Easy");
		assert.equal(ratingFor({ outcome: "correct", hints: 0, confidence: 80, elapsedSeconds: 10, expectedSeconds: 60 }), 3);
	});
});

describe("deferred retries", () => {
	const ev = (conceptId: string, minute: number, rating: 1 | 3, role: "attempt" | "retry" = "attempt", over: Partial<Attempt> = {}): Attempt => ({
		id: `${conceptId}-${minute}`, conceptId, chatId: "rev", at: iso(T0 + minute * 60_000), source: "review", role, rating,
		dimension: "K", outcome: rating === 1 ? "incorrect" : "correct", hints: 0, question: "q", note: "n", ...over,
	});
	const picked = ["a", "b", "c", "d"];
	it("an Again waits behind two other first attempts", () => {
		assert.deepEqual(retryQueue([ev("a", 1, 1)], picked), { waiting: ["a"], ready: [], remaining: ["b", "c", "d"] });
		assert.deepEqual(retryQueue([ev("a", 1, 1), ev("b", 2, 3)], picked).waiting, ["a"]);
		assert.deepEqual(retryQueue([ev("a", 1, 1), ev("b", 2, 3), ev("c", 3, 3)], picked).ready, ["a"]);
	});
	it("is ready once nothing else is left, and done once retried", () => {
		const events = [ev("a", 1, 3), ev("b", 2, 3), ev("c", 3, 3), ev("d", 4, 1)];
		assert.deepEqual(retryQueue(events, picked).ready, ["d"]);
		assert.deepEqual(retryQueue([...events, ev("d", 5, 3, "retry")], picked), { waiting: [], ready: [], remaining: [] });
	});
	it("never queues an item the learner asked to skip", () => {
		assert.deepEqual(retryQueue([ev("a", 1, 1, "attempt", { noRetry: true })], picked).waiting, []);
	});
});

describe("review titles", () => {
	it("numbers the second and later review sessions of a day", () => {
		const t = new Date(2026, 10, 18, 9).getTime();
		assert.equal(reviewTitle(t), "Review 2026-11-18");
		assert.equal(reviewTitle(t, ["Review 2026-11-18"]), "Review 2026-11-18 (2)");
		assert.equal(reviewTitle(t, ["Review 2026-11-18", "Review 2026-11-18 (2)", "Review 2026-11-17"]), "Review 2026-11-18 (3)");
	});
	it("uses the learner's local day, not UTC's", () => {
		// 00:30 local on the 26th is still the 25th in UTC anywhere east of UTC.
		assert.equal(reviewTitle(new Date(2026, 10, 26, 0, 30).getTime(), [], "Consolidate"), "Consolidate 2026-11-26");
	});
});

describe("math store (attempt log)", () => {
	it("round-trips, skips corrupt lines, rewrites a merged concept, and removes a session", (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "math-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const store = createMathStore(path.join(dir, "math"));
		assert.deepEqual(store.attempts(), []);
		store.appendAttempt(record({ id: "1" }));
		store.appendAttempt(record({ id: "2", chatId: "rev2", conceptId: "other-concept" }));
		store.appendAttempt(record({ id: "3", chatId: "rev2" }));
		fs.appendFileSync(store.files.attempts, "not json\n" + JSON.stringify({ ...record({ id: "4" }), rating: 7 }) + "\n");
		assert.deepEqual(store.attempts().map((e) => e.id), ["1", "2", "3"]);
		assert.equal(store.rewriteConcept("other-concept", "compact"), 1);
		assert.deepEqual(store.attempts().map((e) => e.conceptId), ["compact", "compact", "compact"]);
		assert.equal(store.removeChat("rev2"), 2, "a deleted session's attempts go with it");
		assert.deepEqual(store.attempts().map((e) => e.id), ["1"]);
	});
	it("refuses a corrupt concept graph instead of starting empty", (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "math-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const store = createMathStore(dir);
		store.saveGraph(graphOf([concept("compact")]));
		assert.deepEqual(Object.keys(store.graph().concepts), ["compact"]);
		fs.writeFileSync(store.files.concepts, "{ broken");
		assert.throws(() => store.graph());
	});
});

describe("reviewer tools", () => {
	function setup(now: number, consolidate = false, weightsStore?: FsrsWeightsStore) {
		const attempts: Attempt[] = [
			record({ id: "a" }), record({ id: "b", dimension: "U" }),
			record({ id: "c", conceptId: "hausdorff" }), record({ id: "d", conceptId: "hausdorff", dimension: "S" }),
			record({ id: "e", conceptId: "fresh", at: iso(now - 1000) }), record({ id: "f", conceptId: "fresh", dimension: "U", at: iso(now - 1000) }),
		];
		const graph = graphOf([concept("compact", { title: "Compact subsets", checks: { U: "Drop Hausdorff and give the counterexample", P: "The disjoint-neighbourhood step" } }), concept("hausdorff", { title: "Hausdorff" }), concept("fresh", { title: "Fresh" })], [{ from: "hausdorff", to: "compact" }]);
		const mathStore = memoryMathStore({ graph, attempts });
		const reviews = mathStore.appended;
		const review = { messages: [] as unknown[], tree: undefined as PlanTree | undefined, settings: consolidate ? { consolidate: true } : {} };
		const chatStore = {
			getChat: (id: string) => (id === "teach1" ? { messages: [] } : id === "rev1" ? review : undefined),
			listChats: () => [{ id: "teach1", title: "Topology" }],
			saveTree: (_id: string, tree: PlanTree) => { review.tree = tree; },
		};
		const tools = createReviewerTools({ chatId: "rev1", chatStore: chatStore as never, mathStore, now: () => now, ...(weightsStore ? { weightsStore } : {}) });
		const call = async (name: string, input: unknown, id = "t") => {
			const result = await tools[name]!.execute(id, input as never) as { isError?: boolean; details?: any; content: Array<{ text: string }> };
			return result;
		};
		const answer = (nodeId: string, callId: string) => {
			review.messages.push(
				{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "explain", arguments: { nodeId } }] },
				{ role: "toolResult", toolCallId: callId, toolName: "explain", content: [{ type: "text", text: JSON.stringify({ answer: "…" }) }] },
			);
		};
		return { tools, call, answer, reviews, review, mathStore };
	}

	it("record_review refits FSRS from seed + review histories and reads the fitted weights", async () => {
		const refits: TrainingReview[][][] = [];
		let reads = 0;
		const weightsStore: FsrsWeightsStore = { read: () => { reads++; return undefined; }, refit: async (items) => { refits.push(items.map((i) => [...i])); } };
		const { call, answer } = setup(T0 + 60 * DAY, false, weightsStore);
		await call("pick_items", { itemIds: ["compact"], override: true });
		answer("compact", "x1");
		const graded = await call("record_review", { nodeId: "compact", dimension: "K", outcome: "correct", hints: 0, question: "State it", note: "clean" }, "g1");
		assert.equal(graded.isError, undefined);
		assert.ok(reads > 0, "schedules read the fitted weights");
		assert.equal(refits.length, 1, "one refit per graded review");
		// compact: its seed (Hard: credit only inside the encoding window),
		// then this Good 60 days on — one training item.
		const compact = refits[0]!.filter((item) => item.at(-1)!.deltaT === 60);
		assert.deepEqual(compact, [[{ rating: 2, deltaT: 0 }, { rating: 3, deltaT: 60 }]]);
	});

	it("offers exactly the review toolset", () => {
		const { tools } = setup(T0 + 60 * DAY);
		assert.deepEqual(Object.keys(tools).sort(), ["ask_user_question", "due_items", "explain", "list_gaps", "log_gap", "pick_items", "record_review", "search_evidence", "update_concept"]);
	});

	it("a plain review lists mature items only; young ones belong to consolidation", async () => {
		const { call } = setup(T0 + 60 * DAY);
		const { details } = await call("due_items", {});
		assert.deepEqual(details.candidates, []);
	});

	it("due_items ranks a due prerequisite first, leaves fresh items out, and gives each concept's scope", async () => {
		const { call } = setup(T0 + 60 * DAY, true);
		const { details } = await call("due_items", {});
		assert.deepEqual(details.candidates.map((c: { itemId: string }) => c.itemId), ["hausdorff", "compact"]);
		assert.equal(details.candidates[0].session, "Topology");
		assert.deepEqual(details.candidates[1].duePrereqs, ["hausdorff"]);
		assert.equal(details.candidates[0].firstReview, true, "never reviewed: the first question goes to a credited dimension");
		assert.match(details.candidates[1].statement, /compact, every clause/);
		assert.deepEqual(details.clusters[0].itemIds, ["hausdorff", "compact"], "consolidation groups a due prerequisite with its dependent");
	});

	it("pick_items writes the session map from the global graph, and refuses items not due", async () => {
		const { call, review } = setup(T0 + 60 * DAY, true);
		const refused = await call("pick_items", { itemIds: ["fresh"] });
		assert.equal(refused.isError, true);
		const picked = await call("pick_items", { itemIds: ["hausdorff", "compact"] });
		assert.equal(picked.isError, undefined);
		assert.deepEqual(review.tree!.nodes.map((n) => n.id), ["hausdorff", "compact"]);
		assert.deepEqual(review.tree!.edges, [{ from: "hausdorff", to: "compact" }]);
		const forced = await call("pick_items", { itemIds: ["fresh"], override: true });
		assert.equal(forced.isError, undefined);
	});

	it("due_items marks faded items stale, so they start on the easiest rung", async () => {
		const { call } = setup(T0 + 60 * DAY, true);
		const { details } = await call("due_items", {});
		assert.equal(details.candidates[0].stale, true);
	});

	it("record_review climbs easy to hard: follow-ups only after a clean rung, logged without moving the schedule", async () => {
		const { call, answer, reviews } = setup(T0 + 60 * DAY);
		await call("pick_items", { itemIds: ["compact"], override: true });
		const grade = { nodeId: "compact", dimension: "K", outcome: "correct", hints: 0, question: "State it", note: "clean" };
		answer("compact", "x1");
		assert.equal((await call("record_review", { ...grade, followUp: true }, "f0")).isError, true, "no first attempt yet");
		const first = await call("record_review", grade, "g1");
		assert.equal(first.details.rating, "Good");
		assert.match(first.details.instruction, /Climb now: ask one U question/, "U is missing from a definition's depth target, so the climb is required");
		assert.deepEqual(first.details.depthMissing, ["U"]);
		const dueAfterFirst = first.details.nextDue;
		const up = await call("record_review", { ...grade, dimension: "U", outcome: "partial", question: "Drop Hausdorff", followUp: true }, "f1");
		assert.equal(up.details.kind, "followup");
		assert.match(up.details.instruction, /slipped/);
		assert.ok(Date.parse(up.details.nextDue) <= Date.parse(dueAfterFirst), "a failed follow-up can only bring the item back sooner");
		assert.equal((await call("record_review", { ...grade, dimension: "P", followUp: true }, "f2")).isError, true, "no climbing after a slip");
		assert.deepEqual(reviews.map((e) => e.role), ["attempt", "followup"]);
		assert.equal(reviews[0]!.source, "review");
	});

	it("a clean depth follow-up lifts the depth cap; a failed one keeps the item at Hard", async () => {
		const grade = { nodeId: "compact", dimension: "K", outcome: "correct", hints: 0, question: "State it", note: "clean", confidence: 95, elapsedSeconds: 30, expectedSeconds: 60 };
		const run = async (followUpOutcome: "correct" | "incorrect") => {
			const { call, answer, reviews } = setup(T0 + 60 * DAY, true);
			await call("pick_items", { itemIds: ["compact"] });
			answer("compact", "x1");
			const first = await call("record_review", grade, "g1");
			assert.equal(first.details.rating, "Easy");
			const up = await call("record_review", { ...grade, dimension: "U", outcome: followUpOutcome, question: "Drop Hausdorff", followUp: true }, "f1");
			return { first, up, reviews };
		};
		const clean = await run("correct");
		assert.deepEqual(clean.first.details.depthMissing, ["U"]);
		assert.ok(Date.parse(clean.up.details.nextDue) > Date.parse(clean.first.details.nextDue), "the Easy counts once U holds");
		assert.deepEqual(clean.up.details.depthMissing, []);
		const slipped = await run("incorrect");
		assert.ok(Date.parse(slipped.up.details.nextDue) <= Date.parse(slipped.first.details.nextDue), "still Hard: never later");
		assert.match(slipped.up.details.instruction, /lowers this item's first attempt/);
		assert.equal(slipped.reviews[0]!.rating, 4, "the log keeps the graded rating");
		assert.equal(slipped.reviews[0]!.source, "consolidate");
	});

	it("check: repair and close are logged only, never the retry; consolidation asks for close checks", async () => {
		const { call, answer, reviews } = setup(T0 + 60 * DAY, true);
		await call("pick_items", { itemIds: ["hausdorff", "compact"] });
		const base = { dimension: "K", hints: 0, question: "q", note: "n" };
		assert.equal((await call("record_review", { ...base, nodeId: "hausdorff", outcome: "incorrect", check: "repair" }, "c0")).isError, true, "a check needs a first attempt");
		answer("hausdorff", "x1");
		const again = await call("record_review", { ...base, nodeId: "hausdorff", outcome: "incorrect" }, "g1");
		const refused = await call("record_review", { ...base, nodeId: "hausdorff", outcome: "correct", dimension: "S", followUp: true }, "f1");
		assert.equal(refused.isError, true);
		assert.match(refused.content[0]!.text, /repair/);
		answer("hausdorff", "x2");
		const repair = await call("record_review", { ...base, nodeId: "hausdorff", outcome: "correct", dimension: "S", check: "repair" }, "c1");
		assert.equal(repair.details.kind, "check");
		assert.equal(repair.details.nextDue, again.details.nextDue, "a check never moves the schedule");
		assert.deepEqual(repair.details.retries.waiting, ["hausdorff"], "a repair check is not the retry");
		answer("compact", "x3");
		const last = await call("record_review", { ...base, nodeId: "compact", outcome: "correct" }, "g2");
		assert.match(last.details.instruction, /deferred retry on hausdorff/);
		answer("hausdorff", "x4");
		const retry = await call("record_review", { ...base, nodeId: "hausdorff", outcome: "correct", question: "q2" }, "r1");
		assert.equal(retry.details.kind, "retry");
		assert.match(retry.details.instruction, /blank-page retrieval per item[\s\S]*hausdorff, compact/);
		assert.equal(reviews.find((e) => e.role === "check")!.check, "repair");
		assert.equal(typeof reviews[0]!.minutesIn, "number", "review attempts carry minutesIn");
	});

	it("warm-ups are mature prerequisites asked first, logged as follow-ups that never move the schedule", async () => {
		const { call } = setup(T0 + 60 * DAY, true);
		const young = await call("pick_items", { itemIds: ["compact"], warmUps: ["hausdorff"] });
		assert.equal(young.isError, true, "a young prerequisite is an item, not a warm-up");
		assert.match(young.content[0]!.text, /mature prerequisites/);
		const plain = setup(T0 + 60 * DAY);
		assert.equal((await plain.call("pick_items", { itemIds: ["compact"], warmUps: ["hausdorff"], override: true })).isError, true, "warm-ups belong to consolidation");
	});

	it("record_review defers an Again's retry behind other items", async () => {
		const { call, answer } = setup(T0 + 60 * DAY, true);
		await call("pick_items", { itemIds: ["hausdorff", "compact"] });
		answer("hausdorff", "x1");
		const again = await call("record_review", { nodeId: "hausdorff", dimension: "K", outcome: "incorrect", hints: 0, question: "q1", note: "n" }, "g1");
		assert.match(again.details.instruction, /do NOT retry yet/);
		assert.deepEqual(again.details.retries, { waiting: ["hausdorff"], ready: [] });
		answer("compact", "x2");
		const next = await call("record_review", { nodeId: "compact", dimension: "K", outcome: "correct", hints: 0, question: "q2", note: "n" }, "g2");
		assert.match(next.details.instruction, /deferred retry on hausdorff/, "nothing else is left, so the retry is ready");
	});

	it("record_review: needs a pick and an attempt; the first attempt moves the schedule, later ones are retries", async () => {
		const { call, answer, reviews } = setup(T0 + 60 * DAY, true);
		const grade = { nodeId: "compact", dimension: "P", outcome: "partial", hints: 0, question: "Prove compact ⊂ Hausdorff is closed", note: "asserted disjointness" };
		assert.equal((await call("record_review", grade)).isError, true, "no pick yet");
		await call("pick_items", { itemIds: ["compact"] });
		assert.equal((await call("record_review", { ...grade, outcome: "correct" })).isError, true, "correct needs a submitted attempt");
		answer("compact", "x1");
		const first = await call("record_review", grade, "g1");
		assert.equal(first.details.rating, "Again");
		assert.equal(first.details.kind, "attempt");
		assert.match(first.details.instruction, /no retry/, "the only item: nothing to interleave, so no retry this session");
		assert.deepEqual(first.details.retries, { waiting: [], ready: [] });
		assert.ok(Date.parse(first.details.nextDue) >= T0 + 61 * DAY - 1000);
		const retry = await call("record_review", { ...grade, outcome: "correct", question: "State the tube lemma" }, "g2");
		assert.equal(retry.details.kind, "retry");
		assert.deepEqual(reviews.map((e) => [e.role, e.rating]), [["attempt", 1], ["retry", 3]]);
		assert.equal(reviews[0]!.noRetry, true);
		assert.ok(reviews[0]!.predicted! < 0.85);
	});

	it("confusedWith links the pair and tags the habit; an unknown concept is refused", async () => {
		const { call, answer, reviews, mathStore } = setup(T0 + 60 * DAY, true);
		await call("pick_items", { itemIds: ["compact"], override: true });
		answer("compact", "x1");
		const grade = { nodeId: "compact", dimension: "K", outcome: "incorrect", hints: 0, question: "State it", note: "stated Hausdorff instead" };
		const refused = await call("record_review", { ...grade, confusedWith: "nope" }, "g0");
		assert.equal(refused.isError, true);
		assert.match(refused.content[0]!.text, /update_concept first/);
		const graded = await call("record_review", { ...grade, confusedWith: "hausdorff" }, "g1");
		assert.equal(graded.isError, undefined);
		assert.match(graded.details.linked, /now marked confusable/);
		assert.deepEqual([reviews[0]!.habits, reviews[0]!.confusedWith], [["confused_with"], "hausdorff"]);
		assert.deepEqual(mathStore.graph().concepts.hausdorff!.confusableWith, ["compact"]);
	});

	it("a U or P grade needs the concept's checks for that dimension", async () => {
		const { call, answer } = setup(T0 + 60 * DAY);
		await call("pick_items", { itemIds: ["hausdorff"], override: true });
		answer("hausdorff", "x1");
		const refused = await call("record_review", { nodeId: "hausdorff", dimension: "P", outcome: "correct", hints: 0, question: "Prove it", note: "n" }, "g1");
		assert.equal(refused.isError, true);
		assert.match(refused.content[0]!.text, /no checks\.P/);
	});

	it("a contrast is one grade logged on both items; a failed one keeps the pair at Hard", async () => {
		const { call, answer, reviews, mathStore } = setup(T0 + 60 * DAY, true);
		await call("pick_items", { itemIds: ["compact", "hausdorff"], override: true });
		const k = { dimension: "K", outcome: "correct", hints: 0, question: "State it", note: "clean" };
		answer("compact", "x1");
		await call("record_review", { ...k, nodeId: "compact" }, "g1");
		const contrast = { nodeId: "compact", dimension: "U", outcome: "incorrect", hints: 0, question: "Which is which, and where do they differ?", note: "swapped them", check: "contrast", pairWith: "hausdorff" };
		const unlinked = await call("record_review", contrast, "c0");
		assert.match(unlinked.content[0]!.text, /not marked confusable/);
		mathStore.saveGraph(linkConfusable(mathStore.graph(), "compact", "hausdorff"));
		const early = await call("record_review", contrast, "c1");
		assert.match(early.content[0]!.text, /hausdorff's own first attempt/);
		answer("hausdorff", "x2");
		await call("record_review", { ...k, nodeId: "hausdorff" }, "g2");
		assert.equal((await call("record_review", { ...contrast, pairWith: undefined }, "c2")).isError, true, "pairWith is required");
		assert.equal((await call("record_review", contrast, "c3")).isError, undefined);
		assert.deepEqual(reviews.filter((r) => r.check === "contrast").map((r) => [r.conceptId, r.pairWith, r.rating]), [["compact", "hausdorff", 1], ["hausdorff", "compact", 1]]);
		assert.match((await call("record_review", contrast, "c4")).content[0]!.text, /already had its contrast/);
		for (const id of ["compact", "hausdorff"]) {
			const e = memoryItems(mathStore.graph(), mathStore.attempts()).find((i) => i.id === id)!.events.find((x) => x.kind === "review" && x.chatId === "rev1")!;
			assert.deepEqual([e.rating, e.cappedBy], [2, "contrast"], id);
		}
	});
});

describe("reviewer prompt and phase", () => {
	it("composes its own base and the curated shared appendix, not the teaching base or planning", () => {
		const prompt = composeInstructions("reviewer");
		assert.match(prompt, /You are running a review session/);
		assert.match(prompt, /Never reuse a past question/);
		assert.doesNotMatch(prompt, /plan_init/);
		assert.doesNotMatch(prompt, /never consolidated/, "C6: review only sees mature items");
		assert.match(prompt, /Confidence/);
	});

	it("a clean pick_items result ends the review's planning, as probe_done does", () => {
		const messages = [
			{ id: "m1", role: "assistant", content: [{ type: "toolCall", id: "p", name: "pick_items", arguments: { itemIds: ["b"] } }] },
			{ id: "m2", role: "toolResult", toolCallId: "p", toolName: "pick_items", content: [{ type: "text", text: "{}" }] },
			{ id: "m3", role: "assistant", content: [{ type: "toolCall", id: "q", name: "explain", arguments: { nodeId: "b" } }] },
		] as unknown as LhMessage[];
		assert.equal(phaseAt3Lh(messages, 0), "probe");
		assert.equal(phaseAt3Lh(messages, 1), "plan");
		assert.equal(phaseAt3Lh(messages, 2), "teach");
		const failed = [{ ...messages[0] }, { ...messages[1], isError: true }] as unknown as LhMessage[];
		assert.equal(phaseAt3Lh(failed), "probe");
	});
});
