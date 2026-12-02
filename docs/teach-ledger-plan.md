# Teach-next ledger: one place for what hasn't been learned yet

**Status:** Phases 1–4 implemented 2026-12-02; Phase 0 `scripts/seed-gaps.ts` proposal generated awaiting learner approval.
**Builds on:** [consolidation-sessions-plan.md](consolidation-sessions-plan.md) (the sitting and its hand-off), [global-concepts-plan.md](global-concepts-plan.md) (concepts, `scopeDraft`, the attempt log), [timeboxed-sessions-plan.md](timeboxed-sessions-plan.md) (`close_session`), [course-plans-plan.md](course-plans-plan.md) (the only place hand-offs are read back).

## 1. What prompted this: the 2026-11-30 consolidation sitting

`chat_mx2mnd8u_22dfed6e` had 10 items picked and 9 reached in 60 minutes. Two of its misses were questions on material that had **never been taught**:

| Item | Asked | What the record shows |
|---|---|---|
| `irrational-rotation` U | the pigeonhole and density step | On 11-09 (`chat_mw8ikyhh`, msgs 420–428) the pigeonhole step was done once. Then the learner chose to skip density, and the teacher wrote *"I'm dropping it from the map … density is simply not claimed."* On 11-30 the learner said *"ok i think this hasn't consolidated yet"* and then that it was never taught. |
| `special-orthogonal-group` K | angle from `tr A = 1 + 2cos φ` | The SO(3) teach session (`chat_mwdlroko`) never mentions `1 + 2cos`. The `det(A − I) = 0` argument *was* taught there (msgs 228–248), so that half is fragile, not untaught. The hand-off lists both halves as "TEACH". |

A third kind of miss was a **cross-cutting skill** rather than a concept. The learner said *"ok i suck at generating counterexamples like this"* and *"again i suck at generating counterexamples"*. That gap broke `action-def` U, `action-slice-continuity` U and `free-not-enough` U in the same sitting. "Prove non-homeomorphism with an invariant, not 'the topologies are different'" had already been flagged for teaching on 11-27, and it recurred.

### How untaught questions get asked

1. **Draft scopes are confirmed blind.** 181 of 269 concepts still have `scopeDraft: true`, and their statement is just the title ("Irrational rotation: dense orbits"). `pick_items` returns `confirmScopes`, and the consolidator calls `update_concept` before the first question. It wrote six full statements and their checks at the start of this sitting. It works from the title and its own knowledge of the subject. It doesn't see what the birth chat taught or what the learner declined. So the statement absorbs everything a textbook would say, and the K and U checks require it.
2. **A declined part leaves no structured trace.** "Density is simply not claimed" lives only in the chat prose. The concept kept the title "dense orbits", so the next scope confirmation restored it.
3. **`depthMissing` then keeps demanding it.** U is missing on `irrational-rotation`, so the item cannot mature until the untaught step passes. It is stuck in consolidation, failing on something no sitting will teach.

### Where "teach this next" currently goes

There is a mechanism, but it is **prose scattered over four places, and none of them is read back by the next sitting**:

| Where | Example | Read by |
|---|---|---|
| `record_review` / `record_evidence` `note` in `math/attempts.jsonl` | *"He says the density argument was never taught: send it to a teach session."* (6 such notes) | Shown in `due_items` history for that one item only, as free text |
| `close_session` `handoff` → `chat.settings.timebox.handoff` | *"**Start next with:** TEACH irrational-rotation density … TEACH the SO(3) trace formula"* | **Nothing**, for consolidation and review chats. `course.ts` reads `lastHandoff` only for course sittings. |
| `send_to_user` prose | *"I've noted that the trace trick goes on the list for a teach session."* There is no list. | Nothing |
| `noRetry` on an attempt; the reviewer prompt's "offer a teach session" | `free-not-enough` 11-19 | Only shapes that one review |

`habits` is the one structured channel. It records error *patterns* (`unjustified_step`, `dropped_term`, …), not missing knowledge. It has no tag for "can't construct a counterexample", and nothing turns it into teaching.

### What it costs

Teach-session flags in consolidation hand-offs, 11-19 to 11-30:

| Concept / skill | Flagged in hand-offs | Teach session since the flag |
|---|---|---|
| `free-not-enough` (local triviality vs free action) | 11-19 (noRetry), 11-21, 11-26, 11-26 (2), 11-27, 11-28 | **none**: last teach evidence 11-09 |
| `bundle-transport` (fibre ≅ G through the chart, inverse continuity) | 11-18 note, 11-26 (2), 11-27, 11-28, 11-29 ("learner wants a teaching session on bundles first") | **none**: last teach evidence 11-10 |
| `form-preserver-equation`, `o3-iso` | 11-26 (2), 11-27 ("previously skipped as unconsolidated") | none |
| non-homeomorphism via invariants (skill) | 11-27 | none, and it recurred 11-30 |
| `irrational-rotation` density, SO(3) trace | 11-30 | — |

