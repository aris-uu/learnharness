/**
 * Memory metrics for tools/lh-analysis (consolidation plan C7), read only:
 *
 *   npx tsx scripts/memory-metrics.ts [--data-dir <dir>]   → JSON on stdout
 *
 * For each schedule-moving event, the concept's stage just BEFORE it
 * (learning / mature / relearning), so pass rates are by stage at the time
 * of the attempt; time from a concept's first attempt to maturity; and the
 * lapse rate of mature concepts (an Again on a mature concept); and depth
 * coverage (docs/depth-and-contrast-plan.md A7): how many scheduled concepts
 * hold their kind's depth target after teaching, what is missing, and the
 * dimension mix of schedule-moving reviews.
 */
import path from "node:path";
import { createMathStore } from "../src/store/math.ts";
import { createFsrsWeightsStore } from "../src/store/fsrs-weights.ts";
import { MATURE_STABILITY_DAYS, memoryItems } from "../src/core/memory/items.ts";
import { daysTo90, rateFsrs, type FsrsState } from "../src/core/memory/fsrs.ts";

const args = process.argv.slice(2);
const i = args.indexOf("--data-dir");
const dir = path.resolve(i >= 0 ? args[i + 1]! : path.join(process.env.APPDATA ?? "", "LearnHarness", "data"));
const mathDir = path.join(dir, "math");
const store = createMathStore(mathDir);
const weights = createFsrsWeightsStore(path.join(mathDir, "fsrs-weights.json")).read();
const implicitCredit = store.options().implicitCredit;
const attempts = store.attempts();
const graph = store.graph();
const DAY = 86_400_000;

type Stage = "learning" | "mature" | "relearning";
const byStage: Record<Stage, { n: number; passed: number; again: number }> = { learning: { n: 0, passed: 0, again: 0 }, mature: { n: 0, passed: 0, again: 0 }, relearning: { n: 0, passed: 0, again: 0 } };
const toMaturity: number[] = [];
let matureConcepts = 0, lapsed = 0;
const bySource: Record<string, { n: number; passed: number }> = {};

const allItems = memoryItems(graph, attempts, { weights, implicitCredit, unverified: store.unverified() });
const ids = [...new Set(attempts.map((a) => a.conceptId))];
for (const item of allItems) {
	const own = attempts.filter((a) => a.conceptId === item.id && !a.implicit);
	if (!own.length) continue;
	let state: FsrsState | null = null;
	let everMature = false, lapsedHere = false;
	const first = Math.min(...own.map((a) => Date.parse(a.at)));
	for (const e of item.events) {
		if (e.kind !== "seed" && e.kind !== "review" && e.kind !== "implicit") continue;
		const at = Date.parse(e.at);
		if (!Number.isFinite(at)) continue;
		if (e.kind === "review" && state) {
			const stage: Stage = daysTo90(state, weights) >= MATURE_STABILITY_DAYS ? "mature" : everMature ? "relearning" : "learning";
			const b = byStage[stage];
			// Passed = what recall showed; the depth cap is policy, not a failure.
			const shown = e.depthFrom ?? e.rating;
			b.n++; if (shown >= 2) b.passed++; if (shown === 1) b.again++;
			if (stage === "mature" && e.rating === 1) lapsedHere = true;
			const src = own.find((a) => a.id === e.attemptId)?.source ?? "unknown";
			const s = bySource[src] ?? (bySource[src] = { n: 0, passed: 0 });
			s.n++; if (shown >= 2) s.passed++;
		}
		state = rateFsrs(state, e.rating, at, weights);
		if (!everMature && daysTo90(state, weights) >= MATURE_STABILITY_DAYS) { everMature = true; toMaturity.push((at - first) / DAY); }
	}
	if (everMature) { matureConcepts++; if (lapsedHere) lapsed++; }
}
// Depth coverage (A7), active concepts only.
const items = allItems.filter((item) => item.state && !item.retired);
const missingBy: Record<string, number> = {};
for (const item of items) for (const d of item.depthMissing) missingBy[d] = (missingBy[d] ?? 0) + 1;
const reviewDims: Record<string, number> = {};
let cappedByDepth = 0, cappedByContrast = 0;
for (const item of items) for (const e of item.events) {
	if (e.kind !== "review" || !e.dimension) continue;
	reviewDims[e.dimension] = (reviewDims[e.dimension] ?? 0) + 1;
	if (e.cappedBy === "depth") cappedByDepth++;
	if (e.cappedBy === "contrast") cappedByContrast++;
}
const pairSet = new Set<string>();
for (const c of Object.values(graph.concepts)) {
	for (const other of c.confusableWith ?? []) {
		if (other === c.id) continue;
		pairSet.add(c.id < other ? `${c.id}\0${other}` : `${other}\0${c.id}`);
	}
}
const confusablePairs = pairSet.size;
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
console.log(JSON.stringify({
	dataDir: dir,
	concepts: Object.keys(graph.concepts).length,
	conceptsWithAttempts: ids.length,
	reviewsByStage: byStage,
	reviewsBySource: bySource,
	maturity: { threshold: MATURE_STABILITY_DAYS, matured: toMaturity.length, medianDaysToMaturity: median(toMaturity) },
	lapses: { matureConcepts, lapsed },
	depth: { scheduled: items.length, depthComplete: items.filter((item) => item.depthMissing.length === 0).length, missingBy, reviewDims, cappedByDepth, cappedByContrast, confusablePairs },
}, null, 1));
