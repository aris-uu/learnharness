/**
 * The math data — fs adapter for core/math-concepts.ts's MathStore
 * (docs/global-concepts-plan.md §2):
 *   data/math/concepts.json    the concept graph, written whole (atomic)
 *   data/math/attempts.jsonl   every graded attempt, append-only
 *   data/math/unverified.jsonl old `assumed` notes (migration only, never scheduled)
 *   data/math/merges.jsonl     one line per concept merge (audit)
 * Corrupt lines are skipped, never guessed at. A corrupt concepts file is an
 * error, not an empty graph: silently starting over would orphan the log.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import {
	DEFAULT_MATH_OPTIONS, emptyConceptGraph, isAttempt, isConceptGraph, isUnverifiedNote,
	type Attempt, type ConceptGraph, type MathOptions, type MathStore, type UnverifiedNote,
} from "../core/math-concepts.ts";
import { isGapEvent, rewriteGapEventConcept, type GapEvent } from "../core/math-gaps.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export const MATH_DIR = path.join(/* turbopackIgnore: true */ PATHS.data, "math");

export interface MathFiles { concepts: string; attempts: string; unverified: string; gaps: string; merges: string; options: string }
export const mathFiles = (dir: string): MathFiles => ({
	options: path.join(dir, "options.json"),
	concepts: path.join(dir, "concepts.json"),
	attempts: path.join(dir, "attempts.jsonl"),
	unverified: path.join(dir, "unverified.jsonl"),
	gaps: path.join(dir, "gaps.jsonl"),
	merges: path.join(dir, "merges.jsonl"),
});

