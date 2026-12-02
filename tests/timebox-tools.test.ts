import { test } from "node:test";
import assert from "node:assert/strict";
import { timeboxTools } from "../src/agent/tools/timebox.ts";
import { attempt, concept, graphOf, memoryMathStore } from "./math-store-fixture.ts";

function setup(messages: unknown[] = []) {
	const chat: any = { id: "c1", messages, tree: { nodes: [{ id: "a", title: "A" }, { id: "b", title: "B" }], edges: [] }, settings: { timeboxMin: 60 } };
	const chatStore: any = { getChat: () => chat, saveSettings: (_id: string, s: unknown) => { chat.settings = s; } };
	const tools = timeboxTools({ chatId: "c1", chatStore });
	const call = async (name: string, input: unknown) => {
		const r: any = await tools[name]!.execute("t", input as never);
		return { error: r.isError === true || r.details?.ok === false, text: r.content?.[0]?.text ?? "" };
	};
	return { chat, call };
}

const evidence = (nodeId: string, outcome: string) => [
	{ role: "assistant", content: [{ type: "toolCall", id: `e-${nodeId}`, name: "record_evidence", arguments: { nodeId, dimension: "K", outcome, hints: 0, note: "n" } }] },
	{ role: "toolResult", toolCallId: `e-${nodeId}`, toolName: "record_evidence", content: [{ type: "text", text: "{\"ok\":true}" }], details: { ok: true }, isError: false },
];

test("set_goals needs plan slugs and the learner's agreement to change", async () => {
	const { chat, call } = setup();
	assert.equal((await call("set_goals", { goals: [{ id: "g1", text: "Prove A", nodeIds: ["zz"] }] })).error, true);
	assert.equal((await call("set_goals", { goals: [{ id: "g1", text: "Prove A", nodeIds: ["a"] }] })).error, false);
	assert.equal(chat.settings.timebox.goals[0].status, "open");
	assert.equal((await call("set_goals", { goals: [{ id: "g2", text: "Prove B", nodeIds: ["b"] }] })).error, true);
	assert.equal((await call("set_goals", { goals: [{ id: "g2", text: "Prove B", nodeIds: ["b"] }], learnerAgreed: true })).error, false);
});

test("close_session refuses an unbacked \"met\" and closes with verdicts and a hand-off", async () => {
	const { chat, call } = setup([...evidence("a", "correct"), ...evidence("b", "partial")]);
	await call("set_goals", { goals: [{ id: "g1", text: "Prove A", nodeIds: ["a"] }, { id: "g2", text: "Prove B", nodeIds: ["b"] }] });
	const handoff = "A holds; B fragile (unjustified_step). Next: B from the chart.";
	assert.equal((await call("close_session", { verdicts: [{ goalId: "g1", status: "met" }], handoff, teachNext: [] })).error, true, "a verdict per goal");
	assert.equal((await call("close_session", { verdicts: [{ goalId: "g1", status: "met" }, { goalId: "g2", status: "met" }], handoff, teachNext: [] })).error, true, "b has no credited evidence");
	assert.equal((await call("close_session", { verdicts: [{ goalId: "g1", status: "met" }, { goalId: "g2", status: "partial" }], handoff, teachNext: [] })).error, false);
	assert.ok(chat.settings.timebox.closedAt);
	assert.deepEqual(chat.settings.timebox.goals.map((g: any) => g.status), ["met", "partial"]);
	assert.equal((await call("set_goals", { goals: [{ id: "g3", text: "x y z", nodeIds: ["a"] }], learnerAgreed: true })).error, true, "closed");
});

test("close_session: \"met\" needs credited evidence on every node of the goal", async () => {
	const { call } = setup(evidence("a", "correct"));
	await call("set_goals", { goals: [{ id: "g1", text: "Prove A and B", nodeIds: ["a", "b"] }] });
	const handoff = "A holds; B was never taught. Next: B.";
	const refused = await call("close_session", { verdicts: [{ goalId: "g1", status: "met" }], handoff, teachNext: [] });
	assert.equal(refused.error, true, "b has no evidence");
	assert.match(refused.text, /Missing: g1 \(b\)/);
	assert.equal((await call("close_session", { verdicts: [{ goalId: "g1", status: "partial" }], handoff, teachNext: [] })).error, false);
});

