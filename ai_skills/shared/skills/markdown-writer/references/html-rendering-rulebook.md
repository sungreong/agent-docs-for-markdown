# HTML Rendering Rulebook

## Purpose

Use this rulebook whenever `md-presentation-composer` or `markdown-writer` creates, previews, exports, or QA-checks HTML from Markdown.

The goal is not to hand-author HTML. The goal is to keep Markdown as the source contract, then use the bundled renderer to produce predictable standalone, blog-embed, or fragment HTML.

## Non-Negotiables

- Do not author raw HTML in the Markdown source. Replace `<div>`, `<span>`, `<br>`, `<iframe>`, `<video>`, `<details>`, and `<summary>` with supported Markdown, callouts, tables, code blocks, page breaks, or Agent Docs classes.
- Do not assume a generic Markdown renderer. Use the bundled `markdown-writer` renderer when HTML output matters.
- Do not finalize from source inspection alone when rendering is possible. Render the actual artifact and inspect it.
- Preserve exact facts, links, quotes, numbers, code identifiers, table values, image paths, captions, and source references.
- Treat renderer warnings as QA inputs. Fix authoring issues when the warning points to broken content; report unresolved warnings when they are expected or unavoidable.

## Renderer Path

Use the installed agent folder. In a `.claude` workspace, the renderer is:

```bash
node .claude/skills/markdown-writer/scripts/md-to-html.mjs input.md --out .mps/writer-preview.html --standalone
```

The renderer uses these bundled files:

- `markdown-writer/scripts/md-to-html.mjs`
- `markdown-writer/public/document.css`
- `markdown-writer/public/core/*.js`

If this renderer is missing, do not invent a replacement workflow. Tell the user that the bundled `markdown-writer` skill needs to be reinstalled or copied back into the agent skill folder.

## Output Target Selection

Choose exactly one export target before rendering.

| Target | Command shape | Use when |
| --- | --- | --- |
| `standalone` | `--export-target standalone --standalone` | The user needs a shareable, openable HTML file with viewer chrome, outline, Mermaid support, code copy, embedded CSS, and local image embedding. |
| `blog-embed` | `--export-target blog-embed` | The user will paste HTML into a CMS or blog and the output must avoid full standalone page shell assumptions. |
| `fragment` | `--export-target fragment` | The user needs a small embeddable content fragment and will provide the surrounding page chrome separately. |

Default to `standalone` for previews and final HTML unless the user explicitly says blog, CMS, embed, content fragment, or asks to avoid viewer chrome.

## Command Rules

### Standalone Preview / Delivery

```bash
node .claude/skills/markdown-writer/scripts/md-to-html.mjs input.md --out .mps/writer-preview.html --export-target standalone --standalone
```

Use this when checking slide-like pages, outline navigation, local images, Mermaid, and code-copy behavior.

### Blog Embed

```bash
node .claude/skills/markdown-writer/scripts/md-to-html.mjs input.md --out .mps/writer-blog.html --export-target blog-embed
```

Use this when the artifact will live inside an existing site. Check that fixed viewer UI does not collide with the host page.

If the host owns the post title, pass `--host-provides-title` or use frontmatter
`hostProvidesTitle: true`. The first H1 becomes a zero-height anchor; subsequent
H1s and all body figures remain. `--no-host-provides-title` explicitly restores
the first title for blog output. This option never removes standalone titles.

Reader standalone uses a left-aligned 90% shell capped at 1400px; paragraphs use
up to 82% of that shell, capped at 960px. Narrow shells use 100%. CMS output must
use 100% of its host column with no second 90% reduction. Test hostile host rules
for headings, paragraphs, quotes, sections, images, code, and tables; all embed
selectors must remain scoped. Keep a separate CMS cover instead of repeating the
first technical figure as a cover.

For `viewerChrome: hidden`, verify Style/outline/navigation/warnings have zero
boxes, hidden tools reserve no right/bottom gutter, and the document transform is
`none`. Compare H1/quote/prose/H2/table/figure start lines within 1 CSS px over
390/768/1024/1440/1920px, file/localhost, and genuine browser zoom 80/100/125%.

### Fragment

```bash
node .claude/skills/markdown-writer/scripts/md-to-html.mjs input.md --out .mps/writer-fragment.html --export-target fragment
```

Use this for small reusable HTML sections. Do not expect full document navigation.

### Theme / Intent / Design

Prefer frontmatter for durable document settings:

```yaml
---
title: Document Title
theme: midnight
intent: pitch
design: stripe
pageWidth: 1120px
pageHeight: 720px
toc: false
---
```

Use CLI overrides such as `--theme`, `--intent`, or `--design` only for temporary preview comparison or when the source file cannot be edited.

## Internal Rendering Flow

The bundled renderer follows this order. Use it to diagnose failures:

