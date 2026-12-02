/**
 * Phase 0 — Seed and scope audit (docs/teach-ledger-plan.md §6, §8):
 *
 * Read-only scan of LearnHarness chats (hand-offs), math/attempts.jsonl (notes,
 * noRetry, repeated repairs), and math/concepts.json (confirmed scopes with
 * `checks` audited against their birth chats).
 *
 * Writes a PROPOSAL file outside the data directory (never mutates data/math/
 * unless explicitly run with `--apply <approved-proposal.json>` where entries
 * have `"approved": true`).
 *
 * Usage:
 *   npx tsx scripts/seed-gaps.ts --data <dataDir> --out <proposal.json> [--md <proposal.md>]
 *   npx tsx scripts/seed-gaps.ts --apply <approved-proposal.json> [--data <dataDir>]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createMathStore } from "../src/store/math.ts";
import { findMatchingGap, foldGaps, newGapEventId, newGapId, type GapKind, type GapSource } from "../src/core/math-gaps.ts";
import type { Attempt, Concept } from "../src/core/math-concepts.ts";
import type { MathDimension } from "../src/core/math-evidence.ts";

export interface ProposedGap {
	approved: boolean;
	kind: GapKind;
	conceptId?: string;
	dimension?: MathDimension;
	scope: string;
	source: GapSource;
	quote?: string;
	reason: string;
	blocks: string[];
	firstSeen: string;
	occurrences: number;
	evidenceRefs: string[];
}

export interface ScopeAuditEntry {
	approved: boolean;
	conceptId: string;
	title: string;
	kind: string;
	statement: string;
	checks?: Partial<Record<MathDimension, string>>;
	birthChatId: string;
	birthChatTitle?: string;
	birthEvidence: Array<{ dimension: string; outcome: string; note: string }>;
	flags: string[];
	proposedBeyondTaught?: string[];
	proposedStatement?: string;
}

export interface SeedProposal {
	generatedAt: string;
	dataDir: string;
	stats: {
		chatsScanned: number;
		handoffsScanned: number;
		attemptsScanned: number;
		conceptsTotal: number;
		confirmedWithChecks: number;
		draftScopes: number;
		untestedConcepts: number;
		proposedGaps: number;
		flaggedScopes: number;
	};
	proposedGaps: ProposedGap[];
	scopeAudits: ScopeAuditEntry[];
}

interface RawChat {
	id: string;
	title?: string;
	createdAt?: string;
	kind?: string;
	settings?: {
		timebox?: {
			handoff?: string;
			closedAt?: string;
		};
	};
	messages?: Array<{
		role?: string;
		content?: unknown;
		timestamp?: number;
	}>;
}

const TEACH_SIGNAL_RE = /\b(teach|never taught|untaught|not taught|re-?teach|unconsolidated|dropped|skip(ped)?|not claimed|counterexample|non-homeomorphism|invariant|needs? a teach)\b/i;
const UNTAUGHT_SIGNAL_RE = /\b(never taught|untaught|not taught|not in the teach|wasn't taught|was not taught)\b/i;
const DECLINED_SIGNAL_RE = /\b(dropped|not claimed|chose to skip|declined|skip it)\b/i;

function readChats(chatsDir: string): RawChat[] {
	if (!fs.existsSync(chatsDir)) return [];
	const out: RawChat[] = [];
	for (const name of fs.readdirSync(chatsDir)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(chatsDir, name), "utf-8")) as RawChat;
			if (parsed?.id) out.push(parsed);
		} catch { /* skip unreadable chat */ }
	}
	return out.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}