test("close_session in a consolidation sitting needs a close check per attempted item", async () => {
	const chat: any = { id: "c1", kind: "review", messages: [], settings: { timeboxMin: 25, consolidate: true } };
	const chatStore: any = { getChat: () => chat, saveSettings: (_id: string, s: unknown) => { chat.settings = s; } };
	const mathStore = memoryMathStore({ attempts: [
		attempt("a", "2026-11-21T03:00:00Z", { chatId: "c1", source: "consolidate", rating: 3 }),
		attempt("b", "2026-11-21T03:05:00Z", { chatId: "c1", source: "consolidate", rating: 2 }),
		attempt("a", "2026-11-21T03:10:00Z", { chatId: "c1", source: "consolidate", role: "check", check: "close", rating: 3 }),
	] });
	const tools = timeboxTools({ chatId: "c1", chatStore, mathStore });
	const close = async (input: unknown) => { const r: any = await tools.close_session!.execute("t", input as never); return { error: r.isError === true || r.details?.ok === false, text: r.content?.[0]?.text ?? "" }; };
	const handoff = "a holds; b fragile. Next: b from the statement.";
	const refused = await close({ verdicts: [], handoff, teachNext: [] });
	assert.equal(refused.error, true);
	assert.match(refused.text, /yet on: b\./);
	assert.equal((await close({ verdicts: [], handoff, teachNext: [], closeChecksSkipped: "The learner stopped before b's close check." })).error, false);
});

test("close_session in a consolidation sitting asks a required contrast (a pair confused before) first", async () => {
	const chat: any = { id: "c1", kind: "review", messages: [], settings: { timeboxMin: 25, consolidate: true } };
	const chatStore: any = { getChat: () => chat, saveSettings: (_id: string, s: unknown) => { chat.settings = s; } };
	const graph = graphOf([concept("a", { confusableWith: ["b"] }), concept("b", { confusableWith: ["a"] })]);
	const sitting = (id: string, at: string, extra = {}) => attempt(id, at, { chatId: "c1", source: "consolidate", rating: 3, ...extra });
	const mathStore = memoryMathStore({ graph, attempts: [
		attempt("a", "2026-11-19T03:00:00Z", { confusedWith: "b", outcome: "incorrect" }),
		sitting("a", "2026-11-21T03:00:00Z"), sitting("b", "2026-11-21T03:05:00Z"),
		sitting("a", "2026-11-21T03:10:00Z", { role: "check", check: "close" }), sitting("b", "2026-11-21T03:11:00Z", { role: "check", check: "close" }),
	] });
	const tools = timeboxTools({ chatId: "c1", chatStore, mathStore });
	const close = async (input: unknown) => { const r: any = await tools.close_session!.execute("t", input as never); return { error: r.isError === true || r.details?.ok === false, text: r.content?.[0]?.text ?? "" }; };
	const handoff = "a and b hold alone; still swapped side by side.";
	const refused = await close({ verdicts: [], handoff, teachNext: [] });
	assert.equal(refused.error, true);
	assert.match(refused.text, /Required contrast not asked yet: a vs b/);
	mathStore.appendAttempt(sitting("b", "2026-11-21T03:12:00Z", { role: "check", check: "contrast", pairWith: "a", dimension: "U" }));
	assert.equal((await close({ verdicts: [], handoff, teachNext: [] })).error, false);
});

test("close_session: contrastSkipped lets a sitting close without the required contrast", async () => {
	const chat: any = { id: "c1", kind: "review", messages: [], settings: { timeboxMin: 25, consolidate: true } };
	const chatStore: any = { getChat: () => chat, saveSettings: (_id: string, s: unknown) => { chat.settings = s; } };
	const graph = graphOf([concept("a", { confusableWith: ["b"] }), concept("b", { confusableWith: ["a"] })]);
	const mathStore = memoryMathStore({ graph, attempts: [
		attempt("a", "2026-11-19T03:00:00Z", { confusedWith: "b", outcome: "incorrect" }),
		attempt("a", "2026-11-21T03:00:00Z", { chatId: "c1", source: "consolidate" }), attempt("b", "2026-11-21T03:05:00Z", { chatId: "c1", source: "consolidate" }),
	] });
	const tools = timeboxTools({ chatId: "c1", chatStore, mathStore });
	const r: any = await tools.close_session!.execute("t", { verdicts: [], handoff: "Time ran out before the pair.", teachNext: [], closeChecksSkipped: "Time ran out.", contrastSkipped: "Time ran out before a vs b." } as never);
	assert.notEqual(r.details?.ok, false);
});
