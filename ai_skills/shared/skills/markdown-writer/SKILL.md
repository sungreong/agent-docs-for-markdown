---
name: markdown-writer
description: Create, adapt, render, and verify reader-facing Markdown artifacts. Infers the document purpose and audience, selects a reusable style profile and template, and handles reports, reviews, technical docs, tutorials, blogs, decks, and export QA rather than Source Graph inspection.
---

# Markdown Writer

Use this as the default entry point for Agent Docs writing work. It is intentionally separate from `markdown-manager`: manager handles workspace search, graph cleanup, link impact, canonical sources, and context packaging; writer handles the reader-facing artifact.

Start by stating the writing mode you chose in one short sentence, for example: "I'll handle this as a technical report with export QA." Then build the output with a clear request contract and verification path.

## Routing

| User intent | Internal writing mode |
| --- | --- |
| Turn notes or research into a polished report, memo, proposal, tutorial, blog post, or presentation-style Markdown | `presentation-composition` |
| Convert Markdown into deck-ready pages or a PPTX/Google Slides plan while preserving page intent | `deck-design` |
| Check whether Markdown will render cleanly as standalone HTML, blog embed HTML, content fragment, DOCX handoff, or slide-like pages | `production-qa` |
| Improve visual structure, section roles, frontmatter, themes, component classes, tables, figures, and export readiness | `document-polish` |

This skill is self-contained for writing work. Do not require separate `md-presentation-composer`, `md-to-deck-designer`, or `document-production-advisor` skill folders during normal installation. Their writing, deck, production, and HTML rendering guidance is integrated into this skill's own `references/` folder.

## Adaptive Style Selection

Do not reuse one generic visual treatment for every document. Before drafting or rendering:

1. Read the request and the complete source.
2. Build a style brief from purpose, audience, reading mode, evidence density, language, and delivery target.
3. Read `references/style-routing.md` and `references/readability-evidence.md`.
4. Select one primary profile from `assets/style-presets.json`. Use `scripts/style-profile.mjs` to list, inspect, validate, or surface candidates when useful.
5. When a source exists, resolve the profile against the complete Markdown with `scripts/style-profile.mjs resolve <id> --source <path> --language ko|en`; do not copy raw preset frontmatter blindly.
6. Use the profile `signature.recommendedClasses` for one or two sections only when their semantic role matches. A signature distinguishes evidence, risk, steps, metrics, decisions, or actions without changing facts.
7. Apply the resolved frontmatter and use its `assets/templates/*.md` file only as a structural starter.
8. State the choice in one sentence: `Style profile: <id> — <reason>.`

Explicit user choices and valid existing frontmatter take precedence over inferred profiles. Profiles must adapt presentation without inventing or changing facts. If no profile is a strong match, use `technical-reference` for dense factual material and `editorial-blog` for continuous narrative prose.

## Integrated Reference Loading

References are not optional examples. Treat them as the operating manual for `markdown-writer`.

After selecting the writing mode, read the relevant files from this skill folder:

1. Always read `references/style-routing.md`, `references/readability-evidence.md`, and `references/environment-guide.md` first for profile selection, readable HTML defaults, canvas size, density, template footprints, pairing rules, and unsupported renderer behavior.
2. Read `references/html-rendering-rulebook.md` whenever HTML preview, standalone HTML, blog embed HTML, fragment export, or render QA is part of the request.
3. Read `references/component-selection-rules.md` before choosing `.stats`, `.feature-grid`, `.compare`, `.table-fit`, callouts, or evidence-heavy layouts.
4. Read `references/document-design-rules.md` before choosing theme, tone, typography weight, spacing, or visual restraint.
5. Read `references/ppt-like-markdown-rules.md` when the output is slide-like, deck-ready, or page-break driven.
6. Read `references/layout-orientation-rules.md` before choosing wide, tall, two-column, half-bleed, or table-heavy layouts.
7. Read `references/image-placement-rules.md` when screenshots, diagrams, photos, generated images, or visual evidence are present.
8. Read `references/quick-insert-catalog.md` only when you need safe auto-insert candidates or supported expression patterns.
9. Read `references/validation-rules.md` before final output and use it as the QA checklist.
10. If brand, style archetype, or visual direction matters, read `references/design-md/design-md-insights.md`, `references/design-md/design-md-archetypes.md`, `references/design-md/design-md-decision-framework.md`, and `references/design-md/manifest.json` before selecting `design:`.

Only open `references/design-md/raw/<slug>/DESIGN.md` after the synthesis files or manifest point to one specific brand slug. Do not load all raw brand files.

## Decision Rules

- Do not use `markdown-writer` for pure search, graph triage, `.mpsignore`, canonical-source choice, or link repair. Route those to `markdown-manager`.
- Read the source Markdown fully before rewriting. Do not design section-by-section while still discovering content.
- Do not select a theme from topic keywords alone. Resolve the complete style brief and explain the selected profile.
- Compile the user's request into a visible contract: audience, output format, language, tone, must-include facts, constraints, destination path, and acceptance criteria.
- Preserve exact facts, links, quotes, numbers, code identifiers, table values, and source references unless the user explicitly asks for synthesis.
- Prefer clear structure over decoration. Every section should inform, compare, prove, teach, or drive action.
- Treat nested H3+ sections as subsections inside their parent, not independent cards. Reserve full cards for peer H2 sections or a deliberate expression class.
- Use Agent Docs Markdown classes only when they improve scanning or export quality.
- Before finalizing, render when possible and check for overflow, clipped headings, unreadable contrast, broken images, excessive cards, and mobile/narrow layout issues.

## Bundled Renderer

This skill includes a portable renderer so it can work even when the user's workspace does not contain `scripts/md-to-html.mjs`.

