/**
 * Rewriting concept ids inside a chat record (docs/global-concepts-plan.md):
 * a concept merge, and the one-time migration, change ids DIRECTLY rather
 * than keeping an alias. Only structural places change: the plan tree,
 * tool-call arguments that name nodes (explain / recall / quiz /
 * record_evidence / record_review / pick_items / set_goals / plan_init,
 * including its mermaid text), plan_init's result tree, and the sitting's
 * goals. Thinking, prose and learner answers are never touched. Pure.
 */
import type { PlanTree } from "./contracts/plan.ts";
import { rewriteMermaidIds } from "./math-concepts.ts";

type Block = { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Message = { role?: string; content?: unknown; toolName?: string; details?: unknown };

/** Rename node ids in a tree: nodes that collapse onto one id keep the first, self-loops, duplicates and cycle-closing edges go. */
export function rewriteTree(tree: PlanTree, map: ReadonlyMap<string, string>): PlanTree {
	const to = (id: string) => map.get(id) ?? id;
	const seen = new Set<string>();
	const nodes = tree.nodes.flatMap((n) => {
		const id = to(n.id);
		if (seen.has(id)) return [];
		seen.add(id);
		return [{ ...n, id }];
	});
	const edgeSeen = new Set<string>();
	const out = new Map<string, Set<string>>();
	const reaches = (start: string, target: string) => {
		const stack = [start], visited = new Set<string>();
		while (stack.length) {
			const at = stack.pop()!;
			if (at === target) return true;
			if (visited.has(at)) continue;
			visited.add(at);
			for (const n of out.get(at) ?? []) stack.push(n);
		}
		return false;
	};
	const edges = tree.edges.flatMap((e) => {
		const from = to(e.from), target = to(e.to);
		const key = `${from}>${target}`;
		if (from === target || edgeSeen.has(key) || reaches(target, from)) return [];
		edgeSeen.add(key);
		(out.get(from) ?? out.set(from, new Set()).get(from)!).add(target);
		return [{ from, to: target }];
	});
	return { ...tree, nodes, edges };
}

const NODE_ARG_TOOLS = new Set(["explain", "recall", "quiz", "record_evidence", "record_review", "ask_user_question"]);

function rewriteIdList(list: unknown[], map: ReadonlyMap<string, string>, exclude?: string): unknown[] {
	const out: unknown[] = [];
	const seen = new Set<string>();
	for (const raw of list) {
		const next = typeof raw === "string" ? map.get(raw) ?? raw : raw;
		if (typeof next === "string") {
			if (next === exclude || seen.has(next)) continue;
			seen.add(next);
		}
		out.push(next);
	}
	return out;
}

function rewriteArgs(block: Block, map: ReadonlyMap<string, string>): Record<string, unknown> | null {
	const args = block.arguments;
	if (!args || typeof args !== "object") return null;
	const to = (v: unknown) => (typeof v === "string" ? map.get(v) ?? v : v);
	let next: Record<string, unknown> | null = null;
	const set = (key: string, value: unknown) => {
		if (value === args[key]) return;
		next ??= { ...args };
		next[key] = value;
	};
	const del = (key: string) => {
		if (!(key in args)) return;
		next ??= { ...args };
		delete next[key];
	};
	const selfId = typeof args.nodeId === "string" ? (map.get(args.nodeId) ?? args.nodeId) : undefined;
	if (NODE_ARG_TOOLS.has(block.name ?? "") && typeof args.nodeId === "string") set("nodeId", to(args.nodeId));
	if (block.name === "record_evidence" || block.name === "record_review") {
		if (typeof args.confusedWith === "string") {
			const c = to(args.confusedWith) as string;
			if (c === selfId) del("confusedWith");
			else set("confusedWith", c);
		}
		if (typeof args.pairWith === "string") {
			const p = to(args.pairWith) as string;
			if (p === selfId) del("pairWith");
			else set("pairWith", p);
		}
	}
	if (block.name === "update_concept") {
		const cid = typeof args.conceptId === "string" ? (map.get(args.conceptId) ?? args.conceptId) : undefined;
		if (typeof args.conceptId === "string") set("conceptId", to(args.conceptId));
		if (Array.isArray(args.confusableWith)) {
			const list = rewriteIdList(args.confusableWith, map, cid);
			if (JSON.stringify(list) !== JSON.stringify(args.confusableWith)) set("confusableWith", list);
		}
	}
	if (block.name === "plan_init") {
		if (typeof args.mermaid === "string") set("mermaid", rewriteMermaidIds(args.mermaid, map));
		if (Array.isArray(args.concepts)) {
			const concepts = (args.concepts as Array<Record<string, unknown>>).map((c) => (typeof c?.id === "string" && map.has(c.id) ? { ...c, id: map.get(c.id) } : c));
			if (concepts.some((c, i) => c !== (args.concepts as unknown[])[i])) set("concepts", concepts);
		}
		if (Array.isArray(args.bookItems)) {
			const items = (args.bookItems as Array<Record<string, unknown>>).map((it) => {
				if (!it || typeof it !== "object") return it;
				const cid = typeof it.conceptId === "string" && map.has(it.conceptId) ? map.get(it.conceptId) : it.conceptId;
				const vof = typeof it.variantOf === "string" && map.has(it.variantOf) ? map.get(it.variantOf) : it.variantOf;
				return cid !== it.conceptId || vof !== it.variantOf ? { ...it, ...(cid !== undefined ? { conceptId: cid } : {}), ...(vof !== undefined ? { variantOf: vof } : {}) } : it;
			});
			if (items.some((it, i) => it !== (args.bookItems as unknown[])[i])) set("bookItems", items);
		}
	}
	if (block.name === "pick_items") {
		for (const key of ["itemIds", "warmUps", "contrastPartners"] as const) {
			if (Array.isArray(args[key])) {
				const ids = rewriteIdList(args[key] as unknown[], map);
				if (JSON.stringify(ids) !== JSON.stringify(args[key])) set(key, ids);
			}
		}
	}
	if (block.name === "set_goals" && Array.isArray(args.goals)) {
		const goals = (args.goals as Array<Record<string, unknown>>).map((g) => Array.isArray(g?.nodeIds) ? { ...g, nodeIds: [...new Set((g.nodeIds as unknown[]).map(to))] } : g);
		if (JSON.stringify(goals) !== JSON.stringify(args.goals)) set("goals", goals);
	}
	if (block.name === "book_exercise" && args.grade && typeof args.grade === "object") {
		const grade = args.grade as Record<string, unknown>;
		if (Array.isArray(grade.concepts)) {
			const concepts = rewriteIdList(grade.concepts, map);
			if (JSON.stringify(concepts) !== JSON.stringify(grade.concepts)) set("grade", { ...grade, concepts });
		}
	}
	return next;
}

export interface ChatRewrite<M> {
	messages: M[];
	tree?: PlanTree;
	goals?: Array<{ nodeIds: string[] } & Record<string, unknown>>;
	changed: boolean;
}

/** Rewrite one chat's node ids. `goals` is the sitting's stored goal list (settings.timebox.goals). */
export function rewriteChat<M>(chat: { messages: readonly M[]; tree?: PlanTree; goals?: ReadonlyArray<{ nodeIds: string[] } & Record<string, unknown>> }, map: ReadonlyMap<string, string>): ChatRewrite<M> {
	if (map.size === 0) return { messages: [...chat.messages], ...(chat.tree ? { tree: chat.tree } : {}), changed: false };
	let changed = false;
	const messages = (chat.messages as readonly Message[]).map((raw) => {
		if (raw?.role === "assistant" && Array.isArray(raw.content)) {
			let content: Block[] | null = null;
			(raw.content as Block[]).forEach((block, i) => {
				if (block?.type !== "toolCall") return;
				const args = rewriteArgs(block, map);
				if (!args) return;
				content ??= [...(raw.content as Block[])];
				content[i] = { ...block, arguments: args };
			});
			if (content) { changed = true; return { ...raw, content }; }
			return raw;
		}
		if (raw?.role === "toolResult" && (raw.toolName === "plan_init" || raw.toolName === "pick_items")) {
			const details = raw.details as { tree?: PlanTree } | undefined;
			if (details?.tree?.nodes) {
				const tree = rewriteTree(details.tree, map);
				if (JSON.stringify(tree) !== JSON.stringify(details.tree)) { changed = true; return { ...raw, details: { ...details, tree } }; }
			}
		}
		return raw;
	}) as M[];
	let tree = chat.tree;
	if (tree) {
		const next = rewriteTree(tree, map);
		if (JSON.stringify(next) !== JSON.stringify(tree)) { changed = true; tree = next; }
	}
	let goals = chat.goals ? [...chat.goals] : undefined;
	if (goals) {
		const next = goals.map((g) => ({ ...g, nodeIds: [...new Set(g.nodeIds.map((id) => map.get(id) ?? id))] }));
		if (JSON.stringify(next) !== JSON.stringify(goals)) { changed = true; goals = next; }
	}
	return { messages, ...(tree ? { tree } : {}), ...(goals ? { goals } : {}), changed };
}

/** Every node id a chat names (tree, goals, tool-call arguments and plan_init results), for finding what a merge touches. */
export function nodeIdsOfChat(chat: { messages: readonly unknown[]; tree?: PlanTree; goals?: ReadonlyArray<{ nodeIds?: readonly string[] }> }): Set<string> {
	const ids = new Set<string>(chat.tree?.nodes.map((n) => n.id) ?? []);
	const add = (v: unknown) => { if (typeof v === "string") ids.add(v); };
	const addAll = (list: unknown) => { if (Array.isArray(list)) for (const v of list) add(v); };
	for (const g of chat.goals ?? []) addAll(g.nodeIds);
	for (const raw of chat.messages as Message[]) {
		if (raw?.role === "toolResult" && (raw.toolName === "plan_init" || raw.toolName === "pick_items")) {
			const details = raw.details as { tree?: PlanTree } | undefined;
			for (const n of details?.tree?.nodes ?? []) add(n.id);
			continue;
		}
		if (raw?.role !== "assistant" || !Array.isArray(raw.content)) continue;
		for (const block of raw.content as Block[]) {
			if (block?.type !== "toolCall" || !block.arguments || typeof block.arguments !== "object") continue;
			const args = block.arguments;
			add(args.nodeId);
			add(args.conceptId);
			add(args.confusedWith);
			add(args.pairWith);
			addAll(args.confusableWith);
			addAll(args.itemIds);
			addAll(args.warmUps);
			addAll(args.contrastPartners);
			if (Array.isArray(args.concepts)) for (const c of args.concepts as Array<{ id?: unknown }>) add(c?.id);
			if (Array.isArray(args.bookItems)) {
				for (const it of args.bookItems as Array<{ conceptId?: unknown; variantOf?: unknown }>) {
					add(it?.conceptId);
					add(it?.variantOf);
				}
			}
			if (Array.isArray(args.goals)) for (const g of args.goals as Array<{ nodeIds?: unknown }>) addAll(g?.nodeIds);
			if (args.grade && typeof args.grade === "object") addAll((args.grade as { concepts?: unknown }).concepts);
			if (typeof args.mermaid === "string") {
				for (const line of args.mermaid.split("\n")) {
					for (const part of line.split(/(-->|==>|-\.->)/)) {
						const m = /^\s*([^\s()[\]]+)/.exec(part);
						if (m && m[1] !== "graph" && m[1] !== "flowchart") add(m[1]);
					}
				}
			}
		}
	}
	return ids;
}
