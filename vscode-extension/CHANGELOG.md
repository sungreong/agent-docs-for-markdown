# Changelog

## 0.1.77 - 2026-12-13

- Defer loading the file index until needed. Use a direct child index for folder expansion and release large hidden indexes sooner.
- Search by folder and file name together, with a bounded result list. Open common settings from the file browser and preview.
- Reuse the graph canvas when zooming and panning. Improve label placement, small-panel layout and keyboard navigation.
- Group repeated saves during preview rendering and keep the last preview visible. Find text across slides with a compact search bar.

## 0.1.76 - 2026-12-13

- Speed up source graph builds and batch SQLite updates. Keep file-specific titles and heading IDs when documents share content.
- Preserve heading line numbers after reference definitions and keep repeated heading IDs unique across pages.

## 0.1.75 - 2026-11-13

- Hidden viewer chrome now hides Style together with the outline/navigation/warnings and reserves no outline or toolbar gutter. Hidden documents remain readable without transforms, including multi-page sources, and no longer intercept browser zoom shortcuts.
- Reader documents use a left-aligned 90% fluid shell capped at 1400px, with prose capped at 960px and wide tables/code/figures. Mobile shells keep the available width; titles, summaries and body elements share a left edge.
- Added `hostProvidesTitle: true` / `--host-provides-title` for CMS exports. It omits only the leading H1, retains its anchor and technical figures, and leaves standalone titles intact.
- Blog embeds fill the host column without nested width reduction. Scoped layout resets prevent host section, quote, paragraph, image, table and code rules from displacing content.
- Added real-source file/localhost, five-viewport, native Chrome 80/100/125% zoom and hostile CMS-theme regression checks.

## 0.1.74 - 2026-11-13

- Restored automatic wide-screen layout when a standalone document or an Auto-mode VS Code preview is widened again; explicit reader choices of Stack or Slides are preserved.
- Coordinated preview and standalone mode changes so their different responsive thresholds no longer compete.
- Fixed CSS scoping for responsive rules preceded by comments. Blog embeds now use their article container width for responsive breakpoints and cover sizing, including when scripts are removed.
- Collapsed image/text layouts on narrow screens and fixed padded comparison paragraphs extending outside their column.
- Kept the Style menu in document flow on narrow standalone screens so it cannot cover the TOC summary; reserved space beneath reading content for the bottom controls.
- Expanded browser regression coverage to all 12 writing profiles plus a technical-blog component fixture, testing repeated viewport/container width changes and CSS-only layouts.

## 0.1.73 - 2026-11-13

- Fixed inline TOC links and heading hash navigation so they activate the correct slide between 680px and 979px, including documents opened at a heading URL.
- Fit now accounts for the expanded outline's width and the inline TOC's height; changing outline or TOC state recalculates the available slide space.
- Page heading IDs are allocated before rendering and preserve existing suffix-like IDs, preventing a TOC entry from linking to a different heading after cross-page deduplication.

- Exported HTML below 980px no longer shows the fixed right outline. A collapsed, in-flow `목차 펼치기` table of contents (native `details`) is shown at the top of the document, for single- and multi-page documents alike. Desktop keeps the fixed outline, now with `aria-expanded`/`aria-controls`, and reserves space so the expanded outline no longer overlaps the body.
- Blog Paste HTML (`blog-embed`) with `toc: true` now keeps one collapsible body TOC, including page-split documents. It opens by default only when the embed container is 980px or wider, remembers the reader's choice per width bucket, and works without scripts. Headings repeated across pages get unique `-pN` ids so every TOC link resolves.
- Blog Paste HTML supports `--mps-host-header-offset` so anchor jumps clear a host's fixed header.
- The web studio now offers an export-target selector (HTML file / blog paste / content fragment) next to HTML save.
- Preview no longer auto-collapses the outline when the panel is narrow, so the reader's desktop collapsed/expanded choice is preserved.

## 0.1.72 - 2026-10-31

- Selecting a Graph tab now automatically restores the full graph if the tab was paused for inactivity. Switching to a code tab keeps the Graph tab available while its hidden webview context is released; returning to the Graph tab restores it without running a command.
- Hiding, pausing, or closing Graph now cancels in-flight Graph DB reads. Results from an earlier tab state can no longer redraw a hidden or disposed panel, avoiding unnecessary child-process memory during rapid tab switching.
- Verified the tab lifecycle in isolated VS Code profiles: the Graph tab remained open during code work, and its renderer count fell from two to one after a 30-second hidden period, then returned to two when the Graph tab was selected. Total VS Code RSS varies by run; measurements and limits are in the included `MEMORY_BENCHMARK.md`.

## 0.1.71 - 2026-10-31

