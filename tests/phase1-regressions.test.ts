import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { activeMinutes, consolidationItemCount, MAX_REVIEW_PICK, sessionClock, timeboxDoctrine } from "../src/core/session-clock.ts";
import { conceptEvents, memoryItems, seedFor, snapshotItem } from "../src/core/memory/items.ts";
import { firstRungFor } from "../src/core/memory/review.ts";
import { reviewTools } from "../src/agent/tools/review.ts";
import { timeboxTools } from "../src/agent/tools/timebox.ts";
import { updateConceptTool } from "../src/agent/tools/math.ts";
import { probeDoneTool } from "../src/agent/tools/probe.ts";
import { concludeTool, problemTool, type PracticeGate } from "../src/agent/tools/practice.ts";
import { CONVERSATION_TOOL_NAMES } from "../src/agent/teacher-agent.ts";
import { answerTimerKey } from "../src/core/answer-timer.ts";
import { mcpToolName, parseMcpSecrets, parseMcpServerFields } from "../src/core/mcp.ts";
import { attempt, concept, graphOf, memoryMathStore } from "./math-store-fixture.ts";

const DAY = 86_400_000;
const MIN = 60_000;
const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("Phase 1: timebox, sessionClock and close_session", () => {
	it("freezes closed sitting at closedAt and handles overlapping breaks without going negative", () => {
		const msgs = [{ timestamp: String(0) }, { timestamp: String(10 * MIN) }];
		const closedAt = new Date(12 * MIN).toISOString();
		const atClose = sessionClock(msgs, 25, 12 * MIN, { closedAt });
		const later = sessionClock(msgs, 25, 25 * MIN, { closedAt });
		assert.equal(atClose.usedMin, 12);
		assert.equal(later.usedMin, 12, "closed sitting stops ticking");
		assert.equal(later.phase, "closed");
		assert.equal(later.onBreak, undefined);

		const overlap = activeMinutes(msgs, undefined, 20, [[2 * MIN, 8 * MIN], [3 * MIN, 9 * MIN]]);
		assert.equal(overlap, 3, "overlapping breaks merge instead of double-subtracting");
	});

	it("aligns consolidationItemCount with timeboxDoctrine and caps suggestions at MAX_REVIEW_PICK", () => {
		assert.equal(consolidationItemCount(25), 4);
		assert.equal(consolidationItemCount(45), 7);
		assert.equal(consolidationItemCount(90), MAX_REVIEW_PICK);
		assert.match(timeboxDoctrine(90, "review"), new RegExp(`about ${MAX_REVIEW_PICK} items`));
		assert.match(timeboxDoctrine(90, "consolidate"), new RegExp(`about ${MAX_REVIEW_PICK} items`));
	});

	it("close_session enforces met at 0 evidence in math mode, reads mathStore attempts, enforces owedContrasts in mature review, and closes open breaks", async () => {
		const chat: any = {
			id: "c1",
			messages: [],
			tree: { nodes: [{ id: "a", title: "A" }], edges: [] },
			settings: { profile: "math", timeboxMin: 60, timebox: { goals: [{ id: "g1", text: "Prove A", nodeIds: ["a"], status: "open" }], breaks: [[1000, null]] } },
		};
		const mathStore = memoryMathStore({ graph: graphOf([concept("a")]) });
		const chatStore: any = { getChat: () => chat, saveSettings: (_id: string, s: unknown) => { chat.settings = s; } };
		const tools = timeboxTools({ chatId: "c1", chatStore, mathStore });
		const close = async (input: unknown) => {
			const r: any = await tools.close_session!.execute("t", input as never);
			return { error: r.isError === true || r.details?.ok === false, text: r.content?.[0]?.text ?? "" };
		};

		// 0 evidence in math mode must refuse "met"
		const noEv = await close({ verdicts: [{ goalId: "g1", status: "met" }], handoff: "Done with this sitting.", teachNext: [] });
		assert.equal(noEv.error, true);

		// Credited in mathStore (e.g. same-turn record_evidence or book_exercise) succeeds even with empty chat.messages
		mathStore.appendAttempt(attempt("a", iso(T0), { chatId: "c1", outcome: "correct", hints: 0 }));
		const ok = await close({ verdicts: [{ goalId: "g1", status: "met" }], handoff: "Done with this sitting.", teachNext: [] });
		assert.equal(ok.error, false);
		assert.ok(typeof chat.settings.timebox.breaks[0][1] === "number", "open break closed on close_session");

		// Mature (non-consolidate) review still enforces owedContrasts
		const revChat: any = { id: "r1", kind: "review", messages: [], settings: { timeboxMin: 25 } };
		const revStore = memoryMathStore({
			graph: graphOf([concept("a", { confusableWith: ["b"] }), concept("b", { confusableWith: ["a"] })]),
			attempts: [
				attempt("a", iso(T0), { chatId: "prev", confusedWith: "b", outcome: "incorrect" }),
				attempt("a", iso(T0 + 5 * DAY), { chatId: "r1", source: "review", rating: 3 }),
				attempt("b", iso(T0 + 5 * DAY + 1000), { chatId: "r1", source: "review", rating: 3 }),
			],
		});
		const revTools = timeboxTools({ chatId: "r1", chatStore: { getChat: () => revChat, saveSettings: (_id: string, s: unknown) => { revChat.settings = s; } } as never, mathStore: revStore });
		const revRes: any = await revTools.close_session!.execute("t2", { verdicts: [], handoff: "Done with mature review sitting.", teachNext: [] } as never);
		assert.equal(revRes.details?.ok, false);
		assert.match(revRes.content[0].text, /Required contrast not asked yet/);
	});
});