function readLines<T>(file: string, guard: (v: unknown) => v is T & { id: string }): T[] {
	let text: string;
	try { text = fs.readFileSync(file, "utf-8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	const seen = new Set<string>();
	const out: T[] = [];
	let skipped = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try { parsed = JSON.parse(line); } catch { skipped++; continue; }
		if (!guard(parsed)) { skipped++; continue; }
		if (seen.has(parsed.id)) continue;
		seen.add(parsed.id);
		out.push(parsed);
	}
	if (skipped > 0) console.warn(`[math-store] Skipped ${skipped} malformed line(s) in ${file}.`);
	return out;
}

function readGapLines(file: string): GapEvent[] {
	let text: string;
	try { text = fs.readFileSync(file, "utf-8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	const seenIds = new Set<string>();
	const out: GapEvent[] = [];
	let skipped = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try { parsed = JSON.parse(line); } catch { skipped++; continue; }
		if (!isGapEvent(parsed)) { skipped++; continue; }
		if (parsed.id) {
			if (seenIds.has(parsed.id)) continue;
			seenIds.add(parsed.id);
		}
		out.push(parsed);
	}
	if (skipped > 0) console.warn(`[math-store] Skipped ${skipped} malformed line(s) in ${file}.`);
	return out;
}

const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

function statKey(file: string): string | null {
	try {
		const s = fs.statSync(file);
		return `${s.mtimeMs}:${s.size}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export function createMathStore(dir: string): MathStore & { logMerge(entry: Record<string, unknown>): void; files: MathFiles } {
	const files = mathFiles(dir);
	let optionsCache: { key: string | null; value: MathOptions } | null = null;
	let graphCache: { key: string | null; value: ConceptGraph } | null = null;
	let attemptsCache: { key: string | null; value: Attempt[] } | null = null;
	let unverifiedCache: { key: string | null; value: UnverifiedNote[] } | null = null;
	let gapsCache: { key: string | null; value: GapEvent[] } | null = null;

	const writeLines = (file: string, rows: readonly unknown[]) => {
		fs.mkdirSync(dir, { recursive: true });
		writeFileAtomicSync(file, jsonl(rows), { allowInPlaceFallback: true });
	};
	const graph = (): ConceptGraph => {
		const key = statKey(files.concepts);
		if (graphCache && graphCache.key === key) return structuredClone(graphCache.value);
		if (key === null) {
			const empty = emptyConceptGraph();
			graphCache = { key: null, value: empty };
			return structuredClone(empty);
		}
		const text = fs.readFileSync(files.concepts, "utf-8");
		const parsed: unknown = JSON.parse(text);
		if (!isConceptGraph(parsed)) throw new Error(`${files.concepts} is not a valid concept graph (format 1). Restore it from a backup; refusing to start an empty one.`);
		graphCache = { key, value: parsed };
		return structuredClone(parsed);
	};
	const attempts = (): Attempt[] => {
		const key = statKey(files.attempts);
		if (attemptsCache && attemptsCache.key === key) return structuredClone(attemptsCache.value);
		const rows = key === null ? [] : readLines<Attempt>(files.attempts, isAttempt);
		attemptsCache = { key, value: rows };
		return structuredClone(rows);
	};
	const unverified = (): UnverifiedNote[] => {
		const key = statKey(files.unverified);
		if (unverifiedCache && unverifiedCache.key === key) return structuredClone(unverifiedCache.value);
		const rows = key === null ? [] : readLines<UnverifiedNote>(files.unverified, isUnverifiedNote);
		unverifiedCache = { key, value: rows };
		return structuredClone(rows);
	};
	const gaps = (): GapEvent[] => {
		const key = statKey(files.gaps);
		if (gapsCache && gapsCache.key === key) return structuredClone(gapsCache.value);
		const rows = key === null ? [] : readGapLines(files.gaps);
		gapsCache = { key, value: rows };
		return structuredClone(rows);
	};
	return {
		files,
		options() {
			const key = statKey(files.options);
			if (optionsCache && optionsCache.key === key) return { ...optionsCache.value };
			let value: MathOptions;
			try {
				const raw = key === null ? {} : JSON.parse(fs.readFileSync(files.options, "utf-8")) as Partial<MathOptions>;
				value = { ...DEFAULT_MATH_OPTIONS, ...(typeof raw.implicitCredit === "boolean" ? { implicitCredit: raw.implicitCredit } : {}) };
			} catch { value = { ...DEFAULT_MATH_OPTIONS }; }
			optionsCache = { key, value };
			return { ...value };
		},
		saveOptions(next) {
			const normalized: MathOptions = { implicitCredit: next.implicitCredit === true };
			fs.mkdirSync(dir, { recursive: true });
			writeFileAtomicSync(files.options, JSON.stringify(normalized, null, "\t"), { allowInPlaceFallback: true });
			optionsCache = { key: statKey(files.options), value: normalized };
		},
		graph,
		saveGraph(next) {
			if (!isConceptGraph(next)) throw new Error(`Refusing to write an invalid concept graph to ${files.concepts}.`);
			fs.mkdirSync(dir, { recursive: true });
			writeFileAtomicSync(files.concepts, JSON.stringify(next, null, "\t"), { allowInPlaceFallback: true });
			graphCache = { key: statKey(files.concepts), value: structuredClone(next) };
		},
		attempts,
		appendAttempt(attempt) {
			if (!isAttempt(attempt)) throw new Error(`Refusing to log an invalid attempt (${(attempt as { id?: string }).id}).`);
			fs.mkdirSync(dir, { recursive: true });
			fs.appendFileSync(files.attempts, `${JSON.stringify(attempt)}\n`, "utf-8");
			attemptsCache = null;
		},
		unverified,
		gaps,
		appendGap(event) {
			if (!isGapEvent(event)) throw new Error(`Refusing to log an invalid gap event (${(event as { gapId?: string }).gapId}).`);
			fs.mkdirSync(dir, { recursive: true });
			fs.appendFileSync(files.gaps, `${JSON.stringify(event)}\n`, "utf-8");
			gapsCache = null;
		},
		rewriteConcept(from, into) {
			let changed = 0;
			let touched = false;
			const rows = attempts().map((a) => {
				const conceptId = a.conceptId === from ? into : a.conceptId;
				const nextPair = a.pairWith === from ? into : a.pairWith;
				const nextConfused = a.confusedWith === from ? into : a.confusedWith;
				const pairWith = nextPair && nextPair !== conceptId ? nextPair : undefined;
				const confusedWith = nextConfused && nextConfused !== conceptId ? nextConfused : undefined;
				if (conceptId === a.conceptId && pairWith === a.pairWith && confusedWith === a.confusedWith) return a;
				touched = true;
				if (a.conceptId === from) changed++;
				const next = { ...a, conceptId };
				if (pairWith !== undefined) next.pairWith = pairWith; else delete next.pairWith;
				if (confusedWith !== undefined) next.confusedWith = confusedWith; else delete next.confusedWith;
				return next;
			});
			if (touched) { writeLines(files.attempts, rows); attemptsCache = null; }
			const notes = unverified();
			if (notes.some((n) => n.conceptId === from)) {
				writeLines(files.unverified, notes.map((n) => (n.conceptId === from ? { ...n, conceptId: into } : n)));
				unverifiedCache = null;
			}
			const gapRows = gaps();
			let gapsTouched = false;
			const rewrittenGaps = gapRows.map((g) => {
				const res = rewriteGapEventConcept(g, from, into);
				if (res.changed) gapsTouched = true;
				return res.event;
			});
			if (gapsTouched) {
				writeLines(files.gaps, rewrittenGaps);
				gapsCache = null;
			}
			return changed;
		},
		removeChat(chatId, stillReferenced = new Set()) {
			const rows = attempts();
			const kept = rows.filter((a) => a.chatId !== chatId);
			if (kept.length !== rows.length) { writeLines(files.attempts, kept); attemptsCache = null; }
			const notes = unverified();
			const keptNotes = notes.filter((n) => n.chatId !== chatId);
			if (keptNotes.length !== notes.length) { writeLines(files.unverified, keptNotes); unverifiedCache = null; }
			const gapRows = gaps();
			const keptGaps = gapRows.filter((g) => g.chatId !== chatId);
			if (keptGaps.length !== gapRows.length) { writeLines(files.gaps, keptGaps); gapsCache = null; }
			// Concepts that chat created and nothing else touches go too.
			const g = graph();
			const used = new Set<string>();
			for (const a of kept) {
				used.add(a.conceptId);
				if (a.confusedWith) used.add(a.confusedWith);
				if (a.pairWith) used.add(a.pairWith);
			}
			for (const n of keptNotes) used.add(n.conceptId);
			for (const gap of keptGaps) {
				if (gap.conceptId) used.add(gap.conceptId);
				for (const b of gap.blocks ?? []) used.add(b);
			}
			const orphans = Object.values(g.concepts).filter((c) => c.createdIn === chatId && !used.has(c.id) && !stillReferenced.has(c.id) && !g.edges.some((e) => e.addedIn !== chatId && (e.from === c.id || e.to === c.id)));
			if (orphans.length) {
				const gone = new Set(orphans.map((c) => c.id));
				const concepts = Object.fromEntries(
					Object.entries(g.concepts)
						.filter(([id]) => !gone.has(id))
						.map(([id, c]) => {
							if (!c.confusableWith?.some((x) => gone.has(x))) return [id, c] as const;
							const filtered = c.confusableWith.filter((x) => !gone.has(x));
							const next = { ...c };
							if (filtered.length) next.confusableWith = filtered; else delete next.confusableWith;
							return [id, next] as const;
						}),
				);
				const edges = g.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to));
				const updated = { ...g, concepts, edges };
				writeFileAtomicSync(files.concepts, JSON.stringify(updated, null, "\t"), { allowInPlaceFallback: true });
				graphCache = { key: statKey(files.concepts), value: updated };
			}
			return rows.length - kept.length;
		},
		logMerge(entry) {
			fs.mkdirSync(dir, { recursive: true });
			fs.appendFileSync(files.merges, `${JSON.stringify(entry)}\n`, "utf-8");
		},
	};
}

export const mathStore = createMathStore(MATH_DIR);