function extractChatText(chat: RawChat): { fullText: string; birthEvidenceByNode: Map<string, Array<{ dimension: string; outcome: string; note: string }>> } {
	const chunks: string[] = [];
	const birthEvidenceByNode = new Map<string, Array<{ dimension: string; outcome: string; note: string }>>();
	for (const msg of chat.messages ?? []) {
		if (typeof msg.content === "string") {
			chunks.push(msg.content);
			continue;
		}
		if (!Array.isArray(msg.content)) continue;
		for (const block of msg.content as Array<{ type?: string; text?: string; name?: string; arguments?: Record<string, unknown> }>) {
			if (block?.type === "text" && typeof block.text === "string") {
				chunks.push(block.text);
			} else if (block?.type === "toolCall" && block.name === "record_evidence" && block.arguments) {
				const nodeId = String(block.arguments.nodeId ?? "");
				if (nodeId) {
					const list = birthEvidenceByNode.get(nodeId) ?? birthEvidenceByNode.set(nodeId, []).get(nodeId)!;
					list.push({
						dimension: String(block.arguments.dimension ?? ""),
						outcome: String(block.arguments.outcome ?? ""),
						note: String(block.arguments.note ?? ""),
					});
				}
			}
		}
	}
	return { fullText: chunks.join("\n"), birthEvidenceByNode };
}

function splitKeywords(text: string): string[] {
	const STOP = new Set([
		"the", "and", "for", "with", "that", "this", "from", "into", "when", "what", "why", "how",
		"must", "show", "state", "give", "prove", "explain", "check", "where", "which", "does",
		"every", "each", "both", "some", "have", "been", "being", "than", "then", "also", "only",
		"not", "are", "was", "were", "has", "had", "can", "may", "will", "use", "using", "used",
		"one", "two", "its", "their", "they", "them", "about", "over", "under", "between", "such",
	]);
	return [...new Set(
		text.toLowerCase()
			.replace(/[^a-z0-9α-ω]+/g, " ")
			.split(/\s+/)
			.filter((w) => w.length >= 4 && !STOP.has(w)),
	)];
}

