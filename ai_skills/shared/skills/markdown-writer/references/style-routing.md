# Adaptive Style Routing

Use this reference before choosing theme, appearance, layout classes, or a starter template.

## Build the style brief

Read the request and the full source, then classify six axes:

1. **Purpose**: explain, review, decide, persuade, teach, record, or report.
2. **Audience**: implementer, reviewer, researcher, executive, customer, or general reader.
3. **Reading mode**: continuous long-form reading, scanning, side-by-side comparison, or presentation.
4. **Evidence density**: prose-led, code-heavy, table-heavy, metric-heavy, or mixed.
5. **Language**: Korean, English, or mixed. Prefer `noto-kr` for Korean-heavy reading text.
6. **Delivery**: standalone HTML, blog embed, fragment, print, or deck-like pages.

State the result in one sentence: `Style profile: <id> — <reason>.`

## Selection precedence

Apply these rules in order:

1. Preserve explicit user choices.
2. Preserve existing frontmatter unless the user asked for redesign or it causes a verified render problem.
3. Select one primary profile from `assets/style-presets.json`.
4. Use a second profile only as a structural reference; never merge two visual systems indiscriminately.
5. If signals are weak, choose `technical-reference` for dense factual material or `editorial-blog` for continuous narrative prose.

The helper can surface candidates, but semantic judgment remains authoritative:

```bash
node scripts/style-profile.mjs suggest --text "Korean API migration tutorial with code examples" --language ko
node scripts/style-profile.mjs show tutorial --language ko --frontmatter
node scripts/style-profile.mjs resolve tutorial --source guide.md --language ko --frontmatter
```

## Profile boundaries

- `technical-reference`: API, architecture, setup, operations, or dense technical explanation.
- `code-review`: review findings, diffs, risks, severity, and remediation.
- `research-review`: source comparison, literature review, benchmark interpretation, or evidence synthesis.
- `product-review`: product or tool evaluation with criteria, tradeoffs, and recommendation.
- `executive-report`: decision-oriented summary for leadership with restrained metrics.
- `data-analysis`: quantitative findings, charts, tables, and methodology.
- `tutorial`: stepwise learning with checkpoints and runnable examples.
- `editorial-blog`: narrative article or essay intended for sustained reading.
- `incident-postmortem`: timeline, impact, cause, contributing factors, and actions.
- `decision-record`: ADR, RFC decision, alternatives, consequences, and status.
- `proposal-pitch`: persuasive proposal with problem, solution, proof, and next action.
- `meeting-brief`: agenda, decisions, owners, follow-ups, and compact context.

## Adaptation rules

- For more than 12 eligible headings, use `toc: true`, `tocDepth: 3`, and `tocStyle: flat` unless the user requests hierarchical indentation.
- Run `resolve` when a source file exists so dense outlines override short-document defaults such as a hidden TOC or depth 2.
- Long-form reading profiles should use `appearance: reader`; review and evidence profiles should use `clean` or `flat` for faster scanning.
- Clean and flat profiles still cap prose measure; tables, code, timelines, and evidence surfaces keep the wider scan canvas.
- Keep body text at least `1rem`; avoid display fonts for paragraphs.
- Prefer one accent hue and quiet surfaces. Do not turn every section into a card.
- Use the matching file in `assets/templates/` only as a structural starter. Remove all placeholders and preserve source facts.
- Use the selected profile's signature classes only where the section already plays that role. For example, do not label ordinary prose as a metric grid just to obtain decoration.
- A profile chooses presentation, not content. It must never invent evidence, metrics, conclusions, or citations.

## Required QA

Render the chosen output and verify:

- prose measure is comfortable and headings remain visually distinct;
- tables and code can use the full available width without forcing prose to do the same;
- the table of contents remains scannable on desktop and single-column on narrow screens;
- 200% zoom and text-spacing overrides do not clip or overlap content;
- style choices are traceable from the selected profile and frontmatter.