The same item was re-consolidated for ten days while every sitting wrote "this needs teaching" into a field nobody reads. Fifteen consolidation sittings ran from 11-20 to 11-30, and none of the bundle material went back to a teach session.

There is also a quieter version of the problem. **152 of 269 concepts have no attempt at all.** Many are plan nodes that were never reached, such as `maps-into-products`, the prerequisite the learner named on 11-29. The concept graph can't tell "planned, never taught" apart from "taught, not yet tested".

## 2. The idea

Add one **ledger of open learning debt**: things the learner has not learned yet and that a *teach* session (not a review) should cover. It has one write tool, used by every session kind, and three readers: teach sessions, the consolidation picker and the Memory page. Prose hand-offs stay, but they stop being the system of record.

Asking past what was taught is fine. It is a good way to find gaps, and the 11-30 sitting found two that way. The problem is what happened next: the miss was graded like a forgotten memory, the item was held back from graduating, and the finding was written into prose nobody reads. The rule this plan enforces is therefore: **a question past what is on record as taught is a discovery question.** Whatever it finds goes into the ledger, and an unknown answer never counts as a lapse of the item.

## 3. The ledger

### Storage

`math/gaps.jsonl` in the data directory, written like `attempts.jsonl` and `merges.jsonl`. A gap that gets fixed is not edited or deleted. Instead a line is **appended** saying it was resolved, and when, and by which evidence (`taught`, `close`, `decline`). `src/core/math-gaps.ts` folds the lines into the current state.

That gives two views of the same file:

| View | Who uses it | What it holds |
|---|---|---|
| **Current** (`list_gaps`, `openGaps` on `due_items`, the Memory tab) | tutors, the picker, the UI | **open gaps only**. A resolved gap is never returned, so a note made before a later teach session can't come back as stale context. |
| **History** (the file itself, the skill readers, `lh-analysis`) | analysis | every line: when it was flagged, how often, how long it stayed open, what closed it |

So "the density step was never taught" stays true as a dated record, but once a teach session covers it the tools stop saying so. A gap that comes back after closing is **reopened** with a new line, not created again, so its whole history stays on one id.

```jsonc
// open
{"op":"open","gapId":"gap_…","at":"…","chatId":"…","messageId":"…",
 "kind":"untaught","conceptId":"irrational-rotation","dimension":"U",
 "scope":"δ-density: multiples of a small nonzero rotation meet every arc",
 "source":"learner","quote":"ok i think this hasn't consolidated yet",
 "blocks":["irrational-rotation"]}
// later events on the same gapId
{"op":"flag", ...}        // seen again (counts toward priority)
{"op":"plan", ...}        // a teach session's plan includes it
{"op":"taught","attemptId":"…"}  // credited teach evidence on this scope
{"op":"close","attemptId":"…"}   // held at a later spaced check
{"op":"decline", ...} / {"op":"reopen", ...}
```

### Kinds

| Kind | Meaning | Questions on it | Example |
|---|---|---|---|
| `untaught` | part of a concept's scope never taught (often found by a discovery question) | not re-asked while open: one finding is enough, and the next step is teaching | SO(3) trace formula |
| `declined` | the learner chose not to learn it now | not asked; listed separately | density, 11-09 |
| `reteach` | taught, but fails after repair in ≥ 2 sittings: needs teaching, not more retrieval | asked, but the picker defers it (R4) | `free-not-enough`, `bundle-transport` |
| `prereq` | a missing prerequisite found mid-teach (a concept id, possibly a new one) | n/a | `maps-into-products` |
| `skill` | a cross-cutting technique, with the items it broke as evidence | n/a | constructing counterexamples; non-homeomorphism via invariants |

`source` is `learner`, `tutor` or `audit`. **A learner-sourced gap is authoritative**: the tutor never argues it away. It can only be closed by evidence.

### Lifecycle

`open → planned → taught → closed`, or `open → declined → (reopen)`.
- **taught** needs credited evidence (`hints ≤ 1`) on that scope **in a teach chat**. A repair inside a consolidation sitting doesn't count; that is exactly the substitution that failed for ten days.
- **closed** needs one later spaced success, in a consolidation or review sitting, at least one day after `taught`.

Priority is derived, never typed by hand. Learner-requested comes first, then entries that block a due item (`blocks`), then the number of `flag` events, then age.

## 4. Rules (the behaviour changes)

