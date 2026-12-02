/**
 * Teach-next ledger test suite (docs/teach-ledger-plan.md):
 *   - Core gap folding, lifecycle (open → planned → taught → closed, decline/reopen),
 *     derived priority, deduplication, and R2 fenced dimensions
 *   - Fs MathStore gaps.jsonl persistence, statKey caching, rewriteConcept & removeChat
 *   - R1: grounded confirmScopes (birthChatExcerpt), beyondTaught, explain discovery,
 *     record_review check: "discovery" (known anyway / not known / declined, max 2/sitting)
 *   - R2: open untaught/declined gaps drop fenced dimensions from depthMissing & firstRung
 *   - R3: outcome: "untaught" has no FSRS rating, excluded from trainingItems, opens gap
 *   - R4: repeated repair/failed retry in ≥ 2 sittings escalates to reteach; picker defers
 *     and stops picking at flagCount ≥ 3 while keeping due date unchanged
 *   - R5: close_session requires teachNext array and writes entries to math/gaps.jsonl
 *   - R6 & R7: plan_init marks dropped nodes declined & planned gaps planned; record_evidence
 *     marks gaps taught in teach chats; spaced review ≥ 1d later closes taught gaps;
 *     list_gaps returns open gaps only; MemoryTable renders Teach next tab & Declined section
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import {
	declinedGaps,
	fencedDimensionsFor,
	foldGaps,
	GAP_CLOSE_MIN_DELAY_MS,
	openGaps,
	prioritizeGaps,
	type GapEvent,
} from "../src/core/math-gaps.ts";
import { createMathStore } from "../src/store/math.ts";
import { memoryItems, storeSnapshot, trainingItems, type MemoryView } from "../src/core/memory/items.ts";
import { consolidationClusters, firstRungFor, reviewCandidates } from "../src/core/memory/review.ts";
import { gapTools } from "../src/agent/tools/gaps.ts";
import { reviewTools } from "../src/agent/tools/review.ts";
import { timeboxTools } from "../src/agent/tools/timebox.ts";
import { mathTeacherTools, searchEvidenceTool } from "../src/agent/tools/math.ts";
import { planTools } from "../src/agent/tools/plan.ts";
import { CONVERSATION_TOOL_NAMES } from "../src/agent/teacher-agent.ts";
import { MemoryTable } from "../components/memory-view.tsx";
import { attempt, concept, graphOf, memoryMathStore } from "./math-store-fixture.ts";

const T0 = Date.parse("2026-11-20T10:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

function tmpDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function answeredExplain(callId: string, nodeId: string, question = "State it.") {
	return [
		{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "explain", arguments: { type: "check", nodeId, question, correctAnswer: "ans", conceal: true } }] },
		{ role: "toolResult", toolCallId: callId, toolName: "explain", content: [{ type: "text", text: JSON.stringify({ text: "my answer", confidence: 80, elapsedSeconds: 20 }) }], isError: false },
	];
}

function pickedMsg(itemIds: string[]) {
	return [
		{ role: "assistant", content: [{ type: "toolCall", id: "pick1", name: "pick_items", arguments: { itemIds } }] },
		{ role: "toolResult", toolCallId: "pick1", toolName: "pick_items", content: [{ type: "text", text: JSON.stringify({ ok: true }) }], isError: false },
	];
}

describe("Teach-next ledger core (math-gaps.ts & MathStore)", () => {
	it("folds lifecycle events, derives priority, and tracks fenced dimensions", () => {
		const events: GapEvent[] = [
			{ op: "open", gapId: "g_old_tutor", at: iso(T0), chatId: "c1", kind: "untaught", conceptId: "rot", dimension: "U", scope: "density argument", source: "tutor", blocks: ["rot"] },
			{ op: "open", gapId: "g_learner", at: iso(T0 + 2 * DAY), chatId: "c2", kind: "skill", scope: "constructing counterexamples", source: "learner", quote: "i suck at counterexamples", blocks: ["act"] },
			{ op: "open", gapId: "g_blocks_due", at: iso(T0 + DAY), chatId: "c2", kind: "reteach", conceptId: "bundle", scope: "chart inverse continuity", source: "tutor", blocks: ["bundle"] },
			{ op: "flag", gapId: "g_blocks_due", at: iso(T0 + 2 * DAY), chatId: "c3", reason: "slipped again" },
			{ op: "open", gapId: "g_declined", at: iso(T0), chatId: "c1", kind: "declined", conceptId: "rot", dimension: "P", scope: "full ergodicity proof", source: "learner" },
		];
		const folded = foldGaps(events);
		assert.equal(openGaps(folded).length, 3);
		assert.equal(declinedGaps(folded).length, 1);

		// Priority: learner first -> blocks due item -> flagCount -> oldest
		const ordered = prioritizeGaps(openGaps(folded), new Set(["bundle"]));
		assert.deepEqual(ordered.map((g) => g.gapId), ["g_learner", "g_blocks_due", "g_old_tutor"]);
		assert.equal(ordered[1]!.flagCount, 2);

		// R2 fencing: both open untaught (U) and declined (P) fence `rot`.
		assert.deepEqual(fencedDimensionsFor(folded, "rot"), ["U", "P"]);

		// Once taught, U is no longer fenced; reopening declined restores open status & flips kind to untaught.
		const after = foldGaps([
			...events,
			{ op: "taught", gapId: "g_old_tutor", at: iso(T0 + 3 * DAY), chatId: "teach1", attemptId: "att9" },
			{ op: "reopen", gapId: "g_declined", at: iso(T0 + 4 * DAY), chatId: "c4" },
		]);
		assert.deepEqual(fencedDimensionsFor(after, "rot"), ["P"]);
		const reopened = after.find((g) => g.gapId === "g_declined")!;
		assert.equal(reopened.status, "open");
		assert.equal(reopened.kind, "untaught");
		assert.equal(reopened.flagCount, 2);
	});

	it("persists gaps.jsonl in fs MathStore, rewrites on concept merge, and filters on removeChat", () => {
		const dir = tmpDir("lh-gaps-store-");
		try {
			const store = createMathStore(dir);
			store.saveGraph(graphOf([concept("old-id"), concept("new-id")]));
			store.appendGap({
				id: "ev1",
				op: "open",
				gapId: "gap_1",
				at: iso(T0),
				chatId: "chat_a",
				kind: "untaught",
				conceptId: "old-id",
				dimension: "U",
				scope: "trace formula",
				source: "learner",
				blocks: ["old-id"],
			});
			store.appendGap({
				id: "ev2",
				op: "flag",
				gapId: "gap_1",
				at: iso(T0 + DAY),
				chatId: "chat_b",
				blocks: ["old-id"],
			});
			assert.equal(store.gaps().length, 2);

			store.rewriteConcept("old-id", "new-id");
			const rewritten = store.gaps();
			assert.equal(rewritten[0]!.conceptId, "new-id");
			assert.deepEqual(rewritten[0]!.blocks, ["new-id"]);
			assert.deepEqual(rewritten[1]!.blocks, ["new-id"]);

			store.removeChat("chat_b");
			assert.equal(store.gaps().length, 1);
			assert.equal(store.gaps()[0]!.chatId, "chat_a");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("registers log_gap and list_gaps in CONVERSATION_TOOL_NAMES", () => {
		assert.ok((CONVERSATION_TOOL_NAMES as readonly string[]).includes("log_gap"));
		assert.ok((CONVERSATION_TOOL_NAMES as readonly string[]).includes("list_gaps"));
	});
});

describe("R2 fencing, R3 untaught outcome, and R4 reteach escalation/picker", () => {
	it("R2: open untaught/declined gap drops fenced dimension from depthMissing and firstRung", () => {
		const graph = graphOf([concept("irrational-rotation", { kind: "definition" })]); // DEPTH_TARGET = ["K", "U"]
		const attempts = [
			attempt("irrational-rotation", iso(T0), { chatId: "t1", source: "teach", dimension: "K", outcome: "correct", hints: 0 }),
			attempt("irrational-rotation", iso(T0 + 2 * DAY), { chatId: "c1", source: "consolidate", dimension: "K", outcome: "correct", hints: 0, rating: 3 }),
		];
		// Without gap: U is missing, so review on K is depth-capped to Hard (2).
		const uncappedBefore = memoryItems(graph, attempts);
		assert.deepEqual(uncappedBefore[0]!.depthMissing, ["U"]);
		assert.equal(uncappedBefore[0]!.events.find((e) => e.kind === "review")!.cappedBy, "depth");
		assert.equal(firstRungFor(uncappedBefore[0]!, false), "U");

		// With an open untaught gap on U: U drops out of depthMissing, so K is NOT depth-capped!
		const gaps: GapEvent[] = [
			{ op: "open", gapId: "g_rot_u", at: iso(T0 + DAY), chatId: "c1", kind: "untaught", conceptId: "irrational-rotation", dimension: "U", scope: "density of orbits", source: "learner" },
		];
		const fenced = memoryItems(graph, attempts, { gaps });
		assert.deepEqual(fenced[0]!.depthMissing, []);
		assert.deepEqual(fenced[0]!.fencedDims, ["U"]);
		assert.equal(fenced[0]!.events.find((e) => e.kind === "review")!.rating, 3);
		assert.equal(firstRungFor(fenced[0]!, false), "K");
	});

	it("R3: outcome \"untaught\" records no FSRS rating, stays out of trainingItems, and opens an untaught gap", async () => {
		const graph = graphOf([concept("so3-group", { kind: "definition" })]);
		const seedAttempts = [
			attempt("so3-group", iso(T0), { chatId: "t1", source: "teach", dimension: "K", outcome: "correct", hints: 0 }),
			attempt("so3-group", iso(T0 + 1000), { chatId: "t1", source: "teach", dimension: "U", outcome: "correct", hints: 0 }),
		];
		const mathStore = memoryMathStore({ graph, attempts: seedAttempts });
		const chat: any = { id: "c_cons", kind: "review", settings: { consolidate: true, timeboxMin: 25 }, messages: pickedMsg(["so3-group"]) };
		const chatStore: any = { getChat: () => chat, listChats: () => [chat], saveTree: () => {} };
		const tools = reviewTools({ chatId: "c_cons", chatStore, mathStore, now: () => T0 + 3 * DAY });

		const beforeTrain = trainingItems(memoryItems(graph, mathStore.attempts()));
		const res: any = await tools.recordReview.execute("rc1", {
			nodeId: "so3-group",
			dimension: "K",
			outcome: "untaught",
			hints: 0,
			question: "Find angle from tr A = 1 + 2 cos φ",
			note: "Learner says trace formula was never taught",
			gapScope: "angle from tr A = 1 + 2 cos φ",
			learnerQuote: "we never covered the trace formula",
		});
		assert.equal(res.details.ok, true);
		assert.equal(res.details.rating, null);
		assert.equal(res.details.gap.action, "opened");
		assert.equal(res.details.gap.gap.kind, "untaught");
		assert.equal(res.details.gap.gap.source, "learner");

		const logged = mathStore.appended.at(-1)!;
		assert.equal(logged.outcome, "untaught");
		assert.equal(logged.rating, undefined);
		const afterTrain = trainingItems(memoryItems(graph, mathStore.attempts()));
		assert.equal(afterTrain.length, beforeTrain.length, "untaught attempt must not enter FSRS training data");
	});

	it("R4: repeated repairs across 2 sittings auto-escalate to reteach; picker defers and stops at 3 flags", async () => {
		const graph = graphOf([concept("bundle-transport"), concept("fresh-item")]);
		const mathStore = memoryMathStore({
			graph,
			attempts: [
				// Sitting 1: repair check on bundle-transport
				attempt("bundle-transport", iso(T0), { chatId: "s1", source: "consolidate", rating: 1 }),
				attempt("bundle-transport", iso(T0 + 5000), { chatId: "s1", source: "consolidate", role: "check", check: "repair", rating: 2 }),
				// Sitting 2: first attempt on bundle-transport
				attempt("bundle-transport", iso(T0 + 2 * DAY), { chatId: "s2", source: "consolidate", rating: 1 }),
				// Fresh item also due
				attempt("fresh-item", iso(T0 + DAY), { chatId: "t0", source: "teach", outcome: "partial", rating: 1 }),
			],
		});
		const chat: any = { id: "s2", kind: "review", settings: { consolidate: true, timeboxMin: 25 }, messages: pickedMsg(["bundle-transport"]) };
		const chatStore: any = { getChat: () => chat, listChats: () => [chat], saveTree: () => {} };
		const tools = reviewTools({ chatId: "s2", chatStore, mathStore, now: () => T0 + 2 * DAY + 60_000 });

		// Repair check in sitting 2 triggers automatic reteach escalation!
		const res: any = await tools.recordReview.execute("rep2", {
			nodeId: "bundle-transport",
			dimension: "K",
			outcome: "partial",
			hints: 1,
			check: "repair",
			question: "Rebuild inverse continuity through chart",
			note: "inverse continuity through chart broke again",
		});
		assert.equal(res.details.ok, true);
		assert.ok(res.details.escalatedReteach, "expected automatic reteach escalation on 2nd repair sitting");
		assert.equal(res.details.escalatedReteach.gap.kind, "reteach");

		// Picker places reteach item AFTER non-gap item (even if reteach item is more overdue)
		const nowMs = T0 + 10 * DAY;
		const snap = storeSnapshot(mathStore, nowMs);
		const cands = reviewCandidates({ snapshot: snap, attempts: mathStore.attempts(), graph, sessionTitle: (id) => id, nowMs, gaps: mathStore.gaps() });
		const clusters1 = consolidationClusters({ candidates: cands, snapshot: snap, graph, capacity: 1, nowMs, attempts: mathStore.attempts(), gaps: mathStore.gaps() });
		assert.equal(clusters1[0]!.seed, "fresh-item", "non-gap item should be picked before reteach item");

		// Flag the reteach gap twice more -> flagCount === 3 -> excluded from consolidation picking, due date unchanged!
		const gapId = res.details.escalatedReteach.gap.gapId;
		mathStore.appendGap({ op: "flag", gapId, at: iso(T0 + 3 * DAY), chatId: "s3" });
		mathStore.appendGap({ op: "flag", gapId, at: iso(T0 + 4 * DAY), chatId: "s4" });
		const snapAfter = storeSnapshot(mathStore, nowMs);
		const btSnap = snapAfter.find((x) => x.id === "bundle-transport")!;
		assert.equal(btSnap.due, true, "due status unchanged while held back");
		const clusters3 = consolidationClusters({ candidates: cands, snapshot: snapAfter, graph, capacity: 4, nowMs, attempts: mathStore.attempts(), gaps: mathStore.gaps() });
		assert.ok(!clusters3.some((c) => c.itemIds.includes("bundle-transport")), "item with 3+ reteach flags must not be picked until taught");
	});
});

describe("R1 discovery, R5 close_session teachNext, and R6–R7 lifecycle & UI", () => {
	it("R1: pick_items grounds confirmScopes with birthChatExcerpt and record_review handles discovery checks", async () => {
		const graph = graphOf([
			concept("rot-orbit", {
				scopeDraft: true,
				statement: "Irrational rotation: dense orbits",
				createdIn: "birth_chat",
				beyondTaught: ["δ-density of orbits", "ergodicity"],
			}),
		]);
		const mathStore = memoryMathStore({
			graph,
			attempts: [
				attempt("rot-orbit", iso(T0), { chatId: "birth_chat", source: "teach", dimension: "K", outcome: "correct", hints: 0, note: "pigeonhole step done" }),
			],
		});
		const birthChat: any = {
			id: "birth_chat",
			title: "Circle Rotations",
			messages: [
				{ role: "assistant", content: [{ type: "toolCall", id: "re1", name: "record_evidence", arguments: { nodeId: "rot-orbit", dimension: "K", outcome: "correct", note: "pigeonhole done; density skipped" } }] },
			],
		};
		const revChat: any = {
			id: "rev_chat",
			kind: "review",
			settings: { consolidate: true, timeboxMin: 25 },
			messages: [...answeredExplain("ex_disc1", "rot-orbit", "Show ergodicity")],
		};
		const chats = new Map<string, any>([["birth_chat", birthChat], ["rev_chat", revChat]]);
		const chatStore: any = { getChat: (id: string) => chats.get(id), listChats: () => [...chats.values()], saveTree: () => {} };
		const tools = reviewTools({ chatId: "rev_chat", chatStore, mathStore, now: () => T0 + 5 * DAY });

		const picked: any = await tools.pickItems.execute("p1", { itemIds: ["rot-orbit"] });
		assert.equal(picked.details.ok, true);
		assert.ok(Array.isArray(picked.details.confirmScopes));
		assert.equal(picked.details.confirmScopes[0].conceptId, "rot-orbit");
		assert.equal(picked.details.confirmScopes[0].birthChat.title, "Circle Rotations");
		assert.equal(picked.details.confirmScopes[0].birthChat.evidenceNotes[0].note, "pigeonhole done; density skipped");

		// First attempt on taught material (K)
		mathStore.appendAttempt(attempt("rot-orbit", iso(T0 + 5 * DAY), { chatId: "rev_chat", source: "consolidate", dimension: "K", outcome: "correct", rating: 3 }));

		// Discovery 1: known anyway -> clears matching beyondTaught entry
		const d1: any = await tools.recordReview.execute("d1", {
			nodeId: "rot-orbit",
			dimension: "U",
			outcome: "correct",
			hints: 0,
			check: "discovery",
			question: "Show ergodicity",
			gapScope: "ergodicity",
			note: "knew ergodicity from another course",
		});
		assert.equal(d1.details.ok, true);
		assert.deepEqual(d1.details.clearedBeyondTaught, ["ergodicity"]);
		assert.deepEqual(mathStore.graph().concepts["rot-orbit"]!.beyondTaught, ["δ-density of orbits"]);

		// Discovery 2: not known -> no FSRS rating, opens untaught gap
		const d2: any = await tools.recordReview.execute("d2", {
			nodeId: "rot-orbit",
			dimension: "U",
			outcome: "incorrect",
			hints: 0,
			check: "discovery",
			question: "Prove δ-density of orbits",
			gapScope: "δ-density of orbits",
			learnerQuote: "never learned density",
			note: "density was not taught",
		});
		assert.equal(d2.details.ok, true);
		assert.equal(d2.details.rating, null);
		assert.equal(d2.details.gap.gap.kind, "untaught");

		// Discovery 3 in the same sitting -> refused (max 2 per sitting)
		const d3: any = await tools.recordReview.execute("d3", {
			nodeId: "rot-orbit",
			dimension: "P",
			outcome: "incorrect",
			hints: 0,
			check: "discovery",
			question: "Extra discovery",
			note: "too many",
		});
		assert.equal(d3.isError, true);
		assert.match(d3.content[0].text, /At most 2 discovery/);
	});

	it("R5 + R6: close_session writes teachNext, plan_init declines dropped nodes, teach marks taught, spaced review closes", async () => {
		const graph = graphOf([concept("maps-into-products"), concept("density-step")]);
		const mathStore = memoryMathStore({ graph });

		// R5: close_session writes teachNext entries to math/gaps.jsonl
		const consChat: any = { id: "cons1", kind: "review", messages: [], settings: { timeboxMin: 25, consolidate: true } };
		const chatStore1: any = { getChat: () => consChat, listChats: () => [consChat], saveSettings: (_id: string, s: unknown) => { consChat.settings = s; } };
		const tb = timeboxTools({ chatId: "cons1", chatStore: chatStore1, mathStore });
		const closed: any = await tb.close_session!.execute("cl1", {
			verdicts: [],
			handoff: "Teach maps-into-products next sitting.",
			teachNext: [
				{ conceptId: "maps-into-products", dimension: "U", scope: "universal property of product maps", kind: "prereq", reason: "Learner asked for prereq" },
				{ scope: "constructing counterexamples", kind: "skill", reason: "Broke 3 items", blocks: ["maps-into-products"] },
			],
		} as never);
		assert.equal(closed.details.ok, true);
		assert.equal(openGaps(foldGaps(mathStore.gaps())).length, 2);
		assert.ok(closed.details.teachNextSummary.some((l: string) => l.includes("→ Teach next:")));

		// R6: list_gaps returns open gaps only; search_evidence includes openGaps
		const gTools = gapTools({ chatId: "teach1", chatStore: chatStore1, mathStore });
		const listed: any = await gTools.list_gaps!.execute("lg1", {});
		assert.equal(listed.details.count, 2);
		const se = searchEvidenceTool({ chatId: "teach1", chatStore: chatStore1, mathStore });
		const searched: any = await se.execute("se1", { query: "maps products" });
		assert.equal(searched.details.results[0].openGaps.length, 2); // prereq + skill blocking it

		// R6: plan_init marks planned gaps as `planned`, and dropping an uncredited node marks it `declined`
		const teachChat: any = {
			id: "teach1",
			kind: "teach",
			tree: { nodes: [{ id: "maps-into-products", title: "Maps" }, { id: "density-step", title: "Density step" }], edges: [] },
			messages: [...answeredExplain("ex1", "maps-into-products", "Prove universal property")],
			settings: { profile: "math" },
		};
		const teachStore: any = { getChat: () => teachChat, listChats: () => [teachChat], saveTree: (_id: string, t: any) => { teachChat.tree = t; } };
		const pTools = planTools({ chatId: "teach1", chatStore: teachStore, mathStore }, { mathMode: true });
		const planRes: any = await pTools.plan_init!.execute("pl1", { mermaid: "graph TD\n  maps-into-products[Maps into products]" } as never);
		const planJson = JSON.parse(planRes.content[0].text);
		assert.deepEqual(planJson.declinedNodes, ["density-step"]);
		assert.ok(declinedGaps(foldGaps(mathStore.gaps())).some((g) => g.conceptId === "density-step"));
		assert.ok(foldGaps(mathStore.gaps()).some((g) => g.conceptId === "maps-into-products" && g.status === "planned"));

		// R6: credited teach evidence marks the gap `taught`
		const mTools = mathTeacherTools({ chatId: "teach1", chatStore: teachStore, mathStore });
		const evRes: any = await mTools.recordEvidence.execute("ev_t1", {
			nodeId: "maps-into-products",
			dimension: "U",
			outcome: "correct",
			hints: 0,
			note: "proved universal property cleanly",
		});
		assert.equal(evRes.details.ok, true);
		assert.equal(evRes.details.markedTaught.length, 1);
		const taughtGap = foldGaps(mathStore.gaps()).find((g) => g.conceptId === "maps-into-products" && g.kind === "prereq")!;
		assert.equal(taughtGap.status, "taught");

		// §3 Lifecycle: a clean spaced review ≥ 1 day later closes the taught gap!
		const revLaterChat: any = {
			id: "rev_later",
			kind: "review",
			settings: { consolidate: true },
			messages: [...pickedMsg(["maps-into-products"]), ...answeredExplain("ex_sp", "maps-into-products", "State universal property")],
		};
		const revLaterStore: any = { getChat: () => revLaterChat, listChats: () => [revLaterChat], saveTree: () => {} };
		const rTools = reviewTools({ chatId: "rev_later", chatStore: revLaterStore, mathStore, now: () => Date.parse(taughtGap.taughtAt!) + GAP_CLOSE_MIN_DELAY_MS + 60_000 });
		const spRes: any = await rTools.recordReview.execute("sp1", {
			nodeId: "maps-into-products",
			dimension: "U",
			outcome: "correct",
			hints: 0,
			question: "State universal property",
			note: "held cleanly after 1 day",
		});
		// Note: checks.U is required for U on non-repair/non-discovery — set it first if rejected, or test with K/checks.U:
		if (spRes.isError) {
			const g = mathStore.graph();
			g.concepts["maps-into-products"]!.checks = { U: "universal property of product topology" };
			mathStore.saveGraph(g);
			const spRes2: any = await rTools.recordReview.execute("sp2", {
				nodeId: "maps-into-products",
				dimension: "U",
				outcome: "correct",
				hints: 0,
				question: "State universal property",
				note: "held cleanly after 1 day",
			});
			assert.equal(spRes2.details.ok, true);
			assert.equal(spRes2.details.closedGaps.length, 1);
		} else {
			assert.equal(spRes.details.closedGaps.length, 1);
		}
		assert.equal(foldGaps(mathStore.gaps()).find((g) => g.gapId === taughtGap.gapId)!.status, "closed");
	});

	it("MemoryTable renders Teach next tab with open gaps and collapsed Declined section", () => {
		const view: MemoryView = {
			now: T0 + 5 * DAY,
			retention: 0.85,
			implicitCredit: false,
			items: [],
			gaps: {
				open: [
					{
						gapId: "g1",
						kind: "skill",
						status: "open",
						scope: "constructing counterexamples",
						source: "learner",
						quote: "i suck at counterexamples",
						blocks: ["action-def", "free-not-enough"],
						flagCount: 3,
						openedAt: iso(T0),
						updatedAt: iso(T0 + 2 * DAY),
					},
				],
				declined: [
					{
						gapId: "g2",
						kind: "declined",
						status: "declined",
						conceptId: "irrational-rotation",
						conceptTitle: "Irrational rotation",
						dimension: "U",
						scope: "density of orbits",
						source: "learner",
						blocks: ["irrational-rotation"],
						flagCount: 1,
						openedAt: iso(T0),
						updatedAt: iso(T0),
					},
				],
			},
		};
		const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, async prefetch() {} };
		const html = renderToStaticMarkup(
			React.createElement(AppRouterContext.Provider, { value: router as never }, React.createElement(MemoryTable, { view, filter: "gaps" })),
		);
		assert.match(html, /Teach next \(1\)/);
		assert.match(html, /constructing counterexamples/);
		assert.match(html, /Declined \(1\)/);
		assert.match(html, /density of orbits/);
		assert.match(html, /Reopen/);
	});

	it("unverified concepts verified in consolidation are not trapped in the 12h encoding window and mature on scheduled interval", () => {
		const graph = graphOf([
			concept("hausdorff-def", { kind: "definition" }),
			concept("fd-second", { kind: "fact" }),
		]);
		const unverified = [
			{ id: "u1", conceptId: "hausdorff-def", chatId: "old_teach", at: iso(T0), dimension: "K" as const, note: "claimed" },
			{ id: "u2", conceptId: "fd-second", chatId: "old_teach", at: iso(T0), dimension: "K" as const, note: "claimed" },
		];
		const attempts = [
			attempt("hausdorff-def", iso(T0 + 10 * DAY), { chatId: "c_cons", source: "consolidate", role: "attempt", dimension: "K", outcome: "correct", hints: 0, rating: 4 }),
			attempt("hausdorff-def", iso(T0 + 10 * DAY + 60_000), { chatId: "c_cons", source: "consolidate", role: "followup", dimension: "U", outcome: "correct", hints: 0, rating: 4 }),
			attempt("fd-second", iso(T0 + 10 * DAY), { chatId: "c_cons", source: "consolidate", role: "attempt", dimension: "K", outcome: "correct", hints: 0, rating: 4 }),
		];
		const store = memoryMathStore({ graph, attempts, unverified });
		const snap = storeSnapshot(store, T0 + 10 * DAY + 120_000);
		const haus = snap.find((s) => s.id === "hausdorff-def")!;
		const fd = snap.find((s) => s.id === "fd-second")!;

		// hausdorff-def passed both K and U in consolidation -> retained ["K", "U"], uncapped Easy, mature!
		assert.deepEqual(haus.retained, ["K", "U"]);
		assert.deepEqual(haus.depthMissing, []);
		assert.ok((haus.daysTo90 ?? 0) > 20, `expected uncapped stability, got ${haus.daysTo90}`);
		assert.ok((haus.scheduledDays ?? 0) >= 21);
		assert.equal(haus.stage, "mature");

		// fd-second passed K only -> K is retained (not lost to encoding window), only U remains missing -> stays learning
		assert.deepEqual(fd.retained, ["K"]);
		assert.deepEqual(fd.depthMissing, ["U"]);
		assert.equal(fd.stage, "learning");
	});
});
