# Markdown Writer Adaptive Style QA

Date: 2026-10-31  
Result: **PASS**

## Acceptance contract

- Keep the content in ordinary Markdown.
- Infer document purpose and reading context from the user's request and source.
- Select a maintained style profile instead of repeating one generic design.
- Change presentation through frontmatter and renderer CSS without rewriting generated HTML.
- Preserve the same body structure and facts across style variants.
- Keep `tocStyle: indented` as the renderer compatibility default while adaptive profiles may choose `flat`.

## Adaptive assets

The Writer now provides 12 profiles:

1. `technical-reference`
2. `code-review`
3. `research-review`
4. `product-review`
5. `executive-report`
6. `data-analysis`
7. `tutorial`
8. `editorial-blog`
9. `incident-postmortem`
10. `decision-record`
11. `proposal-pitch`
12. `meeting-brief`

Each profile defines a purpose boundary, routing signals, a reusable Markdown template, and complete frontmatter for theme, intent, appearance, background, language-aware font, frame, viewer chrome, TOC depth, and TOC style.

## Same-Markdown render test

The automated test rendered one identical Markdown body through four profiles. Only frontmatter and resulting CSS classes differed.

| Profile | Theme | Appearance | Background | Font | Result |
| --- | --- | --- | --- | --- | --- |
| `technical-reference` | `report` | `reader` | `plain` | `source-sans` | PASS |
| `code-review` | `charcoal` | `clean` | `cloud` | `segoe` | PASS |
| `editorial-blog` | `paper` | `reader` | `linen` | `georgia` | PASS |
| `tutorial` | `workshop` | `reader` | `frost` | `source-sans` | PASS |

Verified invariants:

- all four outputs preserved the same title, paragraph, table, code, and three-heading outline;
- all four produced distinct `.studio-document` theme and appearance class sets;
- all adaptive outputs used `toc-style-flat` and retained three TOC entries;
- `editorial-blog` and `tutorial` selected long-form reader treatment;
- `code-review` selected a denser scanning treatment rather than reader layout.

### Browser-computed standalone HTML check

The regenerated Korean blog HTML was served locally and inspected in Chromium using computed styles.

| Check | Computed result | Result |
| --- | --- | --- |
| Selected profile classes | `theme-paper intent-narrative appearance-reader appearance-bg-linen appearance-font-noto-kr appearance-radius-soft` | PASS |
| Flat TOC x-position, depths 1/2/3 | `192.5px / 192.5px / 192.5px` | PASS |
| Flat TOC left margin, depths 1/2/3 | `0px / 0px / 0px` | PASS |
| TOC hierarchy without indentation | `16px / 14.88px / 13.76px` plus muted color on lower levels | PASS |
| Reader paragraph | `17px` text, `30.26px` line height, about `603.83px` rendered width | PASS |
| Wide data surface | table shell `920px`, wider than prose | PASS |
| Wrapping enhancement | heading `balance`; prose `pretty` | PASS |

Run the test:

```powershell
npm run test:adaptive-style-render
```

## UX evidence mapped to CSS

| Guidance | Implementation |
| --- | --- |
| 16px or larger body text | Reader paragraphs use `1.0625rem`; lists use `1.025rem`. |
| Comfortable long-form measure | Reader prose is capped at `68ch`; tables, code, figures, and diagrams remain full width. |
| At least 1.5 line height | Reader paragraphs use `1.78`; lists use `1.72`. |
| Headings closer to following content | Reader headings use a tight `1.18` line height and section rhythm rather than equal card padding. |
| Better short-line wrapping | Headings use `text-wrap: balance`; prose uses `text-wrap: pretty` as progressive enhancement. |
| Scannable TOC | Flat TOC keeps item/link start positions aligned; depth is expressed with size, weight, and color. |
| Keyboard visibility | TOC links have a visible `:focus-visible` outline. |
| Narrow-screen reflow | Reader measure becomes `100%` and side padding reduces at the existing mobile breakpoint. |
| Text-spacing resilience | Reader sections avoid fixed heights and preserve overflow/reflow behavior. |

Evidence sources:

- [U.S. Web Design System typography guidance](https://designsystem.digital.gov/components/typography/)
- [W3C Understanding Visual Presentation](https://www.w3.org/WAI/WCAG21/Understanding/visual-presentation)
- [W3C Understanding Text Spacing](https://www.w3.org/WAI/WCAG22/Understanding/text-spacing)
- [MDN text-wrap](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/text-wrap)
- [Nielsen Norman Group table-of-contents guidance](https://www.nngroup.com/articles/table-of-contents/)

## Test commands and results

| Command | Result |
| --- | --- |
| `npm run test:writer-styles` | PASS |
| `npm run test:toc-style` | PASS |
| `npm run test:adaptive-style-render` | PASS |
| `quick_validate.py ai_skills/shared/skills/markdown-writer` | PASS |
| `quick_validate.py .agents/skills/markdown-writer` | PASS |
| VSIX prepublish TypeScript build | PASS |
| Bundled CLI smoke test | PASS |
| Bundled Source Graph smoke test | PASS |

## Distribution artifact

The adaptive style assets, templates, references, renderer CSS, and `tocStyle` implementation are packaged in:

`vscode-extension/markdown-agent-docs-0.1.70.vsix`
