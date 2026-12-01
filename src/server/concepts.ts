/**
 * Concept operations over the wired stores (docs/global-concepts-plan.md):
 * merge (a direct rewrite of every reference, no alias), retire/unretire and
 * the math options. The Memory page and course grouping call these.
 */
import { rewriteChat, nodeIdsOfChat, rewriteTree } from "../core/concept-rewrite.ts";
import { mergeInGraph, type ConceptGraph, type MathOptions } from "../core/math-concepts.ts";
import type { ChatSettings } from "../core/contracts.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";

export class ConceptError extends Error {}

/** Validate a concept merge before writing any store. */
export function validateConceptMerge(from: string, into: string): void {
	if (from === into) throw new ConceptError("A concept cannot be merged into itself.");
	const graph = stores.mathStore.graph();
	const concepts = !!graph.concepts[from];
	if (concepts && !graph.concepts[into]) throw new ConceptError(`No concept "${into}".`);
	for (const course of stores.courseStore.list()) {
		if (!course.book) continue;
		const entries = Object.entries(course.book.bindings);
		const fromItem = entries.find(([, b]) => b.conceptId === from);
		const intoItem = entries.find(([itemId, b]) => b.conceptId === into && itemId !== fromItem?.[0]);
		if (fromItem && intoItem) {
			throw new ConceptError(`Cannot merge "${from}" into "${into}": book course "${course.title}" already binds separate items (${fromItem[0]} and ${intoItem[0]}) to both.`);
		}
	}
	for (const summary of stores.chatStore.listChats()) {
		if (!isTurnRunning(summary.id)) continue;
		const chat = stores.chatStore.getChat(summary.id);
		if (chat && nodeIdsOfChat({ messages: chat.messages, tree: chat.tree, goals: chat.settings?.timebox?.goals }).has(from)) {
			throw new ConceptError(`Cannot merge "${from}" while session "${chat.title}" is running. Wait for the turn to settle and try again.`);
		}
	}
}

/**
 * Merge concept `from` into `into`: the attempt log, the concept graph, every
 * chat that names `from` (tree, tool-call arguments, goals) and every course
 * map and book binding are rewritten, and one audit line goes to
 * math/merges.jsonl. `into` keeps its own scope.
 */
export function mergeConcepts(from: string, into: string, options: { reason?: string } = {}): { attempts: number; chats: string[]; courses: string[] } {
	validateConceptMerge(from, into);
	const graph = stores.mathStore.graph();
	// Standard-mode plan nodes are not concepts: grouping still renames them in chats and courses.
	const concepts = !!graph.concepts[from];
	const map = new Map([[from, into]]);
	const chats: string[] = [];
	for (const summary of stores.chatStore.listChats()) {
		const chat = stores.chatStore.getChat(summary.id);
		const goals = chat?.settings?.timebox?.goals;
		if (!chat || !nodeIdsOfChat({ messages: chat.messages, tree: chat.tree, goals }).has(from)) continue;
		const out = rewriteChat({ messages: chat.messages, ...(chat.tree ? { tree: chat.tree } : {}), ...(goals ? { goals: goals as never } : {}) }, map);
		if (!out.changed) continue;
		stores.chatStore.saveMessages(chat.id, out.messages as LhMessage[]);
		if (out.tree) stores.chatStore.saveTree(chat.id, out.tree);
		if (out.goals && chat.settings?.timebox) {
			const settings: ChatSettings = { ...chat.settings, timebox: { ...chat.settings.timebox, goals: out.goals as never } };
			stores.chatStore.saveSettings(chat.id, settings);
		}
		chats.push(chat.id);
	}
	const courses: string[] = [];
	for (const course of stores.courseStore.list()) {
		const bindingHit = !!course.book && Object.values(course.book.bindings).some((b) => b.conceptId === from);
		const names = bindingHit || course.map.nodes.some((n) => n.id === from) || course.mapHistory.some((h) => h.tree.nodes.some((n) => n.id === from)) ||
			course.sittings.some((s) => s.goals.some((g) => g.nodeIds.includes(from)));
		if (!names) continue;
		const book = course.book && bindingHit
			? {
				...course.book,
				bindings: Object.fromEntries(Object.entries(course.book.bindings).map(([itemId, b]) => [itemId, b.conceptId === from ? { ...b, conceptId: into } : b])),
			}
			: course.book;
		stores.courseStore.save({
			...course,
			...(book ? { book } : {}),
			map: rewriteTree(course.map, map),
			mapHistory: course.mapHistory.map((h) => ({ ...h, tree: rewriteTree(h.tree, map) })),
			sittings: course.sittings.map((s) => ({ ...s, goals: s.goals.map((g) => ({ ...g, nodeIds: [...new Set(g.nodeIds.map((id) => (id === from ? into : id)))] })) })),
			updatedAt: new Date().toISOString(),
		});
		courses.push(course.id);
	}
	if (!concepts) return { attempts: 0, chats, courses };
	const attempts = stores.mathStore.rewriteConcept(from, into);
	stores.mathStore.saveGraph(mergeInGraph(stores.mathStore.graph(), from, into));
	stores.mathStore.logMerge({ at: new Date().toISOString(), from, into, fromConcept: graph.concepts[from], attempts, chats, courses, ...(options.reason ? { reason: options.reason } : {}) });
	return { attempts, chats, courses };
}

export function setConceptRetired(id: string, retired: boolean): void {
	const graph: ConceptGraph = stores.mathStore.graph();
	const concept = graph.concepts[id];
	if (!concept) throw new ConceptError(`No concept "${id}".`);
	stores.mathStore.saveGraph({ ...graph, concepts: { ...graph.concepts, [id]: { ...concept, status: retired ? "retired" : "active" } } });
}

export function readMathOptions(): MathOptions {
	return stores.mathStore.options();
}

export function saveMathOptions(next: Partial<MathOptions>): MathOptions {
	const merged = { ...stores.mathStore.options(), ...(typeof next.implicitCredit === "boolean" ? { implicitCredit: next.implicitCredit } : {}) };
	stores.mathStore.saveOptions(merged);
	return merged;
}

/** Concept ids other chats' plans/goals and courses (maps, history, goals, book bindings) still name. */
export function referencedConcepts(exceptChatId: string): Set<string> {
	const ids = new Set<string>();
	for (const summary of stores.chatStore.listChats()) {
		if (summary.id === exceptChatId) continue;
		const chat = stores.chatStore.getChat(summary.id);
		for (const node of chat?.tree?.nodes ?? []) ids.add(node.id);
		for (const g of chat?.settings?.timebox?.goals ?? []) for (const id of g.nodeIds) ids.add(id);
	}
	for (const course of stores.courseStore.list()) {
		for (const node of course.map.nodes) ids.add(node.id);
		for (const h of course.mapHistory) for (const node of h.tree.nodes) ids.add(node.id);
		for (const s of course.sittings) for (const g of s.goals) for (const id of g.nodeIds) ids.add(id);
		if (course.book) for (const b of Object.values(course.book.bindings)) ids.add(b.conceptId);
	}
	return ids;
}