export function buildSeedProposal(dataDir: string): SeedProposal {
	const mathDir = path.join(dataDir, "math");
	const store = createMathStore(mathDir);
	const graph = store.graph();
	const attempts = store.attempts();
	const existingGaps = foldGaps(store.gaps());
	const chats = readChats(path.join(dataDir, "chats"));
	const chatById = new Map(chats.map((c) => [c.id, c]));

	const conceptIds = Object.keys(graph.concepts);
	const attemptsByConcept = new Map<string, Attempt[]>();
	for (const a of attempts) {
		if (a.implicit) continue;
		(attemptsByConcept.get(a.conceptId) ?? attemptsByConcept.set(a.conceptId, []).get(a.conceptId)!).push(a);
	}

	const proposals = new Map<string, ProposedGap>();
	const addProposal = (key: string, next: Omit<ProposedGap, "approved" | "occurrences" | "evidenceRefs"> & { ref: string }) => {
		const prev = proposals.get(key);
		if (prev) {
			prev.occurrences += 1;
			if (!prev.evidenceRefs.includes(next.ref)) prev.evidenceRefs.push(next.ref);
			for (const b of next.blocks) if (!prev.blocks.includes(b)) prev.blocks.push(b);
			if (next.source === "learner") prev.source = "learner";
			if (next.quote && !prev.quote) prev.quote = next.quote;
			if (next.firstSeen < prev.firstSeen) prev.firstSeen = next.firstSeen;
			return;
		}
		// Skip if already open in math/gaps.jsonl.
		if (findMatchingGap(existingGaps, { conceptId: next.conceptId, kind: next.kind, dimension: next.dimension, scope: next.scope })) return;
		proposals.set(key, {
			approved: false,
			kind: next.kind,
			...(next.conceptId ? { conceptId: next.conceptId } : {}),
			...(next.dimension ? { dimension: next.dimension } : {}),
			scope: next.scope,
			source: next.source,
			...(next.quote ? { quote: next.quote } : {}),
			reason: next.reason,
			blocks: [...new Set(next.blocks)],
			firstSeen: next.firstSeen,
			occurrences: 1,
			evidenceRefs: [next.ref],
		});
	};

	// 1. Scan attempts for repeated repairs / failed retries (R4 candidates), untaught notes, and noRetry skips.
	for (const [conceptId, list] of attemptsByConcept) {
		const repairSittings = new Set<string>();
		let lastRepairNote = "";
		let lastRepairDim: MathDimension | undefined;
		let firstRepairAt = "";
		for (const a of list) {
			if ((a.role === "check" && a.check === "repair") || (a.role === "retry" && a.rating === 1) || (a.noRetry && a.rating === 1)) {
				repairSittings.add(a.chatId);
				lastRepairNote = a.note;
				lastRepairDim = a.dimension;
				if (!firstRepairAt || a.at < firstRepairAt) firstRepairAt = a.at;
			}
			if (UNTAUGHT_SIGNAL_RE.test(a.note)) {
				const kind: GapKind = DECLINED_SIGNAL_RE.test(a.note) ? "declined" : "untaught";
				addProposal(`${kind}:${conceptId}:${a.dimension}`, {
					kind,
					conceptId,
					dimension: a.dimension,
					scope: a.note.slice(0, 180),
					source: /\b(he|she|they|learner)\s+says?\b/i.test(a.note) ? "learner" : "audit",
					reason: `Attempt note in ${a.chatId}: "${a.note.slice(0, 140)}"`,
					blocks: [conceptId],
					firstSeen: a.at,
					ref: `attempt:${a.id} (${a.chatId})`,
				});
			}
		}
		if (repairSittings.size >= 2) {
			// Check whether there was a teach session AFTER the latest repair.
			const latestRepairAt = list
				.filter((a) => (a.role === "check" && a.check === "repair") || (a.role === "retry" && a.rating === 1) || (a.noRetry && a.rating === 1))
				.map((a) => a.at)
				.sort()
				.at(-1) ?? "";
			const taughtAfter = list.some((a) => a.source === "teach" && a.at > latestRepairAt && (a.outcome === "correct" || a.outcome === "correct_slow") && a.hints <= 1);
			if (!taughtAfter) {
				addProposal(`reteach:${conceptId}`, {
					kind: "reteach",
					conceptId,
					dimension: lastRepairDim,
					scope: lastRepairNote.slice(0, 180) || `${graph.concepts[conceptId]?.title ?? conceptId}: recurring repair failure`,
					source: "audit",
					reason: `Needed repair, failed retry, or skipped retry in ${repairSittings.size} distinct sittings without a subsequent teach session.`,
					blocks: [conceptId],
					firstSeen: firstRepairAt,
					ref: `repairs:${[...repairSittings].join(",")}`,
				});
			}
		}
	}

	// 2. Scan chat hand-offs for explicit TEACH / skill / prereq signals.
	let handoffsScanned = 0;
	for (const chat of chats) {
		const handoff = chat.settings?.timebox?.handoff;
		if (!handoff) continue;
		handoffsScanned++;
		const date = (chat.settings?.timebox?.closedAt ?? chat.createdAt ?? "").slice(0, 10) || "unknown";
		for (const rawLine of handoff.split("\n")) {
			const line = rawLine.trim();
			if (!line || !TEACH_SIGNAL_RE.test(line)) continue;
			const mentionedConcepts = conceptIds.filter((id) => line.includes(id));
			if (mentionedConcepts.length > 0) {
				for (const cid of mentionedConcepts) {
					const hasAttempts = (attemptsByConcept.get(cid)?.length ?? 0) > 0;
					const kind: GapKind = UNTAUGHT_SIGNAL_RE.test(line)
						? "untaught"
						: DECLINED_SIGNAL_RE.test(line)
							? "declined"
							: !hasAttempts
								? "prereq"
								: "reteach";
					addProposal(`${kind}:${cid}`, {
						kind,
						conceptId: cid,
						scope: line.replace(/^[-*•\d.)\s]+/, "").slice(0, 200),
						source: /\blearner\s+wants?\b/i.test(line) ? "learner" : "audit",
						reason: `Flagged in hand-off of ${chat.title ?? chat.id} (${date})`,
						blocks: [cid],
						firstSeen: chat.settings?.timebox?.closedAt ?? chat.createdAt ?? new Date().toISOString(),
						ref: `handoff:${chat.id} (${date})`,
					});
				}
			} else if (/counterexample|non-homeomorphism|invariant/i.test(line)) {
				const skillKey = /counterexample/i.test(line) ? "skill:counterexamples" : "skill:non-homeomorphism-invariants";
				addProposal(skillKey, {
					kind: "skill",
					scope: line.replace(/^[-*•\d.)\s]+/, "").slice(0, 200),
					source: /counterexample/i.test(line) ? "learner" : "audit",
					reason: `Cross-cutting skill flagged in hand-off of ${chat.title ?? chat.id} (${date})`,
					blocks: [],
					firstSeen: chat.settings?.timebox?.closedAt ?? chat.createdAt ?? new Date().toISOString(),
					ref: `handoff:${chat.id} (${date})`,
				});
			}
		}
	}

	// 3. Audit every confirmed concept that has `checks` against its birth chat & attempt history (§6, §9.2).
	const chatTextCache = new Map<string, ReturnType<typeof extractChatText>>();
	const getChatText = (chatId: string) => {
		const cached = chatTextCache.get(chatId);
		if (cached) return cached;
		const chat = chatById.get(chatId);
		const parsed = chat ? extractChatText(chat) : { fullText: "", birthEvidenceByNode: new Map() };
		chatTextCache.set(chatId, parsed);
		return parsed;
	};

	const scopeAudits: ScopeAuditEntry[] = [];
	const allConcepts = Object.values(graph.concepts);
	const confirmedWithChecks = allConcepts.filter((c: Concept) => !c.scopeDraft && c.checks && Object.keys(c.checks).length > 0 && c.status === "active");

	for (const concept of confirmedWithChecks) {
		const birthChat = chatById.get(concept.createdIn);
		const { fullText, birthEvidenceByNode } = getChatText(concept.createdIn);
		const birthEvidence = birthEvidenceByNode.get(concept.id) ?? [];
		const conceptAttempts = attemptsByConcept.get(concept.id) ?? [];
		const flags: string[] = [];
		const proposedBeyondTaught: string[] = [];

		if (!birthChat) {
			flags.push(`birth chat "${concept.createdIn}" not found in chats/`);
		} else {
			const lowerChat = fullText.toLowerCase();
			// Check each check dimension for keywords absent from the birth chat.
			for (const [dim, checkText] of Object.entries(concept.checks ?? {})) {
				if (!checkText) continue;
				const kws = splitKeywords(checkText);
				const missing = kws.filter((w) => !lowerChat.includes(w));
				if (kws.length >= 3 && missing.length / kws.length >= 0.5) {
					flags.push(`checks.${dim} mentions terms absent from birth chat: ${missing.slice(0, 6).join(", ")}`);
					proposedBeyondTaught.push(`${dim}: ${checkText}`);
				}
			}
			// Check whether the birth chat mentioned skipping/dropping near this concept.
			if (DECLINED_SIGNAL_RE.test(fullText) && lowerChat.includes(concept.id.toLowerCase())) {
				flags.push("birth chat contains drop/skip wording alongside this concept id — verify nothing declined entered statement/checks");
			}
		}

		// Flag any concept whose attempt notes mention untaught/never taught.
		const untaughtNotes = conceptAttempts.filter((a) => UNTAUGHT_SIGNAL_RE.test(a.note));
		if (untaughtNotes.length) {
			flags.push(`attempt note(s) report untaught material: ${untaughtNotes.map((a) => a.note.slice(0, 80)).join(" | ")}`);
		}

		if (flags.length > 0) {
			scopeAudits.push({
				approved: false,
				conceptId: concept.id,
				title: concept.title,
				kind: concept.kind,
				statement: concept.statement,
				checks: concept.checks,
				birthChatId: concept.createdIn,
				...(birthChat?.title ? { birthChatTitle: birthChat.title } : {}),
				birthEvidence,
				flags,
				...(proposedBeyondTaught.length ? { proposedBeyondTaught } : {}),
			});
		}
	}

	const proposedGaps = [...proposals.values()].sort((a, b) =>
		Number(b.source === "learner") - Number(a.source === "learner") ||
		b.occurrences - a.occurrences ||
		a.firstSeen.localeCompare(b.firstSeen));

	return {
		generatedAt: new Date().toISOString(),
		dataDir,
		stats: {
			chatsScanned: chats.length,
			handoffsScanned,
			attemptsScanned: attempts.length,
			conceptsTotal: allConcepts.length,
			confirmedWithChecks: confirmedWithChecks.length,
			draftScopes: allConcepts.filter((c) => c.scopeDraft).length,
			untestedConcepts: allConcepts.filter((c) => (attemptsByConcept.get(c.id)?.length ?? 0) === 0).length,
			proposedGaps: proposedGaps.length,
			flaggedScopes: scopeAudits.length,
		},
		proposedGaps,
		scopeAudits,
	};
}