- Source Graph now watches Markdown only while its panel is visible. Hidden-panel searches check the index on demand, and unchanged workspaces avoid DB rewrites.
- A visible Source Graph now closes after 5 idle minutes to release its renderer; a configurable pause mode keeps a lightweight tab with a resume button.
- Source Graph commands load their large module only when used. Active Graph file watching is scoped to its workspace folder, and the hidden Markdown File Browser stops watching and later releases its cached file list.
- Hidden Graph search now checks index freshness and returns results in one child process, reducing the extra search delay measured on a 240-file workspace.
- Added source-aware profile resolution so dense Markdown automatically receives a complete flat TOC even when a short-form preset normally hides or truncates navigation.
- Added 12 distinct profile signatures and root profile classes for reusable evidence, risk, metric, step, decision, persuasion, incident, and action-board treatments.
- Capped prose measure in clean and flat layouts while preserving full-width tables and code, and removed ambiguous nested subsection cards.
- Fixed mobile content-box overflow for lists, blockquotes, and callouts; all 12 identical-content browser variants now pass desktop and mobile audits.

## 0.1.70 - 2026-10-31

- Added adaptive Markdown Writer style routing with 12 reusable profiles and document templates for technical references, reviews, reports, tutorials, blogs, incidents, decisions, proposals, and meeting briefs.
- Added evidence-backed long-form readability rules for prose measure, line height, heading wrapping, keyboard focus, and responsive reader layouts.
- Added `tocStyle: flat|indented` frontmatter and `--toc-style` CLI support, preserving `indented` as the compatibility default.

## 0.1.69 - 2026-08-29

- Added `Agent Docs: Preview` as the first action in the editor title Agent Docs submenu.

## 0.1.68 - 2026-08-29

- Replaced the long `Agent Docs: Preview` editor title label with a preview icon, and grouped Refresh, Template Builder, Source Graph, and Export HTML under one Agent Docs submenu.

## 0.1.67 - 2026-07-11

- Fixed Marketplace README screenshots by using absolute GitHub raw image URLs.

## 0.1.34 - 2026-06-24

- Improved dark/accent slide contrast so body, muted, link, and inline-code text stay readable on dark backgrounds.
- Added a post-render color/font contrast harness to bundled document-writing skills so weak text/background pairings are revised before delivery.
- Added regression coverage for `.message .dark` and plain `.dark` slide rendering.

## 0.1.33 - 2026-06-24

- Improved card and feature-grid typography so long labels no longer render as oversized, awkwardly broken headings in VS Code webviews.
- Made column/card grids responsive in the bundled preview and narrow-panel webview overrides.
- Updated bundled document-writing skills to prefer compact card labels with body text and to avoid brittle heading-only cards.

## 0.1.32 - 2026-06-22

- Added HTML export target selection for Standalone HTML, Blog Embed HTML, and Content Fragment.
- Added Blog Embed output for existing site editors with scoped CSS, no fixed viewer chrome, and stack-first paginated content.
- Added CLI support for `--export-target standalone|blog-embed|fragment`.
- Changed Agent Docs File Browser prompts, sort/filter labels, folder summaries, and generated template defaults to English by default.
- Added `markdownAgentDocs.language` so Korean extension labels can be enabled explicitly with `"ko"`.
- Open exported `.html` and `.htm` files directly in the Agent Docs Viewer from the File Browser.
- Keep Edit Source, Refresh, and save-triggered preview updates available for HTML Viewer sessions.
- Fixed Edit Source fallback from Webview toolbar buttons so the current Markdown/HTML preview opens its original source file.
- Added document expression utilities: safe zone, problem statement, big-number hero, feature grid, metrics dashboard, contrast pair, gradient numbers, oversized text, and screenshot shadows.
- Added bundled `document-production-advisor` skill for request-contract tracing, render UX verification, HTML/blog/DOCX/PPTX-style handoff planning, and an in-extension render smoke-test example; updated `md-presentation-composer` with request tracing, expression utility, and DOCX handoff rules.
- Enhanced `Agent Docs: Install or Export Skills` so it can either save a selected skill as ZIP or update selected/all skills into the workspace root that matches the chosen source: Claude -> `.claude/skills`, Agents -> `.agents/skills`, Codex -> `.codex/skills`, workspace source -> `markdownAgentDocs.skillsDir`.

## 0.1.31 - 2026-06-20

- Added a Marketplace icon to the extension manifest.
- Packaged the icon as `assets/icon.png`.

## 0.1.30 - 2026-06-20

- Set the Marketplace publisher to `datanewbie-labs`.
- Updated repository, issues, and homepage metadata to the public GitHub repository.
- Refreshed install and cleanup docs for the published extension ID.

## 0.1.20 - 2026-06-13

- Added safe inline `<small>` rendering with nested Markdown inline formatting.
- Synced the bundled VS Code renderer with the web renderer.
- Added regression coverage for raw HTML details and small text rendering.

## 0.1.19 - 2026-05-24

- Added shared appearance controls for VS Code Preview and HTML export.
- Added Fill zoom for Slides mode.
- Expanded Agent Docs File Browser with extra extensions, focus mode, and non-Markdown editor opening.
- Preserved unsupported raw HTML as quality warnings or static callouts.