describe("Phase 1: FSRS, review tools and answer timer", () => {
	it("conceptEvents preserves chronological order when an earlier chat is reopened after a later sitting", () => {
		const attempts = [
			attempt("a", iso(T0), { chatId: "c1", source: "teach", dimension: "K", outcome: "correct", rating: 3 }),
			attempt("a", iso(T0 + 1000), { chatId: "c1", source: "teach", dimension: "P", outcome: "correct", rating: 3 }),
			attempt("a", iso(T0 + 2 * DAY), { chatId: "c2", source: "review", dimension: "K", outcome: "correct", rating: 3 }),
			attempt("a", iso(T0 + 5 * DAY), { chatId: "c1", source: "teach", dimension: "P", outcome: "incorrect", rating: 1 }),
		];
		const { events } = conceptEvents("a", attempts, "theorem");
		const moving = events.filter((e) => e.kind === "seed" || e.kind === "review");
		assert.deepEqual(moving.map((e) => [e.kind, e.chatId]), [
			["seed", "c1"],
			["review", "c2"],
			["review", "c1"],
		]);
		assert.equal(moving[0]!.at, iso(T0 + 1000));
	});

	it("seedFor returns unverified for override-only attempts and snapshotItem marks retired items not stale", () => {
		const overrideOnly = [attempt("a", iso(T0), { outcome: "learner_override", rating: undefined })];
		assert.deepEqual(seedFor(overrideOnly), { status: "unverified" });

		const g = graphOf([concept("a", { status: "retired" })]);
		const attempts = [
			attempt("a", iso(T0), { dimension: "K", outcome: "correct", rating: 3 }),
			attempt("a", iso(T0 + 1000), { dimension: "U", outcome: "correct", rating: 3 }),
		];
		const [snap] = memoryItems(g, attempts).map((it) => snapshotItem(it, T0 + 100 * DAY));
		assert.equal(snap!.stale, false);
		assert.equal(snap!.due, false);
	});

	it("implicitEvents grants at most one implicit Hard per sitting and ignores followup-capped reviews", () => {
		const g = graphOf(
			[concept("pre"), concept("d1"), concept("d2")],
			[{ from: "pre", to: "d1" }, { from: "pre", to: "d2" }],
		);
		const seedAt = T0;
		const revAt = T0 + 5 * DAY;
		const attempts = [
			attempt("pre", iso(seedAt), { chatId: "t0", dimension: "K" }),
			attempt("pre", iso(seedAt + 1000), { chatId: "t0", dimension: "U" }),
			attempt("d1", iso(seedAt), { chatId: "t0", dimension: "K" }),
			attempt("d1", iso(seedAt + 1000), { chatId: "t0", dimension: "U" }),
			attempt("d2", iso(seedAt), { chatId: "t0", dimension: "K" }),
			attempt("d2", iso(seedAt + 1000), { chatId: "t0", dimension: "U" }),
			// d1 reviewed cleanly on U, then fails a followup -> cappedBy: "followup" (should NOT grant implicit credit)
			attempt("d1", iso(revAt), { chatId: "r1", source: "review", dimension: "U", rating: 3 }),
			attempt("d1", iso(revAt + 1000), { chatId: "r1", source: "review", role: "followup", dimension: "P", outcome: "incorrect", rating: 1 }),
			// d2 reviewed cleanly on U twice? No, in same sitting r2 both d1 and d2 clean -> pre gets at most 1 implicit in r2
			attempt("d1", iso(revAt + 2 * DAY), { chatId: "r2", source: "review", dimension: "U", rating: 3 }),
			attempt("d2", iso(revAt + 2 * DAY + 5000), { chatId: "r2", source: "review", dimension: "U", rating: 3 }),
		];
		const pre = memoryItems(g, attempts, { implicitCredit: true }).find((it) => it.id === "pre")!;
		const r1Implicit = pre.events.filter((e) => e.kind === "implicit" && e.chatId === "r1");
		const r2Implicit = pre.events.filter((e) => e.kind === "implicit" && e.chatId === "r2");
		assert.equal(r1Implicit.length, 0, "followup-capped review does not grant implicit credit");
		assert.equal(r2Implicit.length, 1, "at most one implicit credit per prerequisite per sitting");
	});

	it("firstRungFor honors depth-capped clean answers and ignores repair/retry checks", () => {
		const rung = firstRungFor({
			kind: "theorem",
			retained: ["K", "P"],
			depthMissing: [],
			events: [
				{ itemId: "a", at: iso(T0 + 2 * DAY), kind: "review", dimension: "K", rating: 2, cappedFrom: 3, cappedBy: "depth" },
				{ itemId: "a", at: iso(T0 + 3 * DAY), kind: "followup", dimension: "P", rating: 3 },
				// A repair check on K on Day 10 must NOT look newer than P on Day 3
				{ itemId: "a", at: iso(T0 + 10 * DAY), kind: "check", check: "repair", dimension: "K", rating: 3 },
			],
		}, false);
		assert.equal(rung, "K");
	});

	it("pick_items refills allow already-attempted items and retain them; record_review contrast avoids self-confusion and logs Contrast check", async () => {
		const g = graphOf([
			concept("alpha-item", { kind: "definition", confusableWith: ["beta-item"], checks: { K: "k", U: "u" } }),
			concept("beta-item", { kind: "definition", confusableWith: ["alpha-item"], checks: { K: "k", U: "u" } }),
			concept("gamma-item", { kind: "definition", checks: { K: "k", U: "u" } }),
		]);
		const mathStore = memoryMathStore({
			graph: g,
			attempts: [
				attempt("alpha-item", iso(T0), { chatId: "t0", dimension: "K" }),
				attempt("alpha-item", iso(T0 + 1000), { chatId: "t0", dimension: "U" }),
				attempt("beta-item", iso(T0), { chatId: "t0", dimension: "K" }),
				attempt("beta-item", iso(T0 + 1000), { chatId: "t0", dimension: "U" }),
				attempt("gamma-item", iso(T0), { chatId: "t0", dimension: "K" }),
				attempt("gamma-item", iso(T0 + 1000), { chatId: "t0", dimension: "U" }),
			],
		});
		const chat: any = { id: "rev1", kind: "review", messages: [], settings: { consolidate: true, timeboxMin: 25 } };
		const answer = (nodeId: string, id: string) => {
			chat.messages.push(
				{ role: "assistant", content: [{ type: "toolCall", id, name: "explain", arguments: { nodeId, conceal: true } }] },
				{ role: "toolResult", toolCallId: id, toolName: "explain", content: [{ type: "text", text: JSON.stringify({ text: "ans" }) }] },
			);
		};
		const tools = reviewTools({
			chatId: "rev1",
			chatStore: { getChat: () => chat, listChats: () => [], saveTree: (_id: string, tree: unknown) => { chat.tree = tree; } } as never,
			mathStore,
			now: () => T0 + 30 * DAY,
		});
		await tools.pickItems.execute("p1", { itemIds: ["alpha-item", "beta-item"] });
		answer("alpha-item", "e1");
		const g1: any = await tools.recordReview.execute("r1", { nodeId: "alpha-item", dimension: "K", outcome: "correct", hints: 0, question: "q1", note: "n" });
		assert.equal(g1.details.scheduleRating, "Hard");
		assert.equal(g1.details.cappedBy, "depth");

		// Refill with already-asked alpha-item (no longer due) + new gamma-item succeeds without override
		const refill: any = await tools.pickItems.execute("p2", { itemIds: ["gamma-item"] });
		assert.equal(refill.isError, undefined);
		assert.ok(chat.tree.nodes.some((n: { id: string }) => n.id === "alpha-item"), "already-attempted item retained on refill");

		// Re-pick alpha + beta and test contrast with confusedWith === pairWith
		await tools.pickItems.execute("p3", { itemIds: ["alpha-item", "beta-item", "gamma-item"] });
		answer("beta-item", "e2");
		await tools.recordReview.execute("r2", { nodeId: "beta-item", dimension: "K", outcome: "correct", hints: 0, question: "q2", note: "n" });
		const contrast: any = await tools.recordReview.execute("r3", {
			nodeId: "alpha-item", dimension: "U", outcome: "incorrect", hints: 0, question: "contrast", note: "swapped",
			check: "contrast", pairWith: "beta-item", confusedWith: "beta-item",
		});
		assert.match(contrast.details.instruction, /Contrast check logged/);
		const pairRow = mathStore.attempts().find((a) => a.id === "r3#pair")!;
		assert.equal(pairRow.conceptId, "beta-item");
		assert.equal(pairRow.confusedWith, "alpha-item", "no self-confusion on partner row");
	});

	it("answerTimerKey supports optional chatId scoping", () => {
		assert.equal(answerTimerKey("call_1"), "lh:answer-timer:call_1");
		assert.equal(answerTimerKey("call_1", "chat_a"), "lh:answer-timer:chat_a:call_1");
		assert.notEqual(answerTimerKey("call_1", "chat_a"), answerTimerKey("call_1", "chat_b"));
	});
});