export function renderProposalMarkdown(proposal: SeedProposal): string {
	const s = proposal.stats;
	const lines: string[] = [
		`# Teach-Next Ledger — Phase 0 Seed & Scope Audit Proposal`,
		``,
		`- **Generated:** ${proposal.generatedAt}`,
		`- **Data dir (read-only scan):** \`${proposal.dataDir}\``,
		`- **Stats:** ${s.chatsScanned} chats (${s.handoffsScanned} with hand-offs), ${s.attemptsScanned} attempts, ${s.conceptsTotal} concepts (${s.confirmedWithChecks} confirmed with \`checks\`, ${s.draftScopes} \`scopeDraft\`, ${s.untestedConcepts} untested).`,
		`- **Proposed gaps:** ${s.proposedGaps} · **Confirmed scopes flagged for review:** ${s.flaggedScopes} / ${s.confirmedWithChecks}`,
		``,
		`> Nothing has been written to \`math/gaps.jsonl\` or \`math/concepts.json\`. Review the JSON proposal, set \`"approved": true\` on the entries you want to keep (and edit \`scope\` / \`proposedBeyondTaught\` as needed), then run:`,
		`> \`\`\`bash`,
		`> npx tsx scripts/seed-gaps.ts --apply <proposal.json>`,
		`> \`\`\``,
		``,
		`## Proposed gaps (${proposal.proposedGaps.length})`,
		``,
		`| Kind | Concept / skill | Dim | Scope | Source | Seen | Refs |`,
		`|---|---|---|---|---|---|---|`,
	];
	for (const g of proposal.proposedGaps) {
		const esc = (v: string) => v.replace(/\|/g, "\\|").replace(/\n/g, " ");
		lines.push(`| \`${g.kind}\` | ${g.conceptId ? `\`${g.conceptId}\`` : "*(skill)*"} | ${g.dimension ?? "—"} | ${esc(g.scope)} | ${g.source} | ×${g.occurrences} (${g.firstSeen.slice(0, 10)}) | ${esc(g.evidenceRefs.slice(0, 3).join("; "))} |`);
	}
	lines.push("", `## Confirmed-scope audit (${proposal.scopeAudits.length} of ${s.confirmedWithChecks} flagged)`, "");
	for (const a of proposal.scopeAudits) {
		lines.push(`### \`${a.conceptId}\` — ${a.title} (\`${a.kind}\`)`);
		lines.push(`- **Birth chat:** \`${a.birthChatId}\`${a.birthChatTitle ? ` (${a.birthChatTitle})` : ""} · ${a.birthEvidence.length} \`record_evidence\` call(s) in birth chat`);
		lines.push(`- **Statement:** ${a.statement}`);
		for (const f of a.flags) lines.push(`- **Flag:** ${f}`);
		if (a.proposedBeyondTaught?.length) {
			lines.push(`- **Candidate \`beyondTaught\`:** ${a.proposedBeyondTaught.join(" | ")}`);
		}
		lines.push("");
	}
	return lines.join("\n");
}

export function applyApprovedProposal(proposalPath: string, dataDirOverride?: string): { gapsApplied: number; scopesPatched: number } {
	const raw = JSON.parse(fs.readFileSync(proposalPath, "utf-8")) as SeedProposal;
	const dataDir = dataDirOverride ?? raw.dataDir;
	const store = createMathStore(path.join(dataDir, "math"));
	const existing = foldGaps(store.gaps());
	const nowMs = Date.now();
	const nowIso = new Date(nowMs).toISOString();

	let gapsApplied = 0;
	for (const g of raw.proposedGaps ?? []) {
		if (!g.approved) continue;
		if (findMatchingGap(existing, { conceptId: g.conceptId, kind: g.kind, dimension: g.dimension, scope: g.scope })) continue;
		store.appendGap({
			id: newGapEventId(nowMs + gapsApplied),
			op: "open",
			gapId: newGapId(nowMs + gapsApplied),
			at: g.firstSeen && Number.isFinite(Date.parse(g.firstSeen)) ? g.firstSeen : nowIso,
			chatId: "seed-phase0",
			kind: g.kind,
			scope: g.scope.trim(),
			source: g.source,
			...(g.conceptId ? { conceptId: g.conceptId } : {}),
			...(g.dimension ? { dimension: g.dimension } : {}),
			...(g.quote ? { quote: g.quote } : {}),
			reason: g.reason,
			...(g.blocks?.length ? { blocks: g.blocks } : g.conceptId ? { blocks: [g.conceptId] } : {}),
		});
		gapsApplied++;
	}

	let scopesPatched = 0;
	const graph = store.graph();
	let graphChanged = false;
	for (const audit of raw.scopeAudits ?? []) {
		if (!audit.approved) continue;
		const concept = graph.concepts[audit.conceptId];
		if (!concept) continue;
		const next: Concept = { ...concept };
		if (audit.proposedStatement?.trim()) next.statement = audit.proposedStatement.trim();
		if (audit.proposedBeyondTaught?.length) {
			next.beyondTaught = [...new Set([...(concept.beyondTaught ?? []), ...audit.proposedBeyondTaught.map((s) => s.trim()).filter(Boolean)])];
		}
		graph.concepts[audit.conceptId] = next;
		graphChanged = true;
		scopesPatched++;
	}
	if (graphChanged) store.saveGraph(graph);
	return { gapsApplied, scopesPatched };
}

function defaultDataDir(): string {
	if (process.env.LEARNHARNESS_DATA_DIR) return process.env.LEARNHARNESS_DATA_DIR;
	if (process.platform === "win32" && process.env.APPDATA) {
		return path.join(process.env.APPDATA, "LearnHarness", "data");
	}
	return path.resolve(process.cwd(), "data");
}

function main() {
	const args = process.argv.slice(2);
	const flag = (name: string) => {
		const idx = args.indexOf(name);
		return idx >= 0 ? args[idx + 1] : undefined;
	};
	const applyPath = flag("--apply");
	const dataDir = path.resolve(flag("--data") ?? defaultDataDir());

	if (applyPath) {
		const res = applyApprovedProposal(path.resolve(applyPath), flag("--data") ? dataDir : undefined);
		console.log(`Applied approved proposal: ${res.gapsApplied} gap(s) appended to math/gaps.jsonl, ${res.scopesPatched} concept scope(s) updated.`);
		return;
	}

	const outPath = path.resolve(flag("--out") ?? path.resolve(process.cwd(), "gap-seed-proposal.json"));
	const mdPath = flag("--md") ? path.resolve(flag("--md")!) : outPath.replace(/\.json$/i, ".md");
	// Safety guard: never write the proposal file inside the live data directory.
	const relOut = path.relative(dataDir, outPath);
	if (!relOut.startsWith("..") && !path.isAbsolute(relOut)) {
		throw new Error(`Refusing to write proposal inside data directory (${dataDir}). Choose an --out path outside it.`);
	}

	const proposal = buildSeedProposal(dataDir);
	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	fs.writeFileSync(outPath, `${JSON.stringify(proposal, null, "\t")}\n`, "utf-8");
	fs.writeFileSync(mdPath, `${renderProposalMarkdown(proposal)}\n`, "utf-8");
	console.log(`Wrote Phase 0 proposal (read-only scan of ${dataDir}):`);
	console.log(`  JSON: ${outPath}`);
	console.log(`  MD:   ${mdPath}`);
	console.log(`  Stats: ${proposal.stats.proposedGaps} proposed gap(s), ${proposal.stats.flaggedScopes}/${proposal.stats.confirmedWithChecks} confirmed scope(s) flagged.`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isEntrypoint) main();