- **R1 — Scopes know which parts were taught, and questions past them are discovery questions.** When a draft scope is confirmed, `pick_items`'s `confirmScopes` also returns, per draft:
  - the attempt notes on that concept;
  - its open gaps;
  - a short excerpt of what the birth chat (`createdIn`) taught on it: the teacher's `record_evidence` notes and plan decisions, not the whole chat.

  The statement may still be the full treatment, but `update_concept` gains `beyondTaught: [scope, …]` to mark the parts the record doesn't show as taught. A question on one of those parts is allowed, and is asked with `explain` `discovery: true`. It is graded with `record_review` `check: "discovery"`:
  - **Known anyway** (correct, at most one hint): credit as usual, and the part stops being `beyondTaught`. The learner may have learned it elsewhere.
  - **Not known**: open an `untaught` gap with the learner's words. The attempt gives **no FSRS rating** and doesn't lower the item (see R3).
  - **Declined** ("skip it", "not now"): open a `declined` gap.

  Under this rule the 11-30 sitting could still have asked about density and the trace formula. It would have opened two gaps instead of grading the item down. A discovery question never replaces the item's first attempt, which stays on taught material, so the schedule still measures what was learned.
- **R2 — Open `untaught`/`declined` gaps fence the checks.** `due_items` adds `openGaps` to each candidate. A dimension covered only by an open untaught gap drops out of `depthMissing`, so the item can mature on what was taught, and its first rung is chosen without it.
- **R3 — "Never taught" isn't graded Again.** When the learner says a part was never taught, or the tutor sees that from the record, the tutor calls `log_gap` (`untaught`, `source: learner`). The attempt is then logged with `outcome: "untaught"`, which gives no FSRS rating and is not training data. "Taught but forgotten" stays Again as now. The difference matters: an Again on untaught content tells FSRS the memory decayed when it never formed.
- **R4 — Repeated repair escalates to `reteach`.** If an item needs a repair (or fails its retry) in two different sittings, `record_review` opens a `reteach` gap itself and says so. The consolidation picker then places that item **after** non-gap items and stops picking it after a third flag, until the gap is `taught`. Its due date is unchanged.
- **R5 — `close_session` takes `teachNext`.** This is a required array of `{conceptId?, scope, kind, reason}` (it may be empty), and each entry opens or flags a gap. The hand-off prose may still say "teach X next", but the array is what's kept. This applies to every timeboxed kind, not just courses.
- **R6 — Teach sessions read the ledger.**
  - The prober and planner get the open gaps for the subject or concepts in play, so they can put them on the map.
  - A plan that drops a node marks it `declined`. That was the 11-09 case.
  - Credited teach evidence on a gap's scope marks it `taught`.
  - The Memory page's existing **Teach** button (`memory-actions.tsx` → `stashTeachDraft`) gets a sibling on each gap row, which opens a teach draft seeded with the gap's scope and the learner's quote.
- **R7 — Skills get practice, not cards.** A `skill` gap links the items it broke. Its teach session is a short problem set on the technique, in the style of guided discovery. For counterexamples that means: break one axiom with a constant map, or build a ratio that is constant on lines through the origin. When the skill is stable enough to test, it can become a `technique` concept.

## 5. Where you see it

- **Sidebar:** a third door next to Consolidate and Review, **Teach next (N)**, with N = open `untaught` + `reteach` + `prereq` + `skill` gaps.
- **Memory page:** a "Teach next" tab with one row per gap. The columns are kind, concept, scope, source, times flagged, age and blocks, plus a Teach button. Declined gaps sit in a collapsed section, with a Reopen button.
- **Consolidation summary:** a line per gap opened or flagged this sitting, e.g. "→ Teach next: SO(3) trace formula (new)".

## 6. Seed: what the ledger would hold today

Phase 0 builds a proposed list from the existing notes and hand-offs, and the learner approves it. This is the list as found on 2026-11-30, before approval:

| Kind | Concept / skill | Scope | Source, first seen |
|---|---|---|---|
| declined → reopen? | `irrational-rotation` | density of orbits (δ-density from a small nonzero rotation) | learner, 11-09; asked again 11-30 |
| untaught | `special-orthogonal-group` | angle from `tr A = 1 + 2cos φ` | audit, 11-30 (never in the teach chat) |
| reteach | `special-orthogonal-group` | `det(A − I) = 0` and which hypotheses it uses | 11-30 (taught 11-14, U never done) |
| reteach | `bundle-transport` | fibre ≅ G through a chart; why the chart gives a continuous inverse | 11-18; ×5 |
| reteach | `free-not-enough` | local triviality vs a free action (`R_d` ↷ `R`) | 11-19; ×6. Held at the 11-30 close: maybe close after one spaced check |
| prereq | `maps-into-products` | self-maps of U×G, maps into products | learner, 11-29 (concept has no attempts) |
| reteach | `trivial-iff-global-section` | surjectivity of Φ(b,g) = s(b)g, and continuity of Φ⁻¹ | 11-30 |
| reteach | `form-preserver-equation`, `o3-iso` | (from their notes) | 11-26, 11-27 |
| skill | constructing counterexamples | break one hypothesis with the simplest map; constant on lines | learner, 11-30 (×3 items) |
| skill | non-homeomorphism via an invariant | connectedness, open singletons, components after removing a point | 11-27; recurred 11-30 |
| ? | `surface-area-element`, closed-surface definitions | from 11-18 / 11-21 hand-offs | check: later correct, possibly closed |

