# Readability and UX Evidence

Use these principles when converting Markdown to HTML. They are defaults, not permission to override an explicit user design.

## Evidence-backed defaults

| Concern | Default used by this skill | Basis |
| --- | --- | --- |
| Body size | At least `1rem` | [USWDS Typography](https://designsystem.digital.gov/components/typography/) recommends an effective 16px minimum for running text. |
| Prose measure | Target about `66ch`; permit 45–90 Latin characters and use a narrower measure for Korean/CJK | USWDS recommends 45–90 characters with 66 as a long-form target; [W3C Visual Presentation](https://www.w3.org/WAI/WCAG21/Understanding/visual-presentation) describes 80 glyphs maximum and 40 for CJK when the user selects that presentation. |
| Line height | `1.65–1.8` for long prose; at least `1.5` | USWDS and W3C both identify 1.5 as a useful baseline for extended text. |
| Paragraph rhythm | About `1em` between paragraphs | USWDS recommends whitespace instead of paragraph indentation and about 1em between paragraphs. |
| Heading rhythm | More space above than below | USWDS recommends headings sit closer to the content they introduce than to the preceding content. |
| Alignment | Flush left; no justified running text | USWDS notes that a stable left edge improves reading and browser justification remains problematic. |
| Wrapping | `text-wrap: balance` for short headings; `pretty` for long-form prose where supported | [MDN text-wrap](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/text-wrap) documents both values and their intended use. |
| Long TOC | Vertical by default; use a clearly labeled multicolumn layout only for many topics on wide screens | [Nielsen Norman Group TOC guidance](https://www.nngroup.com/articles/table-of-contents/) finds horizontal TOCs harder to scan and multicolumn useful for many topics. |
| User overrides | Content must not clip or overlap when text spacing is increased | [WCAG 2.2 Text Spacing](https://www.w3.org/WAI/WCAG22/Understanding/text-spacing) requires layouts to tolerate user spacing overrides. |

## CSS implementation pattern

The bundled renderer should express the principles with progressive enhancement:

```css
.appearance-reader .md-paragraph,
.appearance-reader .md-list,
.appearance-reader .md-blockquote {
  max-width: 68ch;
  font-size: 1.0625rem;
  line-height: 1.78;
  text-align: start;
  text-wrap: pretty;
}

.appearance-reader .section-heading {
  max-width: 28ch;
  line-height: 1.18;
  text-wrap: balance;
}
```

Do not apply the prose measure to code blocks, tables, diagrams, or wide figures. Those elements need the available width and their own overflow behavior.

For a long flat TOC, preserve source order and use CSS columns only on wide screens. Return to one column below the desktop breakpoint. The `flat` mode must keep all list-item and link start positions aligned; hierarchy comes from type size, weight, and color rather than margin.

## Markdown transformation rules

- Continuous article or tutorial prose: select a reader profile and keep paragraphs, lists, and blockquotes measure-limited.
- Review, incident, or decision content: use scanning-oriented profiles; surface severity, decision, owner, and status in headings or compact tables.
- Technical reference: keep prose narrow but allow code and tables to break out to full width.
- Presentation or pitch: do not force long-form reader constraints onto page-like sections.
- Korean-heavy text: use `word-break: keep-all`, a Korean-capable font stack, and a narrower effective measure than English.

## Verification

At desktop and narrow widths, verify that:

- body text is not smaller than 16px;
- prose line length is controlled while tables and code remain usable;
- headings wrap without isolated short final lines where the browser supports balancing;
- TOC labels, numbers, and focus styles remain visible;
- 200% zoom produces reflow without horizontal scrolling for normal prose;
- custom text spacing does not cause clipping, overlap, or hidden content.