1. Resolve the input Markdown path and output path.
2. Read Markdown as UTF-8, with fallback decoding for likely Korean Windows encodings.
3. Optionally strip detected email disclaimers when `--strip-email-disclaimer` is used.
4. Parse frontmatter, headings, blocks, references, page breaks, and supported Agent Docs classes.
5. Register built-in templates and render pages into `.studio-document` / `.document-shell` / `.doc-page` HTML.
6. Apply theme, intent, design, appearance, page size, Mermaid setting, and code-copy setting.
7. Inline local images for interactive exports unless disabled.
8. Wrap output as standalone HTML, blog embed HTML, or fragment HTML.
9. Write the HTML file as UTF-8.
10. Print conversion path and any `[md-to-html warning]` messages.

## Asset Rules

- Resolve relative images from the input Markdown directory unless `--base-dir` is provided.
- For standalone and blog-embed exports, local images should be embedded by default. Do not use `--no-embed-local-images` for shareable HTML unless the user explicitly wants external file references.
- Remote `http` / `https` images and existing `data:` URLs should remain unchanged.
- Missing local images should not stop export. The renderer preserves the original `src`, marks the failure, and shows a fallback region. Still report missing images in the final answer.
- Images need useful alt text or captions when they carry meaning.

## Mermaid, Code, and Interactivity

- Mermaid is enabled by default for interactive standalone and blog-embed output. Use `--no-mermaid` only when the host environment cannot run it or the user asks for static-only output.
- If Mermaid rendering fails, keep the source fallback visible rather than deleting the diagram.
- Code-copy controls are for interactive exports. Do not promise code-copy behavior for no-standalone fragments.
- Do not rely on hidden interaction for essential content. Saved HTML must remain understandable if scripts fail.

## Responsive Table of Contents

- Below 980px the standalone export hides the fixed right outline entirely and shows a collapsed, in-flow `목차 펼치기` details TOC at the top of the document. The fixed outline never overlays body text on narrow screens, regardless of page count.
- `blog-embed` never emits the fixed outline, zoom bar, or style menu. When `toc: true`, it emits one collapsible in-flow TOC (native `details`/`summary`, so it works when a CMS strips scripts): collapsed by default, expanded only when the embed root itself is 980px or wider.
- `toc: false` produces no new body TOC. `tocDepth` and `tocStyle` apply to the responsive TOC as well.
- Page-split documents get one document-wide TOC; headings that repeat across pages receive unique `-pN` ids so every TOC link resolves.
- Hosts with a fixed header can set `--mps-host-header-offset` (for example `80px`) on the embed root or an ancestor so anchor jumps land below the header. Do not add host-specific selectors or global `scroll-padding`.
- Completion check for a blog target: the output contains no `.export-outline` or `.export-slide-nav`, contains exactly one TOC when `toc: true`, and every TOC `href` matches a heading id in the same output. Otherwise regenerate with `--export-target blog-embed`.

## Authoring Rules That Affect HTML

- Official page break token:

```markdown
---
{: .page-break}
```

- Remove consecutive page breaks and trailing page breaks before rendering.
- Split dense tables, long code, and long image captions across pages instead of forcing one overcrowded page.
- Use `.table-fit` for wide tables, but preserve table headers and exact cell values.
- Use `.stats` only for true KPI cards, not evidence matrices or method/rank tables.
- Prefer semantic Markdown headings and lists so DOCX, HTML, and deck handoff all stay coherent.

## Visual QA Pass

After rendering, inspect the actual HTML at desktop and narrow/mobile widths.

Check:

- page count matches the Markdown page plan
- no blank pages
- no horizontal overflow
- headings, cards, table cells, and buttons do not clip or overlap
- dark/accent slides have readable heading, body, muted, link, and code text
- images load or show a clear fallback
- tables have meaningful headers and remain readable
- outline navigation and keyboard/prev/next controls work in standalone output
- blog embed output does not introduce fixed viewer chrome that conflicts with the host page

## Warning Handling

Use this triage when the renderer prints warnings:

| Warning type | Response |
| --- | --- |
| Encoding or mojibake | Reopen the Markdown, repair garbled text from source if possible, then render again. |
| Missing image | Verify path relative to the Markdown file. Fix path if wrong; otherwise report the missing asset. |
| Unsupported raw HTML | Replace with supported Markdown or Agent Docs classes. |
| Mermaid failure | Keep readable fallback source and report if diagram rendering remains unavailable. |
| Empty or tiny page | Merge with adjacent content, add necessary evidence/body text, or switch template. |
| Contrast/readability | Change template, text role, or theme; rerender before final delivery. |

## Final Report Requirements

When HTML was generated, final delivery must include:

- source Markdown path
- HTML output path
- export target used
- renderer command or command shape used
- checks performed: desktop/narrow, overflow, clipping, broken images, contrast, navigation where applicable
- unresolved renderer warnings or manual checks that could not be performed

Do not claim HTML QA was completed if the file was not rendered or visually inspected.