When HTML is a deliverable, choose the export target before rendering: `standalone` for shareable preview/delivery, `blog-embed` for CMS/blog insertion, or `fragment` for a smaller embeddable section. Do not hand-author HTML; keep Markdown as the source contract and render from it.

Use the installed `markdown-writer` script path for your current agent folder. Examples below use `.codex`; replace it with `.claude`, `.agents`, `.gemini`, or `.cursor` when that is where the skill is installed.

Render standalone HTML:

```bash
node .codex/skills/markdown-writer/scripts/md-to-html.mjs input.md --out .mps/writer-preview.html --standalone
```

Render blog-safe HTML:

```bash
node .codex/skills/markdown-writer/scripts/md-to-html.mjs input.md --export-target blog-embed --out .mps/writer-blog.html
```

When the CMS already provides the post title, add `--host-provides-title` or set
`hostProvidesTitle: true` in frontmatter. Blog output omits only the first H1 and
keeps its anchor; standalone output still shows the document title. Keep the CMS
representative image distinct from technical body figures; do not delete evidence
images just because the CMS has a cover.

Reader output uses a left-aligned 90% shell (1400px maximum), with fluid prose
capped at 960px; below 820px the shell uses the available width. Blog embeds use
100% of the host column instead. `viewerChrome: hidden` removes viewer controls
and their layout space, disables document transforms, and preserves browser zoom.
Validate the actual source over file/localhost and 80/100/125% browser zoom when
investigating alignment or width feedback.

Render with a theme/design direction:

```bash
node .codex/skills/markdown-writer/scripts/md-to-html.mjs input.md --theme midnight --intent pitch --out .mps/writer-preview.html
```

The renderer is Node-based and uses files inside this skill folder:

- `scripts/md-to-html.mjs`
- `public/document.css`
- `public/core/*.js`

If none of the agent skill paths exists, ask the user to reinstall bundled Agent Docs skills. Do not assume the workspace has a renderer script.

## Writing Workflow

1. **Contract**: Restate the user's output target, audience, language, tone, must-include content, and verification method.
2. **Source map**: Identify source files, exact facts to preserve, headings, links, tables, images, and evidence blocks.
3. **Style brief**: Classify purpose, audience, reading mode, evidence density, language, and delivery target.
4. **Profile choice**: Select one profile and matching asset template; preserve explicit user styling.
5. **Document map**: Plan the narrative spine, section roles, density, and component system before writing.
6. **Draft**: Produce Markdown with profile frontmatter, clean headings, tables, captions, page breaks, and supported expression classes.
7. **Render check**: Use the bundled renderer when a file output exists or can be created safely.
8. **Revision**: Fix measure, density, contrast, overflow, broken images, weak hierarchy, or unsupported visual ideas.
9. **Report**: Return the chosen profile, changed files, render checks performed, and any remaining manual checks.

## Frontmatter Reference

```yaml
---
title: Document Title
styleProfile: technical-reference
theme: report
intent: reference
appearance: reader
appearanceBackground: plain
appearanceFont: noto-kr
appearanceRadius: none
appearanceFrame: lines
viewerChrome: minimal
toc: true
tocDepth: 3
tocStyle: flat
---
```

Use `intent: report` for business summaries, `intent: pitch` for presentation-like documents, `intent: reference` for dense technical docs, and `intent: narrative` for tutorials or essays.

## Supported Structure Patterns

| Pattern | Use for |
| --- | --- |
| `.cover` | title or opening page |
| `.dark` | section divider, close, or high-contrast summary |
| `.two-column` | side-by-side explanations |
| `.compare` | explicit before/after or option comparison |
| `.feature-grid` | 3-6 peer capabilities with short labels |
| `.stats` | true KPI cards, not arbitrary tables |
| `.problem-statement` | pain point framing |
| `.big-number-hero` | one important metric or claim |
| `.timeline` | 3-5 stages or events |
| `.evidence-ledger` | compact source/evidence table |
| `.priority-strip` | top-priority brief points |

Avoid turning every section into cards. If labels wrap badly or cards become mostly decoration, switch to a normal list, table, or two-column layout.

## Deck-Ready Markdown Rules

- Treat Markdown as the source contract: page boundaries, headings, evidence, and visual intent matter.
- Preserve page count when the user says "each page as a slide" or "keep the same slide count".
- Use explicit page breaks between slide-like pages.
- Keep one main message per page.
- For deck handoff, return a deck map with source page, title, role, density, layout, and verification risk.
- Do not expose temporary scripts or internal layout JSON unless the user asks.

## Production QA Checklist

- The final document satisfies every explicit user requirement.
- No fact, link, number, quote, or code identifier was silently changed.
- Headings form a clean outline.
- Tables have meaningful headers and are not too wide.
- Images have useful alt text or captions.
- Page breaks do not split paragraphs, lists, tables, or code blocks.
- Frontmatter matches the document purpose.
- The selected style profile matches the stated audience, reading mode, language, and delivery target.
- Long-form prose has a controlled measure while tables, code, diagrams, and figures can use the width they need.
- Rendered HTML has no obvious overlap, clipping, invisible text, broken images, or horizontal overflow.
- Blog embed output uses `--export-target blog-embed` when the target is an existing CMS, contains no fixed outline or zoom tools, and has exactly one collapsible in-flow TOC when `toc: true` (see the Responsive Table of Contents section of `references/html-rendering-rulebook.md`).
- Standalone output hides the fixed outline below 980px and shows a collapsed in-flow TOC instead; verify narrow-screen reading when the HTML will be opened on phones.

## Response Pattern

For planning, return:

| Section | Role | Source evidence | Layout / class | Risk |
| --- | --- | --- | --- | --- |

For final delivery, return changed file paths, render output paths, checks performed, and remaining manual checks. Keep the final response concise and grounded in the actual artifact.