Two scopes confirmed on 11-30 already contain untaught material: `irrational-rotation` (density) and `special-orthogonal-group` (trace). Phase 0 also proposes corrected statements for them. The **58 concepts that already have `checks`** get the same audit, because some of them were confirmed blind in the same way.

## 7. Changes by file

| File | Change |
|---|---|
| `src/core/math-gaps.ts` (new) | Gap types, event fold, priority, `openGapsFor(conceptId)`, validation |
| `src/store/math.ts` | `gaps()` / `appendGap()` on `math/gaps.jsonl`, the same as attempts |
| `src/agent/tools/gaps.ts` (new) | `log_gap` (all kinds) and `list_gaps`, for teacher, prober, reviewer and consolidator |
| `src/agent/tools/math.ts` | `update_concept` accepts `beyondTaught`; draft confirmation returns grounding (R1) |
| `src/agent/tools/explain.ts` / `review.ts` | `discovery: true` on questions, `check: "discovery"` on grading, gap opened on a miss (R1) |
| `src/agent/tools/review.ts` | `due_items` adds `openGaps`, gap-aware `depthMissing` (R2), `outcome: "untaught"` (R3), escalation (R4), and ordering in the picker |
| `src/core/memory/items.ts`, `review.ts` | No rating for `untaught`; clusters defer `reteach` items |
| `src/agent/tools/timebox.ts` | `close_session` `teachNext` (R5) |
| `src/agent/consolidation.ts`, `prompts/reviewer/00-base.md` | Doctrine for R1–R5. This replaces "offer a teach session" with `log_gap` |
| `src/agent/prompts/profiles/math/teacher/*`, `prober/10-probe-doctrine.md` | Read open gaps at the start; dropping a node means `declined`; teach evidence on a gap's scope means `taught` (R6) |
| `components/memory-view.tsx`, `memory-actions.tsx`, sidebar | Teach next tab, the door, Teach and Reopen buttons |
| `scripts/seed-gaps.ts` (new) | Phase 0: scans hand-offs and attempt notes, writes a *proposal* file outside the data dir, and appends only what the learner approves |
| `skills/learnharness/scripts`, `references/data-format.md` | The reader shows gaps; document the file |
| `D:/projects/learning/tools/lh-analysis` | Metrics: gaps opened, closed and median age; repeat flags; how many consolidation misses were on untaught scopes |

## 8. Phases

0. **Seed and audit.** Run `seed-gaps.ts` and approve the list (§6). Fix the two scopes from 11-30. This is useful on its own: it gives the next teach session its agenda.
1. **Ledger and write paths:** store, `log_gap`, `close_session` `teachNext` (R5), and R3. From here on nothing new gets lost in prose.
2. **Discovery and fencing:** grounded scope confirmation with `beyondTaught` and discovery questions (R1), and gap-aware checks and `depthMissing` (R2). Questions on untaught material keep finding gaps, but stop failing items.
3. **Reading:** the Teach next door and Memory tab, and teach sessions that start from gaps (R6).
4. **Escalation and skills:** R4 and R7.

## 9. Open decisions

1. **An attempt on untaught material: no rating, or Again?** Proposed: no rating (R3). Again teaches FSRS that a memory decayed when it never formed, and lowers predictions for the whole item.
2. **Re-audit all 181 draft scopes now, or as they come up?** Proposed: as they come up, but grounded (R1). Also audit the 58 confirmed scopes once in phase 0, since those were confirmed the same blind way.
3. **Should `reteach` items stay due?** Proposed: yes, but deferred in the cluster and not picked after the third flag (R4). Freezing them would hide decay of the parts that did hold.
4. **Skills as concepts or ledger-only?** Proposed: ledger-only until there is a stable test question, then a `technique` concept.
5. **How many discovery questions per sitting?** Each one costs time that first attempts need. Proposed: at most two, asked after the item's first attempt and only when time is left, the same budget as depth rungs.
6. **Hub-level export.** Learner-sourced gaps are self-reports, which the hub's math skill model treats as authoritative. Should they also be appended to `anki-prompt/math/evidence.jsonl`? Proposed: later, read-only from the hub side, through `lh-analysis`.
