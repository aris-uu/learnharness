# Book courses: a course that follows one book faithfully

**Status:** decisions taken 2026-11-27 (§11). Phases 0, 1, 2, 4 and 5 built; phase 3 cancelled 2026-11-28 (packs are made by hand). Uncommitted on `fork`; `tests/book*.test.ts` pass.
- Phase 0 done: the format spec (`book-pack-format.md`), the conversion prompt and `npm run book` (validate, import, list, and a rule-based `from-pdf`). One real pack is imported: Bartle–Sherbert 4e, all 54 sections, chapters 1–3 cleaned and checked against the PDF (`review.json`, 480 items); chapters 4+ not cleaned yet.
- Phase 1 done: the book store, `src/core/book*.ts`, the `book_*` tools, `course.book`, the bound map, position, book-order `set_goals` warnings (including what a jump ahead depends on), seed and doctrine. Dry-run against the real pack in memory (course → probe start → plan_init → set_goals); not yet tried in a live sitting.
- Item ↔ concept binding is confirmed in chat (the tutor shows both statements and asks), not in a UI table.
- Phase 2 done (2026-11-28):
  - Book blocks: `book_item` hands the tutor a ```book fence (`<bookId>/<itemId>`), which `components/book-block.tsx` renders from the pack, with the page, an "unverified" mark and the book's proof on demand.
  - The page view (`book_page` for the tutor, a dialog for the learner), from `book.json` `"pdf"` or `source.pdf`.
  - The library at `/books`: the validator report, and each section's items beside their PDF page with a "checked" mark, written to `review.json`. Re-import keeps the marks from both the pack and the installed copy.
  - The location pill next to the Time pill.
  - The course page lists the sections with exercise counts.
  - Detour nodes are drawn dashed on the plan map.
- Phase 3 cancelled (owner, 2026-11-28).
- Phase 4 done (2026-11-28):
  - `book_exercise` records solved / attempted / skipped with parts on `course.book.exercises`. Given `grade`, it writes S/P attempts on the concepts the exercise uses (or on the concepts the tutor names, which it must do when the pack gives the exercise no uses; a section-wide fallback was removed after it credited untaught items in the first real sitting).
  - Solutions are an optional `solutions/*.md` (`::: solution {of="exr:…"}`), read by `book_solution`.
  - "Practise" on the course page starts a practice session with `settings.bookPractice` (not a sitting). It gets the practice doctrine plus `bookPracticeDoctrine` and seed, and the book tools minus `book_start` / `book_skip`.
- Phase 5 done (2026-11-28): the "Book courses" section of `D:/projects/learning/tools/lh-analysis/analyze.py`. Per sitting and practice session it shows items with evidence, `book_item` calls, blocks vs typed statements, detour messages and minutes, and banned notation. It ends with exercise completion over the scope.
- Not yet tried live: phases 2 and 4 are covered by `tests/book*.test.ts` and a dry run against the real pack; the one real sitting so far predates them.
- §5.5 tools differ: see the note under that table.

**Builds on:** [course-plans-plan.md](course-plans-plan.md) (one map, many sittings) and [global-concepts-plan.md](global-concepts-plan.md) (a math node id is a global concept id; `Concept.statement` is the thing a review tests).
**Before starting:** courses §14 said courses were "not yet verified in the running app". They have since been used in real sittings (one course has 6), which covers phase −1.

## The problem

Today a course is built from *whatever the learner pasted*, and the tutor invents the path. That's the right default for a problem sheet. It's the wrong one when the learner is working through a textbook:

| Where it breaks | Code / doctrine | Effect with a book |
|---|---|---|
| The digest is capped at ~4k tokens | `COURSE_DIGEST_MAX_CHARS = 16_000` in `src/core/course.ts` | A 300-page book can't be a digest. Only a TOC survives, and the actual text is lost after sitting 1. |
| The tutor designs the path | `teacher/10-planning.md`: "the **minimal tree**", "motivated discovery path", "nothing … off the path to his goal is taught" | The tutor reorders, skips and merges the book's sections. Following the book is the goal, but the doctrine treats it as a source to optimise. |
| Statements come from the tutor's memory | no tool returns a book's exact wording | Definitions drift toward "the standard one" (Wikipedia's or another textbook's), with different hypotheses or quantifier order. |
| Notation drifts | nothing in the prompt carries the book's notation | The book writes `f^{-1}[A]` and the tutor writes `f^{-1}(A)`. The book's ℕ starts at 1 and the tutor's at 0. Inner products are linear in the wrong slot. |
| Forward references leak | the tutor knows the whole subject | It uses Theorem 5.2 to "explain" §2.3, which the book proves without it. The proof the learner was meant to practise disappears. |
| Exercises are the tutor's own | practice generates fresh problems | The book's exercises, which the learner will actually be set or which the book later relies on, are not the spine of practice. |
| The map is concept-shaped, not book-shaped | `PlanTree` = nodes + requires-edges | There is no *order* and no *position* ("we're at §2.3, after Lemma 2.3.4"). Frontier ≠ the next page. |

## 1. Concepts

| Term | Meaning |
|---|---|
| **Book** | A first-class source, separate from any course: its structure, its text and its items, stored as a **book pack** (§2). One book can back several courses. |
| **Book pack** | The LLM-friendly form of a book: TOC, per-section text, numbered items, exercises, notation. It can be made in the app (§3) or outside it and imported. |
| **Item** | A numbered unit of the book: Definition 2.3.1, Theorem 2.3.4, Example 2.3.5, Exercise 2.3.7, or an unnumbered but important remark. Items are what the spine is made of. |
| **Spine** | The book's reading order over the course's scope: sections, then items within them. It is fixed by the book. The tutor never reorders it. |
| **Cursor** | Where the learner is on the spine: the last item covered. It replaces the "frontier" as the main source of the next slice. |
| **Detour** | Anything the tutor teaches that isn't in the book: a missing prerequisite, extra motivation, another example, an aside the learner asked for. Allowed, and always **marked**. |
| **Book course** | A course with `book` set: its map is generated from the spine, its slices are cursor ranges, and its sittings run the book doctrine (§5). |

## 2. The book pack format

The pack has to be easy to make with an LLM outside the app, easy to read by hand, and easy to cut into small pieces for a prompt. So it uses **Markdown with fenced item blocks** plus a few small JSON files. It stays out of git, because it is copyrighted text (like `jp-corpus/raw`).

```
data/books/<bookId>/
  book.json          // metadata + TOC
  notation.json      // symbols, conventions, macros
  sections/
    1.1.md           // one file per leaf section, in book order
    1.2.md
    ...
  items.jsonl        // index of every item, generated from the section files by the validator
  exercises.jsonl    // exercises (also inline in sections; this is the index)
  figures/           // optional crops, referenced from the section text
  source.pdf         // optional: the original, for page lookup and figure crops
  review.json        // which pages the learner has checked (§3.4)
```

### 2.1 `book.json`

```ts
interface BookManifest {
  format: 1;
  id: string;                    // bk_<author>-<short-title>-2e
  title: string; authors: string[]; edition?: string; year?: number;
  language: string;              // "en", "ja": the tutor's notation and quoting follow it
  pageOffset?: number;           // printed page = pdf page − offset (front matter)
  assumes?: string;              // the book's own statement of prerequisites (preface), verbatim
  toc: TocEntry[];
}
interface TocEntry {
  id: string;                    // "2.3" or "ch2.sec3": stable, used as section file name
  number?: string;               // "§2.3" as printed
  title: string;
  pages?: [number, number];      // printed pages
  file?: string;                 // leaf sections only: "sections/2.3.md"
  optional?: boolean;            // starred sections the book marks as skippable
  children?: TocEntry[];
}
```

### 2.2 Section files

Body text is faithful Markdown with LaTeX. Every item is a fenced block with its id, kind, printed number and page:

```markdown
# §2.3 Closed sets and limit points

Book prose, transcribed as written, with LaTeX for the math …

::: definition {#def:2.3.1 number="Definition 2.3.1" page=84}
(the definition, verbatim, every clause)
:::

::: example {#ex-in-text:2.3.a page=85}
(an in-text example; unnumbered, so the id gets a letter)
:::

::: theorem {#thm:2.3.4 number="Theorem 2.3.4" page=86 uses="def:2.3.1, lem:2.3.2"}
(the statement, verbatim)
:::

::: proof {of="thm:2.3.4"}
(the book's proof, verbatim, split into paragraphs as printed)
:::

## Exercises

::: exercise {#exr:2.3.7 number="7" page=92 uses="def:2.3.1"}
(the exercise; parts as (a), (b), …)
:::
```

Rules the validator checks:
- every TOC leaf has a file, and every file is in the TOC;
- item ids are unique; numbers run without gaps within a section (`Theorem 2.3.3` followed by `2.3.5` is flagged, since that usually means a dropped page);
- every `uses=` and every in-text "by Lemma 3.2" resolves to an item (the in-text ones are found by regex and only warned about);
- every LaTeX span parses with KaTeX using the book's macros;
- every `page=` is inside its section's page range.

The `uses=` edges are the book's own dependency graph. They are what makes the spoiler guard (§5.3) and prerequisite checks possible.

### 2.3 `notation.json`

```ts
interface BookNotation {
  conventions: string[];          // "ℕ = {1, 2, 3, …}", "maps compose right to left", "rings have 1", "⟨·,·⟩ is linear in the first slot"
  symbols: Array<{
    latex: string;                // "\\bar{A}"
    meaning: string;              // "closure of A"
    introducedAt: string;         // item or section id: "def:2.6.1"
    notThis?: string[];           // common alternatives the tutor must NOT use: ["\\operatorname{cl} A", "A^-"]
  }>;
  macros?: Record<string, string>; // KaTeX macros: { "\\R": "\\mathbb{R}" }
  terminology?: Array<{ term: string; meaning: string; notThis?: string[] }>; // "neighborhood = open set containing x" (not "set containing an open set")
}
```

`notThis` is the most useful field: it lists exactly the drifts the tutor is likely to make. `introducedAt` lets the prompt show only notation the learner has reached.

### 2.4 Granularity

Prompts never load the whole book. A sitting loads: `book.json` (TOC, small), the notation introduced up to the cursor, and **the sections of the slice** in full. A section of a math text is about 2–6k tokens, so a 2–3-section slice is 5–20k, and later chunks are read on demand with `book_read`.

## 3. Turning a PDF into a pack

Two routes, same format and same validator.

### 3.1 External (phase 0, usable immediately)

Ship a **conversion prompt** and a **validator CLI** (`npm run book:validate <dir>`). The learner converts the book with whatever works best (Claude with the PDF attached, Mathpix, `marker`, a mix), a chapter at a time, and the validator reports gaps. This is the fastest way to get one real book in and learn what the format is missing.

### 3.2 In the app (phase 3, cancelled 2026-11-28)

A background **book-ingest job** in `jobs/`, resumable per section:

1. **Structure.** Read the PDF outline (bookmarks) for the TOC. If there is none, render the TOC pages and have a vision model transcribe them. Detect the page offset by matching printed page numbers.
2. **Transcribe per section.** Text pages go through `pdf-markdown.ts` (rule-based, free). Math-dense or image-heavy pages (`pdfInfo` already flags these by `math_density` and `image_count`) are rendered and transcribed by a vision model into Markdown + LaTeX. Sections run in parallel. Each one writes its file and a per-page confidence.
3. **Items.** A pass over each section file wraps numbered environments in item blocks. Numbering comes from the printed text, never invented.
4. **Notation and dependencies.** One pass per chapter collects new symbols (with `introducedAt`) and `uses=` references. A whole-book pass proposes `notThis` alternatives.
5. **Figures.** Crops through the existing `pdf-figure.ts`, saved under `figures/`.
6. **Validate** (§2.2).

Cost: roughly one vision call per math-dense page plus one cheap call per section. Run it on a cheaper vision model by default and re-run single pages on a stronger one.

### 3.3 Faithfulness is checked by the learner, not assumed

Transcription errors in a definition are the worst kind of error here, because the whole point is to trust the text. So:
- the **book library** page shows each page as the rendered PDF next to its transcription, with low-confidence pages first;
- items (definitions and theorems especially) get a one-click "checked" mark, stored in `review.json`;
- in a sitting, an item that isn't checked shows a small "unverified transcription" mark on its book block, and the tutor can call `book_page(page)` to look at the actual page when something reads wrong.

The learner doesn't have to check everything up front. Checking the slice before a sitting (2 minutes) is enough.

## 4. Data model changes

```ts
// src/core/course.ts
interface CourseRecord {
  // … existing fields …
  book?: {
    bookId: string;
    scope: { from: string; to: string };   // section ids: "1.1" … "4.7"; a course can cover part of a book
    skip: string[];                         // section or item ids the learner chose to skip (starred sections, known material)
    cursor?: string;                        // last item covered
    proofMode: "read" | "reconstruct" | "mixed";   // §5.4
    exercisePolicy: "all" | "selected" | "none";
  };
}

// book items ↔ global concepts
interface BookItemBinding {
  itemId: string;          // "def:2.3.1"
  conceptId: string;       // global concept id
  relation: "same" | "variant";   // "variant": an equivalent or nearby definition (compact via open covers vs sequentially compact)
}
```

**Map from the spine.** A book course's `map` is generated, not authored: one node per bound item (definitions, theorems, techniques; examples and remarks attach to their section, not to the map), grouped by section, with the book's `uses=` edges as `requires` edges. `plan_init` in a book course can **add detour nodes** (prerequisites the learner lacks), and these are marked `origin: "detour"`. It can't reorder or drop spine nodes. Skipping goes through `skip`, which the learner sets.

**Concept identity across books.** An item binds to a global concept so that reviews and the math profile stay one-per-idea. But two books can state "the same" idea differently. Proposal:
- `same`: the concept's `statement` is reused. The book's wording is stored as a **rendering** on the concept (`renderings[bookId] = { itemId, statement }`), and reviews inside a book course quote the rendering;
- `variant`: a separate concept with a `confusableWith` link, because a review must test the definition the learner actually learned.
Binding is proposed by the tutor (title + statement similarity against existing concepts) and confirmed by the learner in a table, like the §9.2 matching table in the course plan. When unsure, the default is `variant`.

## 5. A sitting in a book course

### 5.1 Seed

Extends `courseSeed`:

```
# Course: <book title> · sitting 4 · 60 min · book order
Book: <title> (2e). Language en. Proofs: reconstruct.
Conventions: ℕ = {1,2,…}; "neighborhood of x" = open set containing x; …
Notation so far (11): \bar A closure (not cl A) · Int A interior · …
Spine (scope §1.1–§4.7, 6/48 items, cursor after thm:2.3.4):
  §2.3 ✓def:2.3.1 ✓lem:2.3.2 ✓thm:2.3.4 · ex-in-text:2.3.b · exercises 1–10 (3 done)
  §2.4 · def:2.4.1 · thm:2.4.3 · …
Detours so far: "basis vs subbasis" (sitting 2, solid)
Last hand-off: …
```

Then the **text of the proposed slice** is loaded with `book_read` once the learner has picked it, not into the system prompt. That keeps the prompt stable within a sitting.

### 5.2 Slice

The default slice is **the next N spine items from the cursor**, sized by the budget. A per-item cost estimate (definition ≈ 3 min, short lemma ≈ 5, theorem with a long proof ≈ 15, per exercise ≈ 5–10) replaces the "a 60-minute sitting fits about 3 nodes" rule. `set_goals` in a book course takes a spine range ("§2.4 up to Theorem 2.4.3, plus exercises 2.3.4 and 2.3.7"). Before the range: unmet goals from the last sitting, then stale items in the range's `uses=` closure as a recap.

The learner can always pick something else ("jump to §3.1", "only exercises today"). Jumping ahead shows which unskipped items it depends on.

### 5.3 The book doctrine (new prompt segment `teacher/60-book.md`, replaces parts of `10-planning.md`)

1. **The book sets the order.** Teach the spine in order. Within a section you may motivate before a definition or preview where a proof is going, but the book's next item is the next item. The planning doctrine's "minimal tree" and "discovery path" apply only *inside* a step, to how you make the book's step land.
2. **The book's words for statements.** Fetch every definition, theorem and exercise with `book_item` and present it as a **book block** (rendered verbatim, with number and page). Never type a book statement from memory. You may paraphrase *after* the block to explain it, and the paraphrase must keep every hypothesis.
3. **The book's notation and terms, always.** Use the symbols and conventions in the seed, including in your own explanations, examples and questions. Where another notation is common and the learner might meet it, say so once as an aside ("many books write cl A").
4. **No spoilers.** Don't use any item after the cursor (in the book's order) to explain or prove something before it, unless the learner asks. Facts from outside the book that the book assumes (its "assumes" field and the learner's profile) are fine.
5. **Detours are welcome and marked.** When a prerequisite is missing, or a different angle or extra example would help, or the learner asks, teach it, wrapped as a detour (`detour_start(reason)` … `detour_end`). The UI shows it as "not from the book". Detours use the book's notation too. Return to the cursor afterwards.
6. **Exercises are the book's.** After a section, offer its exercises by number. Made-up problems are allowed as warm-ups or variations and are labelled as the tutor's.
7. **Already known.** If the profile says an item is solid, do one quick check question in the book's terms instead of teaching it. If that holds, credit it and move the cursor on.

### 5.4 Proofs

The book's proofs are where P fluency is trained, so the proof mode is a course setting:
- **read**: show the proof in book blocks step by step, with a `check` question after each non-obvious step ("why is this set open?");
- **reconstruct**: show the statement, ask the learner to prove it (or predict the next step), give the book's proof one step at a time as hints, and compare their proof with the book's at the end;
- **mixed** (default): reconstruct short proofs (under ~10 lines in the book) and read long ones.

All of these use the existing `predict`/`check` question roles, so no new question machinery is needed.

### 5.5 Tools

| Tool | Does |
|---|---|
| `book_toc()` | TOC with states and cursor. |
| `book_read(sectionId, from?, to?)` | Section text, or a range of it. |
| `book_item(itemId)` | Exact item block (statement, number, page, `uses`). Also the UI payload for a book block. |
| `book_search(query)` | Full text over the pack ("where is 'limit point' defined?"). |
| `book_page(page)` | The rendered PDF page, for figures and suspected transcription errors. |
| `detour_start(reason)` / `detour_end()` | Mark detours (UI band; analysis counts them). |
| `advance_cursor(itemId)` | Move the cursor; normally implied by evidence on the item, explicit for skims and skips. |

*As built (2026-11-28):*
- Built:
  - `book_toc`, `book_read`, `book_item` (with the book-block fence) and `book_search`.
  - `book_page`: a rendered page image.
  - `book_start` (sets the starting position) and `book_skip` (marks items skipped).
  - `book_exercise` and `book_solution` (§6).
- The prober gets all of these except `book_exercise` and `book_solution`. A book practice session gets all of them except `book_start` and `book_skip`.
- Detours are passed as `detours` on `plan_init` and kept on the course map (`origin: "detour"`), instead of `detour_start`/`detour_end`. In chat, a detour message starts with **Detour (not in the book):**.
- The position is derived from evidence (`bookPosition`), so there is no `advance_cursor`. Skims go through `book_skip`.
- The doctrine is `bookDoctrine()` in `src/core/book-course.ts`, not a `teacher/60-book.md` prompt file. The practice one is `bookPracticeDoctrine()`.

## 6. Exercises and practice

- `exercises.jsonl` is the practice bank for the course. "Practice §2.3" starts a practice session that serves the book's exercises in order, then the tutor's variations once they run out.
- Each exercise has a status per course: not tried / attempted / solved / skipped. Its `uses=` items get the S/P evidence.
- **Solutions** (if the learner has a solution manual): a separate pack `solutions.jsonl`, keyed by exercise id. It's never shown before an attempt and is only used to grade and to give hints. Without a manual, grading works as it does today.
- Exercises with parts (a)(b)(c) are one item with parts, so one sitting can do (a) and leave (b).

## 7. UI

| Where | What |
|---|---|
| **Library** (`/books`) | Import a pack or a PDF, see ingest progress, validator report, page-by-page review (§3.3). |
| **Course view** | The TOC as a tree, with items under sections: ✓ done, ~ stale, … started, · later, ⤳ skipped. The cursor is a marker. Exercises are counted per section. Detours are listed under the section where they happened. |
| **In chat** | Book blocks (bordered, number, page, "open page"). A detour band. A small "§2.3 · after Thm 2.3.4" location pill next to the Time pill. |
| **Plan window** | In a book course, the spine replaces the mermaid map. Detour nodes show beside it. |
| **Page view** | `book_page` and "open page" show the PDF page in a side pane (reuses the pdf-figure render). |

## 8. Small improvements to ordinary courses that this needs anyway

These are worth doing for all courses, and the book work depends on them:
1. **Explicit "New course from a source".** Today a course starts implicitly at the first `plan_init` of a time-boxed session (course plan §13.1). A book course needs a creation step (book, scope, proof mode). Add a "New course" button that works for any source, and keep implicit creation.
2. **Sources with retrieval instead of a single capped digest.** Let a course's sources be chunked and searched (`source_read`/`source_search`) and keep the digest as a summary only. A long syllabus or a long problem set benefits as well.
3. **Ordered vs frontier courses.** Add `order: "frontier" | "sequence"` on the map. Book courses are `sequence`, and a problem-sheet course (do problems 1–12 in order) could use it too.
4. **Course settings.** A default budget, proof mode and exercise policy per course, so every sitting doesn't have to ask.
5. **Map node provenance.** `origin: "source" | "tutor" | "detour"` on plan nodes, so the UI and analysis can tell what came from the material.

## 9. Phases

| Phase | Scope | Size |
|---|---|---|
| **−1: verify courses** | Two or three real sittings of an ordinary course. Fix what breaks. | S |
| **0: pack format** | This format as a spec doc, the validator CLI, the external conversion prompt. Convert one real book, or its first two chapters. | S |
| **1: book courses, text only** | Book store + import, `book_*` tools, `course.book`, map from spine, cursor, cursor-range `set_goals`, book seed, book doctrine, detour marks, item ↔ concept binding table. | M |
| **2: UI** | Library with page review, TOC course view, book blocks, page pane, location pill. | M |
| ~~**3: in-app ingest**~~ | Cancelled (owner, 2026-11-28): packs are made by hand. | — |
| **4: exercises** | Exercise statuses, book-exercise practice sessions, solutions pack. | M |
| **5: analysis** | `lh-analysis` per book course: items per sitting, detour minutes, statements fetched vs typed, notation violations, exercise completion. | S |

Phases 0 and 1 together give a usable book course from an externally converted pack. Recommend that order, because one real book will show what the format is missing before the in-app pipeline is built.

## 10. How to tell whether it worked

- **Statements are fetched, not typed.** Share of definitions and theorems presented through `book_item`: target ≈ 100%.
- **Notation drift.** Occurrences of `notThis` forms in tutor messages, measured by regex over transcripts: target near 0.
- **Spoilers.** Tutor references to items after the cursor that the learner didn't ask for: target 0 (checked from `book_item` calls and item numbers in tutor text).
- **Order kept.** Spine items taught out of order without the learner asking.
- **Pace.** Items per sitting-hour, and how well the per-item cost estimate predicted it.
- **Detours.** Count, minutes, and the share that were prerequisite repairs vs extras. Many repairs on one book means the "assumes" check at the start missed something.
- **Transcription errors found in sittings.** Each one is a reason to check more before sitting.

## 11. Decisions (owner, 2026-11-27)

1. **Map granularity:** one node per concept item (definition, theorem, technique, …), grouped by section in the view.
2. **Concept identity across books:** `same` with a per-book rendering, `variant` as a separate concept; the learner confirms, `variant` when unsure. **A rendering is enough for reviews:** reviews inside a book course quote it.
3. **Order:** strict across items, free within an item (motivation, previews). The tutor may *propose* a reorder; the learner decides. (default)
4. **Spoiler guard:** strict by default, off when the learner asks. (default)
5. **Proof mode default:** `mixed`. (default)
6. **Conversion:** externally (phase 0). The in-app pipeline (phase 3) is cancelled (2026-11-28): the owner makes packs by hand.
7. **Starting mid-book:** the first sitting runs the placement probe as always, then the learner decides where on the spine to start. The probe's results set statuses; the chosen start sets the cursor; items before it that the probe didn't show are `skip`, not done.
8. **Non-math books:** out of scope.
9. **Storage:** packs stay local and outside git, in the data folder (`data/books/<bookId>/`).
10. **Anki:** out of scope.
