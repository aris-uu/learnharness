# Book pack format (version 1)

A **book pack** is a textbook in a form an LLM tutor can quote exactly: a table of contents, the text one section at a time, every definition, theorem, proof and exercise marked with its printed number and page, and the book's notation. It backs a **book course** ([book-courses-plan.md](book-courses-plan.md)).

Packs hold copyrighted text. Keep them local: they live in the data folder (`<data>/books/<bookId>/`) and never in git.

- To make the section files from your own PDF by rule (no model reads the book): write `book.json` with page ranges and `pageOffset`, then `npm run book -- from-pdf <book.pdf> <pack-dir>` (`--only 1.1,2.3` for some sections, `--force` to redo written ones). It keeps every line of the PDF's text, cuts it at the TOC's section headings, drops running heads, and fences numbered items, proofs (to Q.E.D./□) and exercises. Math comes out as the PDF's text glyphs, not LaTeX, so fix the formulas you rely on. A scanned PDF needs OCR first.
- LLMs usually decline to transcribe a whole copyrighted book, so [book-pack-conversion-prompt.md](book-pack-conversion-prompt.md) is mainly useful for `book.json` and `notation.json`.
- To check it: `npm run book -- validate <pack-dir>`.
- To install it: `npm run book -- import <pack-dir>` (validates first; `--force` replaces an installed pack, keeping the checked marks of both the pack and the installed copy).
- To review it against the PDF: the app's **Books** page (`/books`, linked from Courses).
- To see what is installed: `npm run book -- list`.

`--data <dir>` picks the data folder. The default is `LH_DATA_DIR`, else the desktop app's data folder, else the repo's `data/`.

## Layout

```
<bookId>/
  book.json        required: metadata and table of contents
  notation.json    optional (empty if absent): conventions, symbols, macros
  sections/*.md    one file per leaf section of the table of contents
  solutions/*.md   optional: the learner's solution manual, ::: solution {of="exr:…"} blocks
  review.json      optional: item ids checked against the PDF, {"checked": ["def:2.3.1", …]}
                   (the app's /books library writes it too)
  figures/         optional: images the section text links to
  source.pdf       optional: the original (or name it with "pdf" in book.json)
```

There is no separate item index: the app derives it from the section files every time, so the text is the only source of truth.

## `book.json`

```json
{
  "format": 1,
  "id": "bk_author-short-title-2e",
  "title": "Full Title",
  "authors": ["First Author"],
  "edition": "2",
  "year": 2000,
  "language": "en",
  "pageOffset": 12,
  "pdf": "D:/Books/the-book.pdf",
  "assumes": "The preface's own statement of prerequisites, verbatim.",
  "toc": [
    { "id": "1", "number": "Chapter 1", "title": "…", "pages": [1, 40], "children": [
      { "id": "1.1", "number": "§1.1", "title": "…", "pages": [1, 9], "file": "sections/1.1.md" },
      { "id": "1.2", "number": "§1.2", "title": "…", "pages": [10, 22], "file": "sections/1.2.md", "optional": true }
    ] }
  ]
}
```

| Field | Rule |
|---|---|
| `id` | `bk_` followed by lowercase letters, digits, `-` or `_`. It names the folder. |
| `toc[].id` | Unique, stable: the printed number ("2.3") or a slug ("appendix-a"). Used in section ids and in `scope`. |
| `file` | Leaf entries only, and every leaf needs one. Parents have `children` and no file. |
| `pages` | Printed page numbers, inclusive. |
| `pageOffset` | PDF page = printed page + offset (front matter). |
| `pdf` | Optional: your PDF of the book, absolute or relative to the pack (import makes it absolute). Absent: `source.pdf` in the pack. Without a PDF, the page view and `book_page` are off. |
| `optional` | The book marks the section as skippable (starred). |

## Section files

Faithful Markdown. Keep the book's own words, order, emphasis and paragraphing. Math is LaTeX in `$…$` or `$$…$$` (KaTeX dialect; book-specific macros go in `notation.json`). Headings are free.

Every numbered unit, and every unnumbered one that matters (a key example, a boxed remark), is a **fenced item block**:

```markdown
::: theorem {#thm:2.3.4 number="Theorem 2.3.4" title="optional name" page=86 uses="def:2.3.1, lem:2.3.2"}
The statement, verbatim.
:::

::: proof {of="thm:2.3.4"}
The proof, verbatim.
:::
```

- **Kinds:** `definition`, `axiom`, `theorem`, `lemma`, `proposition`, `corollary`, `technique`, `algorithm`, `example`, `remark`, `notation`, `exercise`, `proof`.
- **Ids:** `<prefix>:<number>`, unique in the book. Suggested prefixes: `def`, `ax`, `thm`, `lem`, `prop`, `cor`, `tech`, `alg`, `ex` (numbered example), `ex-in-text` (unnumbered example, with a letter: `ex-in-text:2.3.a`), `rem`, `not`, `exr` (exercise). A proof needs no id; it gets `proof:<number>` from `of`.
- **`number`:** exactly as printed ("Theorem 2.3.4", "Exercise 7", or just "7" for exercises). Never invent numbering the book doesn't print.
- **`page`:** the printed page where the block starts.
- **`uses`:** the items it relies on: the references the text makes ("by Lemma 2.3.2") and the definitions it plainly needs. These are the book's dependency graph.
- **Exercises** keep their parts in the body, as `(a)`, `(b)`, …
- Blocks don't nest. Text between blocks (motivation, discussion) stays as plain Markdown.

Which items become course concepts: `definition`, `axiom`, `theorem`, `lemma`, `proposition`, `corollary`, `technique`, `algorithm`. Examples, remarks and exercises stay attached to their section.

## Solutions (optional)

If you have the book's solution manual, put its solutions in `solutions/*.md` (any file names):

```markdown
::: solution {of="exr:2.3.4"}
The solution, verbatim.
:::
```

Only `solution` blocks belong there, and each names an exercise of the book. The tutor reads them with `book_solution` to grade and to give hints, and never shows one before the learner has finished the exercise.

## `notation.json`

```json
{
  "conventions": ["ℕ = {1, 2, 3, …}", "maps compose right to left", "\"neighbourhood of x\" means an open set containing x"],
  "symbols": [
    { "latex": "\\bar{A}", "meaning": "closure of A", "introducedAt": "def:2.6.1", "notThis": ["\\operatorname{cl} A", "A^-"] }
  ],
  "macros": { "\\R": "\\mathbb{R}" },
  "terminology": [{ "term": "neighbourhood", "meaning": "an open set containing the point", "notThis": ["a set containing an open set around the point"] }]
}
```

- `introducedAt` is an item or section id. The tutor only sees notation the learner has reached.
- `notThis` lists alternatives the tutor might drift to. It's the most useful field: fill it in for every symbol where other books differ.

## What `validate` checks

**Errors** (import refuses): malformed `book.json` or `notation.json`, unclosed or nested blocks, unknown kinds, missing or malformed ids, duplicate ids, `uses` or `of` naming no item, a proof without `of`, a solution whose `of` is not an exercise.

**Warnings** (import goes ahead): sections with no file yet (a pack can be imported chapter by chapter; the tutor sees those sections as not transcribed and re-importing with `--force` adds them), a numbering jump inside a section (`Theorem 2.3.3` then `2.3.5`: often a dropped page), a prose reference ("by Lemma 4.1", "Exercise 2.3.9") matching no item number (an exercise printed as "9" in §2.3 answers to 2.3.9), a page outside its section's range, LaTeX that KaTeX can't parse, a notation `introducedAt` that names nothing, a section file the TOC doesn't list.
