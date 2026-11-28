# Prompt: convert a textbook PDF into a book pack

Use this with an LLM that can read the PDF (one with vision for math-heavy pages). Work one **chapter per conversation**, or one section at a time for dense chapters, because long outputs are where pages get dropped. Run `npm run book -- validate <pack-dir>` after each chapter, and give the warnings back to the model.

Step 1 (once per book) makes `book.json` and a first `notation.json`. Step 2 (per chapter) makes the section files and adds to the notation.

---

## Step 1: structure

> You are converting a textbook into a "book pack": a faithful, machine-readable form used by a tutor that must quote the book exactly. The format spec is below. Fidelity is the only goal: never paraphrase, summarise, correct or renumber.
>
> From the attached PDF, produce:
>
> 1. **`book.json`**: metadata and the full table of contents down to the smallest numbered section. For each entry, give `id` (the printed number, e.g. "2.3"), `number` as printed, `title`, `pages` as [first, last] printed page numbers, and `"file": "sections/<id>.md"` on leaf entries only. Mark starred or "optional" sections with `"optional": true`. Work out `pageOffset` (PDF page minus printed page) from a page whose printed number you can see. Copy the preface's statement of prerequisites verbatim into `assumes`.
> 2. **`notation.json`**: the book's conventions (for example where ℕ starts, which side maps compose on, which slot an inner product is linear in, what "neighbourhood" means), any list of symbols the book provides, and KaTeX macros for the book's custom commands. For each symbol, `notThis` lists the notations other textbooks commonly use for the same thing.
>
> Output each file in its own fenced code block, nothing else.
>
> *(paste docs/book-pack-format.md here)*

## Step 2: one chapter

> Same task, same spec (below). Now transcribe **Chapter N** (printed pages A–B) into one file per leaf section, `sections/<id>.md`, in book order.
>
> Rules:
> - Transcribe **everything**: all prose, every displayed equation, every footnote (as a Markdown footnote), every exercise. Don't skip "easy" parts or summarise.
> - Math in LaTeX (`$…$`, `$$…$$`), KaTeX-compatible. Use the macros from notation.json. Keep the book's symbols exactly, even unusual ones.
> - Wrap every numbered definition, theorem, lemma, proposition, corollary, example, remark, exercise and every proof in an item block: `::: kind {#prefix:number number="as printed" page=N uses="…"}` … `:::`. Also wrap unnumbered examples and remarks that the text relies on later (`#ex-in-text:2.3.a`).
> - `page` = the printed page where the block starts.
> - `uses` = every item the block references ("by Lemma 2.1" → `lem:2.1`), plus the definitions its statement directly depends on. Only ids that exist in this book (earlier chapters included).
> - Proofs: `::: proof {of="thm:2.3.4"}`. Keep "□" and similar end marks out.
> - Figures: describe them in one line in italics, `*[Figure 2.3: …]*`, with the page.
> - When a passage is unreadable, write `[unreadable: p. N]` instead of guessing.
> - At the end, list (outside the files) any symbols newly introduced in this chapter, as `notation.json` entries with `introducedAt`.
>
> Output each section file in its own fenced code block, nothing else.
>
> *(paste docs/book-pack-format.md here)*

## Step 3: check

1. Run `npm run book -- validate <pack-dir>`. Fix every error. For numbering-jump warnings, look at the PDF around that page: usually a dropped item.
2. Spot-check the definitions and theorems of the first chapter you'll study against the PDF. List the ones you checked in `review.json` (`{"checked": ["def:1.1.1", …]}`); the tutor marks the others as unverified transcriptions.
3. `npm run book -- import <pack-dir>`.