describe("Phase 1: update_concept creation, probe_done latch, practice guards, CONVERSATION_TOOL_NAMES & MCP security", () => {
	it("update_concept creates a new look-alike concept when title, kind and statement are valid", async () => {
		const mathStore = memoryMathStore({ graph: graphOf([concept("flux-integral")]) });
		const tool = updateConceptTool({ chatId: "rev1", chatStore: { getChat: () => null } as never, mathStore });
		const missingFields = await tool.execute("u1", { conceptId: "surface-area-element" });
		assert.match(JSON.stringify(missingFields), /pass title, kind and statement/);
		const created: any = await tool.execute("u2", {
			conceptId: "surface-area-element",
			title: "Surface area element",
			kind: "definition",
			statement: "dS = ||r_u × r_v|| du dv for a smooth parametrized surface.",
			confusableWith: ["flux-integral"],
		});
		assert.equal(created.details.ok, true);
		assert.equal(created.details.created, true);
		assert.ok(mathStore.graph().concepts["surface-area-element"]);
		assert.deepEqual(mathStore.graph().concepts["flux-integral"]!.confusableWith, ["surface-area-element"]);
	});

	it("probe_done rejects a second call in the same turn", async () => {
		const delivered: unknown[] = [];
		const tools = probeDoneTool({
			chatId: "c1",
			chatStore: { getChat: () => ({ id: "c1", messages: [] }) } as never,
			deliver: (s) => delivered.push(s),
		});
		const input = { strands: [{ strand: "s", assessment: "a" }] };
		const first: any = await tools.probe_done!.execute("p1", input);
		const second: any = await tools.probe_done!.execute("p2", input);
		assert.equal(first.details.ok, true);
		assert.equal(second.details.ok, false);
		assert.equal(delivered.length, 1);
	});

	it("practice tools guard null args, preserve invalid non-array target for validation, and reject dismissed outcome", async () => {
		const gate: PracticeGate = { problemActive: true };
		const pTool = problemTool(gate, () => [{ id: "n1", name: "N1", statement: "S", aliases: [], createdAt: "", provenance: [] }]);
		assert.equal(pTool.prepareArguments!(null), null);
		assert.deepEqual(pTool.prepareArguments!({ statement: "s", solution: "sol", target: "n1" }), { statement: "s", solution: "sol", target: "n1" });
		const cTool = concludeTool(gate);
		const dismissed: any = await cTool.execute("c1", { outcome: "dismissed", verdict: "v", rung: null, missClass: null, retest: false });
		assert.equal(dismissed.isError, true);
		assert.equal(gate.problemActive, true);
	});

	it("CONVERSATION_TOOL_NAMES includes show_image and fork builtins", () => {
		for (const name of ["show_image", "record_evidence", "update_concept", "set_goals", "close_session", "due_items", "pick_items", "record_review", "book_item", "book_exercise"]) {
			assert.ok((CONVERSATION_TOOL_NAMES as readonly string[]).includes(name), `missing ${name}`);
		}
	});

	it("MCP validation rejects URL credentials, control chars, and disambiguates >64-char tool names", () => {
		const badUrl = parseMcpServerFields({ name: "srv", enabled: true, transport: { type: "http", url: "https://user:pass@example.com/mcp" }, agents: ["teacher"] });
		assert.equal(badUrl.ok, false);
		const badCmd = parseMcpServerFields({ name: "srv", enabled: true, transport: { type: "stdio", command: "node\0evil", args: [] }, agents: ["teacher"] });
		assert.equal(badCmd.ok, false);
		const badHeader = parseMcpSecrets({ headers: { Authorization: "Bearer ok\r\nX-Injected: 1" } });
		assert.equal(badHeader.ok, false);
		const badEnv = parseMcpSecrets({ env: { TOKEN: "a\0b" } });
		assert.equal(badEnv.ok, false);

		const a = mcpToolName("very_long_server_name_1234567890", "tool_with_a_very_long_shared_prefix_alpha");
		const b = mcpToolName("very_long_server_name_1234567890", "tool_with_a_very_long_shared_prefix_beta");
		assert.ok(a.length <= 64 && b.length <= 64);
		assert.notEqual(a, b, "truncated MCP tool names must not collide");
	});
});
