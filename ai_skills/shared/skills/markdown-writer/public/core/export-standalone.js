import { escapeHtml } from './engine.js';
import {
  APPEARANCE_BACKGROUND_OPTIONS,
  APPEARANCE_FONT_OPTIONS,
  APPEARANCE_FRAME_OPTIONS,
  APPEARANCE_PRESET_OPTIONS,
  APPEARANCE_RADIUS_OPTIONS,
  VIEWER_CHROME_OPTIONS,
  buildAppearanceBodyAttributes,
  normalizeAppearanceOptions,
} from './appearance.js';

const DEFAULT_PAGE_WIDTH = '1120px';
const DEFAULT_PAGE_HEIGHT = '720px';

function findMatchingBrace(source = '', openIndex = 0) {
  let depth = 0;
  let quote = '';
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    const prev = source[index - 1];
    if (quote) {
      if (char === quote && prev !== '\\') quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitSelectors(selectorText = '') {
  const selectors = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (const char of String(selectorText || '')) {
    if (quote) {
      current += char;
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '[') depth += 1;
    if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) {
      selectors.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) selectors.push(current);
  return selectors;
}

function scopeOneSelector(selector = '', rootSelector = '.mps-embed-root') {
  const trimmed = String(selector || '').trim();
  if (!trimmed) return trimmed;
  if (trimmed.includes(rootSelector)) return trimmed;
  if (trimmed === 'html' || trimmed === 'body' || trimmed === ':root') return rootSelector;
  if (trimmed.startsWith('html ') || trimmed.startsWith('body ')) {
    return `${rootSelector} ${trimmed.replace(/^(html|body)\s+/, '')}`;
  }
  if (/^(html|body)(?=[.#:[\s]|$)/.test(trimmed)) {
    return trimmed.replace(/^(html|body)/, rootSelector);
  }
  return `${rootSelector} ${trimmed}`;
}

function scopeCssText(cssText = '', rootSelector = '.mps-embed-root') {
  const source = String(cssText || '');
  let output = '';
  let cursor = 0;

  while (cursor < source.length) {
    const openIndex = source.indexOf('{', cursor);
    if (openIndex === -1) {
      output += source.slice(cursor);
      break;
    }

    const selector = source.slice(cursor, openIndex);
    const closeIndex = findMatchingBrace(source, openIndex);
    if (closeIndex === -1) {
      output += source.slice(cursor);
      break;
    }

    const block = source.slice(openIndex + 1, closeIndex);
    // A comment before an at-rule is legal CSS. Ignore it for classification,
    // otherwise it gets prefixed as a selector and disables the responsive rule.
    const trimmedSelector = selector.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (/^@(media|supports|container)\b/i.test(trimmedSelector)) {
      output += `${selector}{${scopeCssText(block, rootSelector)}}`;
    } else if (/^@page\b/i.test(trimmedSelector)) {
      // Page margins belong to the CMS host and cannot be namespaced.
    } else if (/^@(font-face|keyframes|[-\w]+keyframes|property)\b/i.test(trimmedSelector)) {
      output += `${selector}{${block}}`;
    } else {
      const scopedSelector = splitSelectors(selector)
        .map((item) => scopeOneSelector(item, rootSelector))
        .join(', ');
      output += `${scopedSelector}{${block}}`;
    }
    cursor = closeIndex + 1;
  }

  return output;
}

function normalizeOutlineItems(items = []) {
  const seen = new Set();
  return (items || [])
    .map((item) => ({
      id: String(item?.id || '').trim(),
      title: String(item?.title || '').trim(),
      depth: Number(item?.depth || 2),
    }))
    .filter((item) => item.id && item.title && !seen.has(item.id) && seen.add(item.id));
}

function buildOutlineHtml(items = []) {
  const outline = normalizeOutlineItems(items);
  if (!outline.length) return '';
  const links = outline
    .map((item) => `<a href="#${escapeHtml(item.id)}" class="outline-depth-${Math.min(6, Math.max(1, item.depth))}" data-outline-id="${escapeHtml(item.id)}" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</a>`)
    .join('');
  return `
<aside class="export-outline" aria-label="Document outline">
  <div class="outline-head">
    <strong>Outline</strong>
    <button type="button" data-outline-toggle aria-expanded="true" aria-controls="export-outline-links">Hide</button>
  </div>
  <div class="outline-current">Current: <span data-outline-current>Top</span></div>
  <nav class="outline-links" id="export-outline-links">${links}</nav>
</aside>`;
}

const TOC_NAV_PATTERN = /<nav class="md-toc[^"]*"[\s\S]*?<\/nav>/;
const STUDIO_DOCUMENT_OPEN_PATTERN = /<div class="studio-document[^>]*>/;

// Native details/summary wrapper so the table of contents works without JS.
// Open/closed labels are swapped with CSS only.
function buildCollapsibleToc(tocNavHtml, className) {
  return `<details class="${className}" data-responsive-toc>
<summary><span class="toc-label-closed">목차 펼치기</span><span class="toc-label-open">목차 접기</span></summary>
${tocNavHtml}
</details>`;
}

function insertAtDocumentStart(renderedHtml, snippet) {
  const html = String(renderedHtml || '');
  const open = STUDIO_DOCUMENT_OPEN_PATTERN.exec(html);
  if (!open) return `${snippet}\n${html}`;
  const end = open.index + open[0].length;
  return `${html.slice(0, end)}\n${snippet}${html.slice(end)}`;
}

function buildStyleMenuHtml(appearanceOptions = {}) {
  const normalized = normalizeAppearanceOptions(appearanceOptions);
  const select = (name, label, options, selectedValue) => `
    <label>
      <span>${escapeHtml(label)}</span>
      <select data-appearance-control="${escapeHtml(name)}">
        ${options
          .map(
            (item) =>
              `<option value="${escapeHtml(item.value)}"${item.value === selectedValue ? ' selected' : ''}>${escapeHtml(item.label)}</option>`,
          )
          .join('')}
      </select>
    </label>`;

  return `
<details class="export-style-menu" data-export-style-menu>
  <summary>Style</summary>
  <div class="style-menu-grid">
    ${select('appearance', 'Preset', APPEARANCE_PRESET_OPTIONS, normalized.appearance)}
    ${select('appearanceBackground', 'Background', APPEARANCE_BACKGROUND_OPTIONS, normalized.appearanceBackground)}
    ${select('appearanceFont', 'Font', APPEARANCE_FONT_OPTIONS, normalized.appearanceFont)}
    ${select('appearanceRadius', 'Corners', APPEARANCE_RADIUS_OPTIONS, normalized.appearanceRadius)}
    ${select('appearanceFrame', 'Frame', APPEARANCE_FRAME_OPTIONS, normalized.appearanceFrame)}
    ${select('viewerChrome', 'Chrome', VIEWER_CHROME_OPTIONS, normalized.viewerChrome)}
  </div>
</details>`;
}

function buildEmbedEnhancementScript({ mermaid = true } = {}) {
  return `
(function () {
  const script = document.currentScript;
  const root = script ? script.previousElementSibling : null;
  if (!root || !root.classList || !root.classList.contains('mps-embed-root')) return;

  const copyTextWithFallback = async (text) => {
    const value = String(text || '');
    if (!value) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch (_) {
        // fallback below
      }
    }
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'absolute';
      area.style.left = '-9999px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.focus();
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  };

  root.addEventListener('click', async (event) => {
    const button = event.target && event.target.closest ? event.target.closest('[data-copy-code]') : null;
    if (!button || !root.contains(button)) return;
    event.preventDefault();
    const codeRoot = button.closest('.md-code');
    const source = codeRoot ? codeRoot.querySelector('.mermaid-source') : null;
    const code = codeRoot ? codeRoot.querySelector('pre code') : null;
    const text = (source && source.textContent) || (code && code.textContent) || '';
    const originalLabel = button.textContent || '복사';
    const ok = await copyTextWithFallback(text);
    button.textContent = ok ? '복사됨' : '복사 실패';
    window.setTimeout(() => {
      button.textContent = originalLabel;
    }, 1200);
  });

  // Responsive TOC: default-open only when this root itself is wide (>= 980px).
  // The user's choice is remembered per width bucket and is not overwritten by
  // repeated observer callbacks.
  const tocDetails = root.querySelector('details.mps-embed-toc');
  if (tocDetails) {
    // In-root jump so duplicate heading ids in other embeds cannot hijack the link.
    tocDetails.addEventListener('click', (event) => {
      const link = event.target && event.target.closest ? event.target.closest('a[href^="#"]') : null;
      if (!link || !tocDetails.contains(link)) return;
      let id = link.getAttribute('href').slice(1);
      try { id = decodeURIComponent(id); } catch (_) {}
      const target = Array.from(root.querySelectorAll('[id]')).find((node) => node.id === id);
      if (!target || typeof target.scrollIntoView !== 'function') return;
      event.preventDefault();
      target.scrollIntoView({ block: 'start' });
    });
    if (typeof ResizeObserver === 'function') {
      const saved = { narrow: false, wide: true };
      let bucket = '';
      let expectedOpen = null;
      tocDetails.addEventListener('toggle', () => {
        if (expectedOpen !== null && tocDetails.open === expectedOpen) {
          expectedOpen = null;
          return;
        }
        expectedOpen = null;
        if (bucket) saved[bucket] = tocDetails.open;
      });
      const applyBucket = (width) => {
        const next = width >= 980 ? 'wide' : 'narrow';
        if (next === bucket) return;
        bucket = next;
        if (tocDetails.open !== saved[next]) {
          expectedOpen = saved[next];
          tocDetails.open = saved[next];
        }
      };
      applyBucket(root.clientWidth);
      new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        applyBucket(entry && entry.contentRect ? entry.contentRect.width : root.clientWidth);
      }).observe(root);
    }
  }

  if (!${mermaid ? 'true' : 'false'}) return;
  const blocks = Array.from(root.querySelectorAll('.mermaid-block'));
  if (!blocks.length) return;
  const showFallback = (block) => {
    const fallback = block.querySelector('.mermaid-fallback');
    if (fallback) fallback.hidden = false;
    block.classList.remove('is-mermaid-ready');
  };
  const hideFallback = (block) => {
    const fallback = block.querySelector('.mermaid-fallback');
    if (fallback) fallback.hidden = true;
    block.classList.add('is-mermaid-ready');
  };
  const loadMermaid = () =>
    new Promise((resolve, reject) => {
      if (window.mermaid) {
        resolve(window.mermaid);
        return;
      }
      const loader = document.createElement('script');
      loader.src = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
      loader.async = true;
      loader.onload = () => resolve(window.mermaid || null);
      loader.onerror = () => reject(new Error('mermaid-load-failed'));
      document.head.appendChild(loader);
    });

  loadMermaid()
    .then((mermaid) => {
      if (!mermaid || typeof mermaid.initialize !== 'function' || typeof mermaid.render !== 'function') {
        blocks.forEach(showFallback);
        return;
      }
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
      return Promise.all(
        blocks.map(async (block, idx) => {
          const source = block.querySelector('.mermaid-source');
          const target = block.querySelector('.mermaid-render');
          if (!source || !target) {
            showFallback(block);
            return;
          }
          try {
            const renderId = 'mps-embed-mmd-' + idx + '-' + Date.now();
            const result = await mermaid.render(renderId, source.textContent || '');
            target.innerHTML = result.svg || '';
            hideFallback(block);
          } catch (error) {
            console.warn('[mps-embed-mermaid-render-failed]', error);
            showFallback(block);
          }
        }),
      );
    })
    .catch((error) => {
      console.warn('[mps-embed-mermaid-unavailable]', error);
      blocks.forEach(showFallback);
    });
})();
`;
}

export function buildEmbeddableHtmlFragment({
  renderedHtml = '',
  cssText = '',
  exportTarget = 'blog-embed',
  enableMermaid = true,
  exportWarnings = [],
  tocHtml = '',
  hostProvidesTitle = false,
} = {}) {
  const normalizedTarget = exportTarget === 'fragment' ? 'fragment' : 'blog-embed';
  const rootClass = normalizedTarget === 'fragment' ? 'mps-embed-root mps-content-fragment' : 'mps-embed-root mps-blog-embed';
  const warningItems = Array.isArray(exportWarnings) ? exportWarnings.filter(Boolean) : [];
  const warningHtml = warningItems.length
    ? `
  <aside class="mps-embed-warning" role="status">
    <strong>Conversion notes</strong>
    <ul>${warningItems.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
  </aside>`
    : '';
  const embedCss = normalizedTarget === 'blog-embed'
    ? String(cssText).replace(/@media\s*\(max-width:\s*([\d.]+(?:px|rem|em))\)/g, '@container mps-embed (max-width: $1)')
    : cssText;
  const scopedCss = scopeCssText(embedCss, '.mps-embed-root');
  // Body TOC: blog-embed gets one collapsible in-flow TOC (reusing the rendered
  // nav when the document is single-page); fragment keeps a static nav.
  const tocSource = String(tocHtml || '').trim();
  const existingTocNav = TOC_NAV_PATTERN.exec(String(renderedHtml || ''));
  let embedBodyHtml = renderedHtml;
  if (normalizedTarget === 'blog-embed' && hostProvidesTitle) {
    // Only the leading document H1 belongs to the host. Keep a lightweight
    // anchor so existing TOC/deep links remain valid, and retain all figures.
    embedBodyHtml = String(embedBodyHtml).replace(/<h1\b([^>]*)>[\s\S]*?<\/h1>/i, (heading, attrs) => {
      if (!/\bclass="[^"]*\bsection-heading\b/.test(attrs)) return heading;
      const id = attrs.match(/\bid="([^"]*)"/);
      return id ? `<span id="${id[1]}" class="mps-host-title-anchor" aria-hidden="true"></span>` : '';
    });
  }
  if (normalizedTarget === 'blog-embed') {
    if (existingTocNav) {
      embedBodyHtml = String(embedBodyHtml).replace(TOC_NAV_PATTERN, () => buildCollapsibleToc(existingTocNav[0], 'mps-embed-toc'));
    } else if (tocSource) {
      embedBodyHtml = insertAtDocumentStart(embedBodyHtml, buildCollapsibleToc(tocSource, 'mps-embed-toc'));
    }
  } else if (!existingTocNav && tocSource) {
    embedBodyHtml = insertAtDocumentStart(renderedHtml, tocSource);
  }
  const forceStackCss =
    normalizedTarget === 'blog-embed'
      ? `
.mps-embed-root.mps-blog-embed .studio-document {
  width: 100%;
  max-width: 100%;
  min-width: 0;
}
.mps-embed-root.mps-blog-embed .document-shell,
.mps-embed-root.mps-blog-embed .document-shell.is-paginated {
  display: grid;
  width: 100%;
  max-width: 100%;
  margin-inline: 0;
  min-width: 0;
  height: auto;
  gap: 20px;
  justify-items: stretch;
}
.mps-embed-root.mps-blog-embed .studio-document.appearance-reader .document-shell:not(.is-paginated) {
  width: 100%;
  max-width: 100%;
  margin-inline: 0;
}
.mps-embed-root.mps-blog-embed .md-section {
  float: none;
  position: static;
  width: auto;
  max-width: 100%;
  margin-left: 0;
  margin-right: 0;
  min-width: 0;
}
.mps-embed-root.mps-blog-embed .studio-document.appearance-reader .md-section,
.mps-embed-root.mps-blog-embed .studio-document.appearance-reader .document-intro,
.mps-embed-root.mps-blog-embed .studio-document.appearance-reader .md-toc {
  padding-left: 0;
  padding-right: 0;
}
.mps-embed-root.mps-blog-embed .section-heading,
.mps-embed-root.mps-blog-embed .md-paragraph,
.mps-embed-root.mps-blog-embed .md-blockquote,
.mps-embed-root.mps-blog-embed .md-callout,
.mps-embed-root.mps-blog-embed .md-list,
.mps-embed-root.mps-blog-embed .md-figure,
.mps-embed-root.mps-blog-embed .md-code,
.mps-embed-root.mps-blog-embed .md-table-shell {
  float: none;
  position: static;
  width: auto;
  max-width: 100%;
  margin-left: 0;
  margin-right: auto;
  text-align: start;
  overflow-wrap: anywhere;
}
.mps-embed-root.mps-blog-embed .md-blockquote {
  clear: both;
}
.mps-embed-root.mps-blog-embed .md-code {
  position: relative;
}
.mps-embed-root.mps-blog-embed .md-code pre {
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
}
.mps-embed-root.mps-blog-embed .md-table {
  float: none;
  width: 100%;
  max-width: 100%;
  margin-inline: 0;
}
.mps-embed-root.mps-blog-embed .md-figure img {
  float: none;
  position: static;
  width: 100%;
  margin-inline: 0;
  max-width: 100%;
  height: auto;
}
.mps-embed-root.mps-blog-embed .mps-host-title-anchor {
  display: block;
  height: 0;
}
.mps-embed-root.mps-blog-embed .document-shell.is-paginated .doc-page {
  display: grid;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: auto;
  min-height: 0;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  grid-template-rows: auto;
}
.mps-embed-root.mps-blog-embed .document-shell.is-paginated .doc-page-inner {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: auto;
  min-height: 0;
  overflow: visible;
}
.mps-embed-root.mps-blog-embed .section-heading {
  max-width: 100%;
  overflow-wrap: anywhere;
}
.mps-embed-root.mps-blog-embed .template-cover.section-dark {
  min-width: 0;
}
.mps-embed-root.mps-blog-embed .template-cover .section-heading.level-1 {
  font-size: clamp(2rem, 9vw, 3.5rem);
  font-size: clamp(2rem, 9cqi, 3.5rem);
}
.mps-embed-root.mps-blog-embed .document-shell.is-paginated .doc-page-footer {
  display: none;
}
@container mps-embed (max-width: 820px) {
  .mps-embed-root.mps-blog-embed .template-columns .multi-column-grid,
  .mps-embed-root.mps-blog-embed .half-bleed-grid {
    grid-template-columns: 1fr;
  }
  .mps-embed-root.mps-blog-embed .template-cover.section-dark {
    padding: clamp(1.25rem, 6cqi, 2rem) !important;
  }
  .mps-embed-root.mps-blog-embed .template-cover .section-heading.level-1,
  .mps-embed-root.mps-blog-embed .document-shell.is-paginated .section-heading.level-1 {
    font-size: clamp(2rem, 10cqi, 3rem);
  }
  .mps-embed-root.mps-blog-embed .cover-eyebrow {
    width: fit-content;
    max-width: 100%;
    white-space: normal;
  }
}
`
      : '';

  return `<meta charset="UTF-8">
<style data-md-studio-export-target="${escapeHtml(normalizedTarget)}">
.mps-embed-root {
  box-sizing: border-box;
  container: mps-embed / inline-size;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  color: inherit;
}
.mps-embed-root *,
.mps-embed-root *::before,
.mps-embed-root *::after {
  box-sizing: border-box;
}
.mps-embed-root img,
.mps-embed-root svg,
.mps-embed-root video,
.mps-embed-root canvas {
  max-width: 100%;
}
/* Host sticky/fixed header clearance for anchor jumps. Authors/hosts may set
   --mps-host-header-offset (e.g. 80px) on the root or an ancestor. */
.mps-embed-root [id] {
  scroll-margin-block-start: calc(var(--mps-host-header-offset, 0px) + 12px);
}
.mps-embed-root .mps-embed-toc {
  margin: 0 0 16px;
  border: 1px solid rgba(148, 163, 184, 0.5);
  border-radius: 8px;
}
.mps-embed-root .mps-embed-toc > summary {
  display: flex;
  align-items: center;
  min-height: 44px;
  padding: 0 14px;
  font-weight: 700;
  cursor: pointer;
}
.mps-embed-root .mps-embed-toc .toc-label-open,
.mps-embed-root .mps-embed-toc[open] .toc-label-closed {
  display: none;
}
.mps-embed-root .mps-embed-toc[open] .toc-label-open {
  display: inline;
}
.mps-embed-root .mps-embed-toc .md-toc {
  margin: 0;
  border: 0;
  border-top: 1px solid rgba(148, 163, 184, 0.35);
  border-radius: 0;
  box-shadow: none;
  padding: 8px 14px 12px;
}
.mps-embed-root .mps-embed-toc .md-toc a {
  display: inline-block;
  overflow-wrap: anywhere;
  padding-block: 4px;
}
.mps-embed-root .mps-embed-warning {
  margin: 0 0 16px;
  border: 1px solid rgba(253, 186, 116, 0.55);
  background: rgba(255, 247, 237, 0.95);
  color: #7c2d12;
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.5;
}
.mps-embed-root .mps-embed-warning ul {
  margin: 6px 0 0;
  padding-left: 18px;
}
${scopedCss}
${forceStackCss}
</style>
<div class="${rootClass}" data-md-studio-export-target="${escapeHtml(normalizedTarget)}" data-host-provides-title="${normalizedTarget === 'blog-embed' && hostProvidesTitle ? 'true' : 'false'}">
${warningHtml}
${embedBodyHtml}
</div>${normalizedTarget === 'blog-embed' ? `\n<script>\n${buildEmbedEnhancementScript({ mermaid: enableMermaid })}\n</script>` : ''}`;
}

function buildEnhancementScript({ mermaid = true, appearanceOptions = {} } = {}) {
  const normalizedAppearance = normalizeAppearanceOptions(appearanceOptions);
  const appearanceValues = APPEARANCE_PRESET_OPTIONS.map((item) => item.value);
  const backgroundValues = APPEARANCE_BACKGROUND_OPTIONS.map((item) => item.value);
  const fontValues = APPEARANCE_FONT_OPTIONS.map((item) => item.value);
  const radiusValues = APPEARANCE_RADIUS_OPTIONS.map((item) => item.value);
  const frameValues = APPEARANCE_FRAME_OPTIONS.map((item) => item.value);
  const chromeValues = VIEWER_CHROME_OPTIONS.map((item) => item.value);
  return `
(() => {
  try {
    const compactText = (value) =>
      String(value || '')
        .split(' ')
        .join('')
        .split('\\\\n')
        .join('')
        .split('\\\\r')
        .join('')
        .split('\\\\t')
        .join('')
        .trim();

    const appearanceValues = ${JSON.stringify(appearanceValues)};
    const backgroundValues = ${JSON.stringify(backgroundValues)};
    const fontValues = ${JSON.stringify(fontValues)};
    const radiusValues = ${JSON.stringify(radiusValues)};
    const frameValues = ${JSON.stringify(frameValues)};
    const chromeValues = ${JSON.stringify(chromeValues)};
    const defaultAppearance = ${JSON.stringify(normalizedAppearance)};

    function normalizeChoice(value, allowed, fallback) {
      const normalized = String(value || '').trim().toLowerCase();
      return allowed.indexOf(normalized) >= 0 ? normalized : fallback;
    }

    function normalizeAppearance(raw) {
      const value = raw || {};
      return {
        appearance: normalizeChoice(value.appearance, appearanceValues, 'default'),
        appearanceBackground: normalizeChoice(value.appearanceBackground, backgroundValues, 'default'),
        appearanceFont: normalizeChoice(value.appearanceFont, fontValues, 'default'),
        appearanceRadius: normalizeChoice(value.appearanceRadius, radiusValues, 'default'),
        appearanceFrame: normalizeChoice(value.appearanceFrame, frameValues, 'default'),
        viewerChrome: normalizeChoice(value.viewerChrome, chromeValues, 'full'),
      };
    }

    function removePrefixedClasses(node, prefixes) {
      if (!node || !node.classList) return;
      Array.from(node.classList).forEach((name) => {
        if (prefixes.some((prefix) => name === prefix || name.startsWith(prefix + '-'))) {
          node.classList.remove(name);
        }
      });
    }

    function setDataAttr(node, name, value, defaultValue) {
      if (!node) return;
      if (!value || value === defaultValue) {
        node.removeAttribute(name);
      } else {
        node.setAttribute(name, value);
      }
    }

    function applyAppearance(raw) {
      const next = normalizeAppearance(raw);
      const root = document.querySelector('.studio-document');
      const prefixes = ['appearance', 'appearance-bg', 'appearance-font', 'appearance-radius', 'appearance-frame'];
      removePrefixedClasses(root, prefixes);
      removePrefixedClasses(document.body, prefixes.concat(['viewer-chrome']));

      if (next.appearance !== 'default') {
        root && root.classList.add('appearance-' + next.appearance);
        document.body.classList.add('appearance-' + next.appearance);
      }
      if (next.appearanceBackground !== 'default') {
        root && root.classList.add('appearance-bg-' + next.appearanceBackground);
        document.body.classList.add('appearance-bg-' + next.appearanceBackground);
      }
      if (next.appearanceFont !== 'default') {
        root && root.classList.add('appearance-font-' + next.appearanceFont);
        document.body.classList.add('appearance-font-' + next.appearanceFont);
      }
      if (next.appearanceRadius !== 'default') {
        root && root.classList.add('appearance-radius-' + next.appearanceRadius);
        document.body.classList.add('appearance-radius-' + next.appearanceRadius);
      }
      if (next.appearanceFrame !== 'default') {
        root && root.classList.add('appearance-frame-' + next.appearanceFrame);
        document.body.classList.add('appearance-frame-' + next.appearanceFrame);
      }
      if (next.viewerChrome !== 'full') {
        document.body.classList.add('viewer-chrome-' + next.viewerChrome);
      }

      setDataAttr(root, 'data-appearance', next.appearance, 'default');
      setDataAttr(root, 'data-appearance-background', next.appearanceBackground, 'default');
      setDataAttr(root, 'data-appearance-font', next.appearanceFont, 'default');
      setDataAttr(root, 'data-appearance-radius', next.appearanceRadius, 'default');
      setDataAttr(root, 'data-appearance-frame', next.appearanceFrame, 'default');
      setDataAttr(document.body, 'data-appearance', next.appearance, 'default');
      setDataAttr(document.body, 'data-appearance-background', next.appearanceBackground, 'default');
      setDataAttr(document.body, 'data-appearance-font', next.appearanceFont, 'default');
      setDataAttr(document.body, 'data-appearance-radius', next.appearanceRadius, 'default');
      setDataAttr(document.body, 'data-appearance-frame', next.appearanceFrame, 'default');
      setDataAttr(document.body, 'data-viewer-chrome', next.viewerChrome, 'full');
      window.dispatchEvent(new CustomEvent('agentDocsAppearanceChanged', { detail: next }));
      return next;
    }

    function readAppearanceControls(menu) {
      const read = (name) => {
        const control = menu && menu.querySelector('[data-appearance-control="' + name + '"]');
        return control ? control.value : '';
      };
      return normalizeAppearance({
        appearance: read('appearance') || defaultAppearance.appearance,
        appearanceBackground: read('appearanceBackground') || defaultAppearance.appearanceBackground,
        appearanceFont: read('appearanceFont') || defaultAppearance.appearanceFont,
        appearanceRadius: read('appearanceRadius') || defaultAppearance.appearanceRadius,
        appearanceFrame: read('appearanceFrame') || defaultAppearance.appearanceFrame,
        viewerChrome: read('viewerChrome') || defaultAppearance.viewerChrome,
      });
    }

    function bindStyleMenu() {
      const menu = document.querySelector('[data-export-style-menu]');
      if (!menu || menu.hasAttribute('data-appearance-bound')) return;
      menu.setAttribute('data-appearance-bound', '1');
      menu.addEventListener('change', (event) => {
        const target = event.target;
        if (!target || !target.matches || !target.matches('[data-appearance-control]')) return;
        applyAppearance(readAppearanceControls(menu));
      });
      applyAppearance(readAppearanceControls(menu));
    }

    bindStyleMenu();

    const rawPages = Array.from(document.querySelectorAll('.doc-page'));
    const isMeaningful = (page) => {
      const inner = page && page.querySelector ? page.querySelector('.doc-page-inner') : null;
      if (!inner) return false;
      const text = compactText(inner.textContent || '');
      if (text) return true;
      return Boolean(inner.querySelector('img,table,pre,code,blockquote,ul,ol,section,article,figure,.mermaid-block'));
    };
    const pages = rawPages.filter(isMeaningful);
    rawPages.forEach((page) => {
      if (!isMeaningful(page)) page.remove();
    });

    const outline = document.querySelector('.export-outline');
    const outlineCurrent = outline ? outline.querySelector('[data-outline-current]') : null;
    const outlineLinks = outline ? Array.from(outline.querySelectorAll('[data-outline-id]')) : [];
    const outlineToggle = outline ? outline.querySelector('[data-outline-toggle]') : null;
    const requestedHash = window.location.hash;
    const setOutlineCollapsed = (collapsed) => {
      if (!outline) return;
      outline.classList.toggle('is-collapsed', collapsed);
      if (outlineToggle) {
        outlineToggle.textContent = collapsed ? 'Show' : 'Hide';
        outlineToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      }
      if (nav) updateScale();
    };
    if (outlineToggle && outline) {
      outlineToggle.addEventListener('click', () => {
        setOutlineCollapsed(!outline.classList.contains('is-collapsed'));
      });
    }
    // Below 980px the fixed outline is hidden by CSS and replaced by the in-flow
    // details TOC. Keep focus from being stranded inside the hidden sidebar.
    const inlineToc = document.querySelector('.export-inline-toc');
    if (outline && inlineToc && window.matchMedia) {
      const narrowQuery = window.matchMedia('(max-width: 979px)');
      const moveFocusOutOfOutline = () => {
        if (!narrowQuery.matches || !outline.contains(document.activeElement)) return;
        const summary = inlineToc.querySelector('summary');
        if (summary && typeof summary.focus === 'function') summary.focus();
      };
      if (typeof narrowQuery.addEventListener === 'function') narrowQuery.addEventListener('change', moveFocusOutOfOutline);
      else if (typeof narrowQuery.addListener === 'function') narrowQuery.addListener(moveFocusOutOfOutline);
    }

    const setActiveOutline = (sectionId) => {
      if (!outline) return;
      let activeText = 'Top';
      let activeLink = null;
      outlineLinks.forEach((link) => {
        const active = sectionId && link.dataset.outlineId === sectionId;
        link.classList.toggle('is-active', Boolean(active));
        if (active) {
          activeText = link.textContent || activeText;
          activeLink = link;
        }
      });
      if (outlineCurrent) {
        outlineCurrent.textContent = activeText;
        outlineCurrent.setAttribute('title', activeText);
      }
      if (activeLink && typeof activeLink.scrollIntoView === 'function') {
        activeLink.scrollIntoView({ block: 'nearest' });
      }
    };

    let index = 0;
    let nav = null;
    let prev = null;
    let next = null;
    let toggle = null;
    let count = null;
    let observer = null;
    let zoomLevel = null;
    let userStackPreference = null;
    let externalModeManaged = false;
    let autoFitScale = 1;
    let autoFillScale = 1;
    let autoZoomMode = 'fit';
    const ZOOM_STEPS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
    let zoomLabel = null;
    let zoomInBtn = null;
    let zoomOutBtn = null;
    let fitBtn = null;
    let fillBtn = null;
    let pageSep = null;
    let zoomSep = null;
    const rootDocument = document.querySelector('.studio-document');
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const scrollBehavior = reduceMotion ? 'auto' : 'smooth';

    const resolveOutlineTarget = (id) => {
      if (!id) return null;
      const byId = document.getElementById(id);
      if (byId) return byId;
      const fallback = Array.from(document.querySelectorAll('[data-section-id]')).find((node) => node.getAttribute('data-section-id') === id);
      return fallback || null;
    };

    const targetCache = new Map(
      outlineLinks.map((link) => {
        const id = link.dataset.outlineId || '';
        const target = resolveOutlineTarget(id);
        const page = target ? target.closest('.doc-page') : null;
        const pageIndex = page ? pages.indexOf(page) : -1;
        return [id, { target, pageIndex }];
      }),
    );

    const updateHash = (id) => {
      if (!id || !window.history || typeof window.history.replaceState !== 'function') return;
      try {
        window.history.replaceState(null, '', '#' + encodeURIComponent(id));
      } catch (_) {
        // noop
      }
    };

    const currentSectionFromPage = (page) => {
      if (!page) return '';
      const section = page.querySelector('[data-section-id]');
      return section ? section.getAttribute('data-section-id') || '' : '';
    };

    const decodeHashValue = (raw) => {
      let value = String(raw || '').replace(/^#/, '').trim();
      if (!value) return '';
      try {
        value = decodeURIComponent(value);
      } catch (_) {
        value = '';
      }
      return value;
    };

    const resolvePageIndexFromId = (id) => {
      const value = String(id || '').trim();
      if (!value || !pages.length) return -1;
      const exact = pages.findIndex((page) => String(page.id || '') === value);
      if (exact >= 0) return exact;
      const match = value.match(/^page-(\d+)$/i);
      if (!match) return -1;
      const numeric = Number(match[1]) - 1;
      if (!Number.isFinite(numeric)) return -1;
      return Math.min(Math.max(0, numeric), pages.length - 1);
    };

    function goToPage(nextIndex) {
      if (!pages.length) return;
      const parsed = Number(nextIndex);
      const bounded = Math.min(Math.max(0, Number.isFinite(parsed) ? parsed : 0), pages.length - 1);
      index = bounded;
      paint();
    }

    function updateZoomDisplay() {
      if (!zoomLabel) return;
      const isStacked = document.body.classList.contains('export-stacked');
      if (zoomLevel == null) {
        const scale = autoZoomMode === 'fill' ? autoFillScale : isStacked ? 1 : autoFitScale;
        const pct = Math.round(scale * 100);
        if (isStacked) {
          zoomLabel.textContent = autoZoomMode === 'fill' ? 'Fill (' + pct + '%)' : pct + '%';
        } else {
          zoomLabel.textContent = autoZoomMode === 'fill' ? 'Fill (' + pct + '%)' : 'Fit (' + pct + '%)';
        }
      } else {
        zoomLabel.textContent = Math.round(zoomLevel * 100) + '%';
      }
      if (fitBtn) fitBtn.classList.toggle('is-active', zoomLevel == null && autoZoomMode === 'fit');
      if (fillBtn) fillBtn.classList.toggle('is-active', zoomLevel == null && autoZoomMode === 'fill');
    }

    function updateControlState() {
      if (!nav) return;
      const isStacked = document.body.classList.contains('export-stacked');
      const hasSlides = pages.length > 1;
      nav.classList.toggle('is-stack-mode', isStacked);
      nav.classList.toggle('is-slides-mode', !isStacked && hasSlides);
      if (prev) prev.hidden = isStacked || !hasSlides;
      if (next) next.hidden = isStacked || !hasSlides;
      if (count) count.hidden = isStacked || !hasSlides;
      if (pageSep) pageSep.hidden = isStacked || !hasSlides;
      if (toggle) {
        toggle.hidden = !hasSlides;
        toggle.textContent = isStacked ? 'Slides' : 'Stack';
      }
      if (fitBtn) fitBtn.hidden = false;
      if (fillBtn) fillBtn.hidden = isStacked;
      if (zoomSep) zoomSep.hidden = false;
    }

    function applyZoom(level) {
      zoomLevel = level;
      updateScale();
    }

    function applyAutoZoom(mode) {
      const isStacked = document.body.classList.contains('export-stacked');
      autoZoomMode = mode === 'fill' && !isStacked ? 'fill' : 'fit';
      applyZoom(null);
    }

    function getCurrentAutoScale(isStacked) {
      if (autoZoomMode === 'fill') return autoFillScale;
      return isStacked ? 1 : autoFitScale;
    }

    function clampZoom(scale) {
      const parsed = Number(scale);
      if (!Number.isFinite(parsed) || parsed <= 0) return 1;
      return Math.max(0.25, Math.min(2, Number(parsed.toFixed(4))));
    }

    function zoomIn() {
      const isStacked = document.body.classList.contains('export-stacked');
      const current = zoomLevel != null ? zoomLevel : getCurrentAutoScale(isStacked);
      const nxt = ZOOM_STEPS.find((s) => s > current + 0.001);
      if (nxt != null) applyZoom(nxt);
    }

    function zoomOut() {
      const isStacked = document.body.classList.contains('export-stacked');
      const current = zoomLevel != null ? zoomLevel : getCurrentAutoScale(isStacked);
      const steps = ZOOM_STEPS.slice().reverse();
      const prv = steps.find((s) => s < current - 0.001);
      if (prv != null) {
        if (!isStacked && autoZoomMode === 'fit' && prv <= autoFitScale + 0.001) {
          applyZoom(null);
        } else {
          applyZoom(prv);
        }
      } else {
        applyZoom(null);
      }
    }

    function updateScale() {
      if (!rootDocument) return;
      const isStacked = document.body.classList.contains('export-stacked');
      const bodyStyle = getComputedStyle(document.body);
      const bodyPadding = parseFloat(bodyStyle.paddingLeft || '0') + parseFloat(bodyStyle.paddingRight || '0');
      const navHeight = 60;
      const availableWidth = Math.max(120, window.innerWidth - bodyPadding - 8);

      if (isStacked) {
        autoFillScale = 1;
        if (autoZoomMode === 'fill') autoZoomMode = 'fit';
        const scale = document.body.classList.contains('viewer-chrome-hidden') ? 1 : (zoomLevel != null ? zoomLevel : 1);
        document.documentElement.style.setProperty('--stacked-zoom', String(scale));
        rootDocument.style.removeProperty('--page-scale');
        document.body.classList.remove('export-slides-overflow');
        document.body.style.paddingRight = '';
        updateZoomDisplay();
        return;
      }

      const styles = getComputedStyle(rootDocument);
      const width = parseFloat(styles.getPropertyValue('--page-width')) || 0;
      const height = parseFloat(styles.getPropertyValue('--page-height')) || 0;
      if (!width || !height) {
        rootDocument.style.setProperty('--page-scale', '1');
        document.body.style.paddingRight = '';
        autoFitScale = 1;
        autoFillScale = 1;
        updateZoomDisplay();
        return;
      }
      const tocHeight = inlineToc && getComputedStyle(inlineToc).display !== 'none'
        ? inlineToc.getBoundingClientRect().height + 16 : 0;
      const styleMenu = document.querySelector('.export-style-menu');
      const menuHeight = styleMenu && getComputedStyle(styleMenu).position !== 'fixed' && getComputedStyle(styleMenu).display !== 'none'
        ? styleMenu.getBoundingClientRect().height + 12 : 0;
      const availableHeight = Math.max(120, window.innerHeight - navHeight - 40 - tocHeight - menuHeight);
      const fitScale = Math.min(1, availableWidth / width, availableHeight / height);
      autoFitScale = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
      autoFillScale = clampZoom(availableWidth / Math.max(1, width));
      const finalScale = zoomLevel != null ? zoomLevel : autoZoomMode === 'fill' ? autoFillScale : autoFitScale;
      rootDocument.style.setProperty('--page-scale', String(finalScale));
      document.body.classList.toggle('export-slides-overflow', finalScale > autoFitScale * 1.01);
      document.body.style.paddingRight = '';
      updateZoomDisplay();
    }

    function bindStackObserver() {
      if (observer) observer.disconnect();
      const targets = Array.from(document.querySelectorAll('[data-section-id]'));
      if (!targets.length) return;
      observer = new IntersectionObserver(
        (entries) => {
          let best = null;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            if (!best || entry.intersectionRatio > best.intersectionRatio) best = entry;
          }
          if (best) setActiveOutline(best.target.getAttribute('data-section-id') || '');
        },
        { root: null, threshold: [0.2, 0.5, 0.8] },
      );
      targets.forEach((node) => observer.observe(node));
    }

    function unbindStackObserver() {
      if (!observer) return;
      observer.disconnect();
      observer = null;
    }

    function paint() {
      if (!pages.length) return;
      pages.forEach((page, i) => page.classList.toggle('is-slide-active', i === index));
      if (!pages.some((page) => page.classList.contains('is-slide-active'))) {
        index = 0;
        pages[0].classList.add('is-slide-active');
      }
      if (count) count.textContent = String(index + 1) + ' / ' + String(pages.length);
      if (prev) prev.disabled = index === 0;
      if (next) next.disabled = index === pages.length - 1;
      updateScale();
      updateControlState();
      const currentSectionId = currentSectionFromPage(pages[index]);
      setActiveOutline(currentSectionId);
      updateHash(currentSectionId || (pages[index] && pages[index].id) || '');
    }

    function move(delta) {
      if (document.body.classList.contains('export-stacked')) return;
      goToPage(index + delta);
    }

    function resetZoomForModeSwitch(stacked) {
      zoomLevel = null;
      autoZoomMode = 'fit';
      autoFillScale = 1;
      document.body.classList.remove('export-slides-overflow');
      document.documentElement.style.setProperty('--stacked-zoom', '1');
      if (rootDocument) {
        rootDocument.style.removeProperty('--page-scale');
      }
      window.scrollTo({ left: 0, top: 0, behavior: 'auto' });
    }

    function switchMode(stacked) {
      const wasStacked = document.body.classList.contains('export-stacked');
      if (wasStacked !== stacked) resetZoomForModeSwitch(stacked);
      document.body.classList.toggle('export-stacked', stacked);
      document.body.classList.toggle('export-slides', !stacked && pages.length > 1);
      updateControlState();
      if (stacked) {
        unbindStackObserver();
        bindStackObserver();
        updateScale();
      } else {
        unbindStackObserver();
        paint();
      }
    }

    function shouldUseStackForViewport() {
      return document.body.classList.contains('viewer-chrome-hidden') || (window.matchMedia && window.matchMedia('(max-width: 680px)').matches);
    }

    function adaptModeToViewport() {
      if (pages.length < 2 || externalModeManaged) return;
      const stacked = document.body.classList.contains('viewer-chrome-hidden') || (userStackPreference == null ? shouldUseStackForViewport() : userStackPreference);
      if (stacked !== document.body.classList.contains('export-stacked')) switchMode(stacked);
    }

    // A VS Code preview has its own preferred-mode policy. Let that bridge own
    // automatic transitions instead of competing with the standalone threshold.
    window.addEventListener('agentDocsSetViewMode', (event) => {
      if (!event.detail || typeof event.detail.stacked !== 'boolean') return;
      externalModeManaged = true;
      if (pages.length > 1 && event.detail.stacked !== document.body.classList.contains('export-stacked')) {
        switchMode(event.detail.stacked);
      }
    });

    nav = document.createElement('div');
    nav.className = 'export-slide-nav';
    nav.innerHTML =
      '<button type="button" data-action="prev">&#8249;</button>' +
      '<span class="count">1 / 1</span>' +
      '<button type="button" data-action="next">&#8250;</button>' +
      '<span class="nav-sep nav-sep-pages"></span>' +
      '<button type="button" data-action="zoom-out" title="Zoom Out (Ctrl+-)">&#8722;</button>' +
      '<span class="zoom-label">Fit</span>' +
      '<button type="button" data-action="zoom-in" title="Zoom In (Ctrl+=)">+</button>' +
      '<button type="button" data-action="zoom-fit" title="Fit to Window (Ctrl+0)">Fit</button>' +
      '<button type="button" data-action="zoom-fill" title="Fill Width (Ctrl+9)">Fill</button>' +
      '<span class="nav-sep nav-sep-zoom"></span>' +
      '<button type="button" data-action="toggle">Stack</button>';
    document.body.appendChild(nav);
    prev = nav.querySelector('[data-action="prev"]');
    next = nav.querySelector('[data-action="next"]');
    toggle = nav.querySelector('[data-action="toggle"]');
    count = nav.querySelector('.count');
    zoomLabel = nav.querySelector('.zoom-label');
    zoomInBtn = nav.querySelector('[data-action="zoom-in"]');
    zoomOutBtn = nav.querySelector('[data-action="zoom-out"]');
    fitBtn = nav.querySelector('[data-action="zoom-fit"]');
    fillBtn = nav.querySelector('[data-action="zoom-fill"]');
    pageSep = nav.querySelector('.nav-sep-pages');
    zoomSep = nav.querySelector('.nav-sep-zoom');
    prev.addEventListener('click', () => move(-1));
    next.addEventListener('click', () => move(1));
    toggle.addEventListener('click', () => {
      userStackPreference = !document.body.classList.contains('export-stacked');
      switchMode(userStackPreference);
    });
    zoomInBtn.addEventListener('click', zoomIn);
    zoomOutBtn.addEventListener('click', zoomOut);
    fitBtn.addEventListener('click', () => applyAutoZoom('fit'));
    fillBtn.addEventListener('click', () => applyAutoZoom('fill'));

    if (pages.length >= 2) {
      document.body.classList.add('has-js-slides');
      switchMode(shouldUseStackForViewport());
      setOutlineCollapsed(true);
    } else {
      switchMode(true);
    }

    outlineLinks.forEach((link) => {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        const id = link.dataset.outlineId || '';
        if (!id) return;
        const resolved = targetCache.get(id) || { target: null, pageIndex: -1 };
        const target = resolved.target || resolveOutlineTarget(id);
        if (!target) return;
        if (pages.length > 1 && !document.body.classList.contains('export-stacked')) {
          if (resolved.pageIndex >= 0) {
            index = resolved.pageIndex;
            paint();
          }
          setActiveOutline(id);
          updateHash(id);
          return;
        }
        target.scrollIntoView({ behavior: scrollBehavior, block: 'start' });
        setActiveOutline(id);
        updateHash(id);
      });
    });

    document.addEventListener('click', (event) => {
      const link = event.target && event.target.closest ? event.target.closest('a[href^="#"]') : null;
      if (!link) return;
      if (!link.closest('.md-toc') && !link.getAttribute('href').startsWith('#page-')) return;
      const href = String(link.getAttribute('href') || '').trim();
      const hashId = decodeHashValue(href);
      const target = resolveOutlineTarget(hashId);
      const pageIndex = target ? pages.indexOf(target.closest('.doc-page')) : resolvePageIndexFromId(hashId);
      if (!target && pageIndex < 0) return;
      event.preventDefault();
      if (document.body.classList.contains('export-stacked')) {
        const targetPage = target || pages[pageIndex];
        if (targetPage && typeof targetPage.scrollIntoView === 'function') {
          targetPage.scrollIntoView({ behavior: scrollBehavior, block: 'start' });
        }
        updateHash(hashId);
        return;
      }
      if (pageIndex >= 0) goToPage(pageIndex);
      if (target) target.scrollIntoView({ behavior: 'auto', block: 'start' });
      setActiveOutline(hashId);
      updateHash(hashId);
    });

    const copyTextWithFallback = async (text) => {
      const value = String(text || '');
      if (!value) return false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(value);
          return true;
        } catch (_) {
          // fallback below
        }
      }
      try {
        const area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.focus();
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        return Boolean(ok);
      } catch (_) {
        return false;
      }
    };

    document.addEventListener('click', async (event) => {
      const button = event.target && event.target.closest ? event.target.closest('[data-copy-code]') : null;
      if (!button) return;
      event.preventDefault();
      const root = button.closest('.md-code');
      if (!root) return;
      const source = root.querySelector('.mermaid-source');
      const code = root.querySelector('pre code');
      const text = (source && source.textContent) || (code && code.textContent) || '';
      if (!text) return;
      const originalLabel = button.textContent || '복사';
      const ok = await copyTextWithFallback(text);
      button.textContent = ok ? '복사됨' : '복사 실패';
      window.setTimeout(() => {
        button.textContent = originalLabel;
      }, 1200);
    });

    window.addEventListener('keydown', (event) => {
      if (document.body.classList.contains('viewer-chrome-hidden')) return;
      const ctrl = event.ctrlKey || event.metaKey;
      if (ctrl && (event.key === '=' || event.key === '+')) {
        event.preventDefault();
        zoomIn();
        return;
      }
      if (ctrl && event.key === '-') {
        event.preventDefault();
        zoomOut();
        return;
      }
      if (ctrl && event.key === '0') {
        event.preventDefault();
        applyAutoZoom('fit');
        return;
      }
      if (ctrl && event.key === '9') {
        event.preventDefault();
        applyAutoZoom('fill');
        return;
      }
      if (!ctrl) {
        if (event.key === 'ArrowRight' || event.key === 'PageDown') {
          event.preventDefault();
          move(1);
        } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
          event.preventDefault();
          move(-1);
        } else if (String(event.key || '').toLowerCase() === 's' && toggle) {
          toggle.click();
        }
      }
    });
    window.addEventListener('resize', () => {
      adaptModeToViewport();
      updateScale();
    });
    window.addEventListener('agentDocsAppearanceChanged', () => {
      if (document.body.classList.contains('viewer-chrome-hidden')) switchMode(true);
      else adaptModeToViewport();
      updateScale();
    });
    if (inlineToc) inlineToc.addEventListener('toggle', updateScale);
    const flowStyleMenu = document.querySelector('.export-style-menu');
    if (flowStyleMenu) flowStyleMenu.addEventListener('toggle', updateScale);

    setActiveOutline(currentSectionFromPage(pages[index] || null));
    let initialHash = decodeHashValue(requestedHash || '');
    if (initialHash) {
      const pageIndex = resolvePageIndexFromId(initialHash);
      if (pageIndex >= 0) {
        if (pages.length > 1 && !document.body.classList.contains('export-stacked')) {
          goToPage(pageIndex);
        } else {
          const pageTarget = pages[pageIndex] || document.getElementById(initialHash);
          if (pageTarget && typeof pageTarget.scrollIntoView === 'function') {
            pageTarget.scrollIntoView({ behavior: 'auto', block: 'start' });
          }
        }
      } else {
        const resolved = targetCache.get(initialHash) || { target: null, pageIndex: -1 };
        const target = resolved.target || resolveOutlineTarget(initialHash);
        if (target) {
          if (pages.length > 1 && !document.body.classList.contains('export-stacked') && resolved.pageIndex >= 0) {
            goToPage(resolved.pageIndex);
          }
          target.scrollIntoView({ behavior: 'auto', block: 'start' });
          setActiveOutline(initialHash);
          updateHash(initialHash);
        }
      }
    }

    window.addEventListener('hashchange', () => {
      const hashId = decodeHashValue(window.location.hash || '');
      if (!hashId || document.body.classList.contains('export-stacked')) return;
      const target = resolveOutlineTarget(hashId);
      const pageIndex = target ? pages.indexOf(target.closest('.doc-page')) : resolvePageIndexFromId(hashId);
      if (pageIndex >= 0) {
        goToPage(pageIndex);
        if (target) target.scrollIntoView({ behavior: 'auto', block: 'start' });
        setActiveOutline(hashId);
        updateHash(hashId);
      }
    });

    const mermaidEnabled = ${mermaid ? 'true' : 'false'};
    if (!mermaidEnabled) return;

    const blocks = Array.from(document.querySelectorAll('.mermaid-block'));
    if (!blocks.length) return;
    const showFallback = (block) => {
      const fallback = block.querySelector('.mermaid-fallback');
      if (fallback) fallback.hidden = false;
      block.classList.remove('is-mermaid-ready');
    };
    const hideFallback = (block) => {
      const fallback = block.querySelector('.mermaid-fallback');
      if (fallback) fallback.hidden = true;
      block.classList.add('is-mermaid-ready');
    };
    const loadMermaid = () =>
      new Promise((resolve, reject) => {
        if (window.mermaid) {
          resolve(window.mermaid);
          return;
        }
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
        script.async = true;
        script.onload = () => resolve(window.mermaid || null);
        script.onerror = () => reject(new Error('mermaid-load-failed'));
        document.head.appendChild(script);
      });

    loadMermaid()
      .then((mermaid) => {
        if (!mermaid || typeof mermaid.initialize !== 'function' || typeof mermaid.render !== 'function') {
          blocks.forEach(showFallback);
          return;
        }
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
        return Promise.all(
          blocks.map(async (block, idx) => {
            const source = block.querySelector('.mermaid-source');
            const target = block.querySelector('.mermaid-render');
            if (!source || !target) {
              showFallback(block);
              return;
            }
            const code = source.textContent || '';
            try {
              const renderId = 'mmd-' + idx + '-' + Date.now();
              const result = await mermaid.render(renderId, code);
              target.innerHTML = result.svg || '';
              hideFallback(block);
            } catch (error) {
              console.warn('[mermaid-render-failed]', error);
              showFallback(block);
            }
          }),
        );
      })
      .catch((error) => {
        console.warn('[mermaid-unavailable]', error);
        blocks.forEach(showFallback);
      });
  } catch (error) {
    console.error('[slide-init-failed]', error);
  }
})();
`;
}

export function buildStandaloneHtmlDocument({
  title = 'Document',
  renderedHtml = '',
  cssText = '',
  pageCount = 0,
  outlineItems = [],
  tocHtml = '',
  enableMermaid = true,
  exportWarnings = [],
  appearance = {},
} = {}) {
  const normalizedAppearance = normalizeAppearanceOptions(appearance);
  const tocNav = TOC_NAV_PATTERN.exec(String(renderedHtml || ''));
  const inlineTocSource = String(tocHtml || '').trim() || (tocNav ? tocNav[0] : '');
  const bodyRenderedHtml = inlineTocSource
    ? insertAtDocumentStart(renderedHtml, buildCollapsibleToc(inlineTocSource, 'export-inline-toc'))
    : renderedHtml;
  const bodyAttrs = buildAppearanceBodyAttributes(normalizedAppearance);
  const bodyClass = bodyAttrs.className ? ` class="${escapeHtml(bodyAttrs.className)}"` : '';
  const bodyData = bodyAttrs.attrs ? ` ${bodyAttrs.attrs}` : '';
  const fallbackNav =
    pageCount > 1
      ? `
<nav class="export-fallback-nav" aria-label="Page navigation">
  <span>Pages:</span>
  ${Array.from({ length: pageCount }, (_, index) => `<a href="#page-${index + 1}">${index + 1}</a>`).join('')}
</nav>`
      : '';
  const outlineHtml = buildOutlineHtml(outlineItems);
  const styleMenuHtml = buildStyleMenuHtml(normalizedAppearance);
  const warningItems = Array.isArray(exportWarnings) ? exportWarnings.filter(Boolean) : [];
  const warningHtml = warningItems.length
    ? `
<aside class="export-warning" role="status" aria-live="polite">
  <strong>변환 품질 안내</strong>
  <ul>${warningItems.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
</aside>`
    : '';
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    body {
      margin: 0;
      padding: 24px;
      background: #edf2f9;
      font-family: Inter, Pretendard, 'Noto Sans KR', system-ui, sans-serif;
    }
    body.appearance-clean,
    body.appearance-flat,
    body.appearance-reader {
      background: #f8fafc;
    }
    body.appearance-print,
    body.appearance-bg-plain {
      background: #ffffff;
    }
    body.appearance-bg-transparent {
      background: transparent;
    }
    body.appearance-bg-paper {
      background: #f3e7d5;
    }
    body.appearance-bg-linen {
      background: #efe0ce;
    }
    body.appearance-bg-ivory {
      background: #e7e9d1;
    }
    body.appearance-bg-cloud {
      background: #e1e7ef;
    }
    body.appearance-bg-frost {
      background: #d4eaf0;
    }
    body.appearance-bg-sand {
      background: #e6d2aa;
    }
    body.appearance-bg-rose {
      background: #efd2dc;
    }
    body.appearance-bg-lavender {
      background: #ddd4f2;
    }
    body.appearance-bg-mist {
      background: #e4edf7;
    }
    body.appearance-bg-sage {
      background: #e1ece2;
    }
    body.appearance-bg-mint {
      background: #d1eadc;
    }
    body.appearance-bg-sky {
      background: #cee3f6;
    }
    body.appearance-bg-ink {
      background: #080c12;
    }
    body.appearance-bg-graphite {
      background: #0f1217;
    }
    body.appearance-bg-navy {
      background: #08121e;
    }
    body.appearance-bg-sepia {
      background: #ddc49e;
    }
    ${cssText}
    body.export-slides {
      background: #edf2f9;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    body.export-slides.appearance-bg-transparent,
    body.export-slides.appearance-bg-mist {
      background: #e4edf7;
    }
    body.export-slides.appearance-bg-paper {
      background: #f3e7d5;
    }
    body.export-slides.appearance-bg-linen {
      background: #efe0ce;
    }
    body.export-slides.appearance-bg-ivory {
      background: #e7e9d1;
    }
    body.export-slides.appearance-bg-cloud {
      background: #e1e7ef;
    }
    body.export-slides.appearance-bg-frost {
      background: #d4eaf0;
    }
    body.export-slides.appearance-bg-sand {
      background: #e6d2aa;
    }
    body.export-slides.appearance-bg-rose {
      background: #efd2dc;
    }
    body.export-slides.appearance-bg-lavender {
      background: #ddd4f2;
    }
    body.export-slides.appearance-bg-sage {
      background: #e1ece2;
    }
    body.export-slides.appearance-bg-mint {
      background: #d1eadc;
    }
    body.export-slides.appearance-bg-sky {
      background: #cee3f6;
    }
    body.export-slides.appearance-bg-ink {
      background: #080c12;
    }
    body.export-slides.appearance-bg-graphite {
      background: #0f1217;
    }
    body.export-slides.appearance-bg-navy {
      background: #08121e;
    }
    body.export-slides.appearance-bg-sepia {
      background: #ddc49e;
    }
    body.export-slides .studio-document {
      width: min(100%, var(--page-width, ${DEFAULT_PAGE_WIDTH}));
      height: auto;
    }
    body.export-slides .document-shell.is-paginated {
      max-width: none;
      height: auto;
      display: block;
    }
    body.export-slides .doc-page {
      display: none;
      width: var(--page-width, ${DEFAULT_PAGE_WIDTH});
      height: var(--page-height, ${DEFAULT_PAGE_HEIGHT});
      min-height: var(--page-height, ${DEFAULT_PAGE_HEIGHT});
      margin: 0 auto;
    }
    body.export-slides .doc-page.is-slide-active {
      display: grid;
      grid-template-rows: minmax(0, 1fr) auto;
      transform-origin: top center;
      transform: scale(var(--page-scale, 1));
      margin-left: calc((100% - var(--page-width, ${DEFAULT_PAGE_WIDTH})) / 2);
      margin-right: 0;
    }
    body.export-slides .doc-page-inner {
      height: 100%;
      min-height: 0;
      overflow: auto;
    }
    .export-slide-nav {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 30;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: rgba(255, 255, 255, 0.92);
      color: #1e293b;
      border: 1px solid rgba(191, 203, 222, 0.8);
      border-radius: 999px;
      padding: 8px 10px;
      backdrop-filter: blur(8px);
      box-shadow: 0 2px 12px rgba(30, 41, 59, 0.1);
    }
    .export-slide-nav.is-stack-mode {
      gap: 6px;
      padding: 7px 9px;
    }
    .export-slide-nav button {
      border: 1px solid rgba(191, 203, 222, 0.8);
      background: #f1f5fb;
      color: #1e293b;
      border-radius: 999px;
      padding: 6px 10px;
      cursor: pointer;
    }
    .export-slide-nav button:disabled {
      opacity: 0.45;
      cursor: default;
    }
    .export-slide-nav .count {
      min-width: 62px;
      text-align: center;
      font-size: 13px;
    }
    .export-slide-nav .nav-sep {
      width: 1px;
      height: 18px;
      background: rgba(148, 163, 184, 0.4);
      margin: 0 2px;
      flex-shrink: 0;
    }
    .export-slide-nav .zoom-label {
      min-width: 76px;
      text-align: center;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      color: #5b677c;
    }
    .export-slide-nav button[data-action="zoom-fit"].is-active,
    .export-slide-nav button[data-action="zoom-fill"].is-active {
      background: rgba(58, 99, 214, 0.12);
      border-color: rgba(58, 99, 214, 0.4);
      color: #3a63d6;
    }
    .export-style-menu {
      position: fixed;
      top: 14px;
      left: 14px;
      z-index: 32;
      width: min(238px, calc(100vw - 28px));
      color: #1e293b;
      font-size: 12px;
      font-family: Inter, Pretendard, 'Noto Sans KR', system-ui, sans-serif;
    }
    .export-style-menu summary {
      width: max-content;
      list-style: none;
      cursor: pointer;
      border: 1px solid rgba(191, 203, 222, 0.88);
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.92);
      padding: 8px 12px;
      box-shadow: 0 2px 12px rgba(30, 41, 59, 0.09);
      backdrop-filter: blur(8px);
      font-weight: 800;
    }
    .export-style-menu summary::-webkit-details-marker {
      display: none;
    }
    .export-style-menu[open] summary {
      margin-bottom: 8px;
    }
    .export-style-menu .style-menu-grid {
      display: grid;
      gap: 8px;
      padding: 10px;
      border: 1px solid rgba(191, 203, 222, 0.88);
      border-radius: 12px;
      background: rgba(255, 255, 255, 0.95);
      box-shadow: 0 10px 28px rgba(30, 41, 59, 0.14);
      backdrop-filter: blur(10px);
    }
    .export-style-menu label {
      display: grid;
      grid-template-columns: 76px minmax(0, 1fr);
      align-items: center;
      gap: 8px;
    }
    .export-style-menu label span {
      color: #5b677c;
      font-weight: 700;
    }
    .export-style-menu select {
      width: 100%;
      min-width: 0;
      border: 1px solid rgba(191, 203, 222, 0.9);
      border-radius: 7px;
      background: #f8fafc;
      color: #1e293b;
      padding: 6px 8px;
      font: inherit;
    }
    body.export-stacked .studio-document {
      transform-origin: top center;
      transform: scale(var(--stacked-zoom, 1));
      width: calc(100% / var(--stacked-zoom, 1));
    }
    body.export-slides.export-slides-overflow {
      align-items: flex-start;
      overflow: auto;
      padding-top: 20px;
    }
    .export-fallback-nav {
      position: fixed;
      left: 16px;
      bottom: 16px;
      z-index: 29;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 8px 10px;
      border-radius: 999px;
      border: 1px solid rgba(191, 203, 222, 0.8);
      background: rgba(255, 255, 255, 0.92);
      color: #1e293b;
      backdrop-filter: blur(8px);
      font-size: 12px;
      box-shadow: 0 2px 12px rgba(30, 41, 59, 0.1);
    }
    .export-fallback-nav a {
      color: #3a63d6;
      text-decoration: none;
      border: 1px solid rgba(191, 203, 222, 0.8);
      border-radius: 999px;
      padding: 4px 8px;
      background: #f1f5fb;
    }
    body.has-js-slides .export-fallback-nav {
      display: none;
    }
    .export-outline {
      position: fixed;
      top: 14px;
      right: 14px;
      z-index: 28;
      width: min(260px, 28vw);
      max-height: calc(100vh - 112px);
      overflow: auto;
      padding: 8px;
      border-radius: 12px;
      border: 1px solid rgba(191, 203, 222, 0.8);
      background: rgba(255, 255, 255, 0.88);
      color: #1e293b;
      backdrop-filter: blur(8px);
      box-shadow: 0 2px 12px rgba(30, 41, 59, 0.08);
    }
    .export-outline .outline-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }
    .export-outline .outline-head strong {
      font-size: 13px;
    }
    .export-outline .outline-head button {
      border: 1px solid rgba(191, 203, 222, 0.8);
      background: #f1f5fb;
      color: #1e293b;
      border-radius: 999px;
      padding: 4px 8px;
      cursor: pointer;
      font-size: 11px;
    }
    .export-outline .outline-current {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 11px;
      color: #5b677c;
      margin-bottom: 7px;
    }
    .export-outline .outline-links {
      display: grid;
      gap: 4px;
    }
    .export-outline .outline-links a {
      color: #1e293b;
      text-decoration: none;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 5px 7px;
      border-radius: 7px;
      border: 1px solid transparent;
      background: rgba(30, 41, 59, 0.04);
      font-size: 12px;
      line-height: 1.25;
    }
    .export-outline .outline-links a.outline-depth-3 { padding-left: 16px; }
    .export-outline .outline-links a.outline-depth-4 { padding-left: 25px; }
    .export-outline .outline-links a.outline-depth-5 { padding-left: 34px; }
    .export-outline .outline-links a.outline-depth-6 { padding-left: 43px; }
    .export-outline .outline-links a.is-active {
      border-color: rgba(58, 99, 214, 0.5);
      background: rgba(58, 99, 214, 0.14);
      color: #284fcb;
      font-weight: 700;
    }
    .export-outline.is-collapsed {
      width: auto;
      max-width: 120px;
      overflow: hidden;
    }
    .export-outline.is-collapsed .outline-current,
    .export-outline.is-collapsed .outline-links {
      display: none;
    }
    .export-inline-toc {
      display: none;
      margin: 0 0 16px;
      border: 1px solid rgba(191, 203, 222, 0.8);
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.94);
      color: #1e293b;
    }
    .export-inline-toc > summary {
      display: flex;
      align-items: center;
      min-height: 44px;
      padding: 0 14px;
      font-weight: 700;
      cursor: pointer;
    }
    .export-inline-toc > summary:focus-visible {
      outline: 2px solid #3a63d6;
      outline-offset: 2px;
    }
    .export-inline-toc .toc-label-open,
    .export-inline-toc[open] .toc-label-closed {
      display: none;
    }
    .export-inline-toc[open] .toc-label-open {
      display: inline;
    }
    .export-inline-toc .md-toc {
      margin: 0;
      border: 0;
      border-top: 1px solid rgba(191, 203, 222, 0.6);
      border-radius: 0;
      box-shadow: none;
      padding: 8px 14px 12px;
    }
    .export-inline-toc .md-toc a {
      display: inline-block;
      overflow-wrap: anywhere;
      padding-block: 4px;
    }
    @media (min-width: 980px) {
      body:not(.viewer-chrome-hidden):has(.export-outline:not(.is-collapsed)) {
        padding-right: calc(min(260px, 28vw) + 58px);
      }
      body.viewer-chrome-minimal:has(.export-outline:not(.is-collapsed)) {
        padding-right: 216px;
      }
      body.viewer-chrome-hidden {
        padding-right: 24px;
      }
    }
    @media (max-width: 979px) {
      .export-outline {
        display: none;
      }
      .export-inline-toc {
        display: block;
      }
      body:has(.export-inline-toc) .studio-document .md-toc:not(.export-inline-toc .md-toc) {
        display: none;
      }
    }
    .export-warning {
      position: fixed;
      left: 16px;
      top: 16px;
      z-index: 31;
      max-width: min(620px, calc(100vw - 420px));
      border: 1px solid rgba(253, 186, 116, 0.55);
      background: rgba(124, 45, 18, 0.9);
      color: #ffedd5;
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 12px;
      line-height: 1.5;
    }
    .export-warning ul {
      margin: 6px 0 0;
      padding-left: 16px;
    }
    .export-warning li + li {
      margin-top: 4px;
    }
    .doc-page [data-section-id],
    .doc-page .section-heading[id] {
      scroll-margin-top: 18px;
    }
    body.export-stacked {
      background: #edf2f9;
      display: block;
      padding: 24px 24px var(--viewer-bottom-padding, 84px);
    }
    body.export-stacked.appearance-bg-transparent,
    body.export-stacked.appearance-bg-mist {
      background: #e4edf7;
    }
    body.export-stacked.appearance-bg-paper {
      background: #f3e7d5;
    }
    body.export-stacked.appearance-bg-linen {
      background: #efe0ce;
    }
    body.export-stacked.appearance-bg-ivory {
      background: #e7e9d1;
    }
    body.export-stacked.appearance-bg-cloud {
      background: #e1e7ef;
    }
    body.export-stacked.appearance-bg-frost {
      background: #d4eaf0;
    }
    body.export-stacked.appearance-bg-sand {
      background: #e6d2aa;
    }
    body.export-stacked.appearance-bg-rose {
      background: #efd2dc;
    }
    body.export-stacked.appearance-bg-lavender {
      background: #ddd4f2;
    }
    body.export-stacked.appearance-bg-sage {
      background: #e1ece2;
    }
    body.export-stacked.appearance-bg-mint {
      background: #d1eadc;
    }
    body.export-stacked.appearance-bg-sky {
      background: #cee3f6;
    }
    body.export-stacked.appearance-bg-ink {
      background: #080c12;
    }
    body.export-stacked.appearance-bg-graphite {
      background: #0f1217;
    }
    body.export-stacked.appearance-bg-navy {
      background: #08121e;
    }
    body.export-stacked.appearance-bg-sepia {
      background: #ddc49e;
    }
    body.export-stacked .studio-document {
      width: calc(100% / var(--stacked-zoom, 1));
      height: auto;
    }
    body.viewer-chrome-hidden.export-stacked .studio-document {
      width: 100%;
      transform: none;
    }
    body.export-stacked .document-shell.is-paginated {
      display: grid;
      max-width: 980px;
      gap: 20px;
      height: auto;
      justify-items: stretch;
    }
    body.export-stacked .doc-page {
      display: grid;
      width: 100%;
      height: auto;
      min-height: 0;
      margin: 0;
      padding: 0;
      border: 0;
      border-radius: 0;
      background: transparent;
      grid-template-rows: auto;
    }
    body.export-stacked .doc-page-inner {
      height: auto;
      min-height: 0;
      overflow: visible;
    }
    body.export-stacked .document-shell.is-paginated .doc-page-inner:has(> .template-cover.section-dark) {
      overflow: visible;
    }
    body.export-stacked .doc-page-footer {
      display: none;
    }
    body.viewer-chrome-minimal .export-outline:not(.is-collapsed) {
      width: auto;
      max-width: 160px;
    }
    body.viewer-chrome-minimal .export-outline .outline-current,
    body.viewer-chrome-minimal .export-outline .outline-links,
    body.viewer-chrome-minimal .export-fallback-nav {
      display: none !important;
    }
    body.viewer-chrome-minimal .export-slide-nav {
      opacity: 0.72;
    }
    body.viewer-chrome-hidden {
      --viewer-bottom-padding: 24px;
    }
    body.viewer-chrome-hidden .export-style-menu,
    body.viewer-chrome-hidden .export-outline,
    body.viewer-chrome-hidden .export-slide-nav,
    body.viewer-chrome-hidden .export-fallback-nav,
    body.viewer-chrome-hidden .export-warning {
      display: none !important;
    }
    .mermaid-block .mermaid-render {
      min-height: 24px;
    }
    .mermaid-block .mermaid-fallback[hidden] {
      display: none !important;
    }
    @media (max-width: 980px) {
      .export-outline {
        width: min(230px, 38vw);
      }
    }
    @media (max-width: 680px) {
      body {
        padding: 12px;
      }
      body.export-slides {
        padding: 8px;
      }
      body.export-stacked {
        padding: 12px;
      }
      .export-outline {
        top: 8px;
        right: 8px;
        width: min(180px, 48vw);
        max-height: calc(100vh - 80px);
        padding: 8px;
        font-size: 12px;
      }
      .export-outline .outline-links a {
        font-size: 12px;
        padding: 4px 6px;
      }
      .export-slide-nav {
        left: 8px;
        right: 8px;
        bottom: 8px;
        width: auto;
        padding: 6px 8px;
        gap: 6px;
        max-width: calc(100vw - 16px);
        overflow-x: auto;
        justify-content: flex-start;
      }
      .export-slide-nav button {
        padding: 5px 8px;
        font-size: 12px;
      }
      .export-fallback-nav {
        left: 8px;
        bottom: 8px;
      }
      .export-style-menu {
        top: 8px;
        left: 8px;
        width: min(224px, calc(100vw - 16px));
      }
    }
    @media (max-width: 480px) {
      body {
        padding: 8px;
      }
      body.export-stacked {
        padding: 8px;
      }
      .export-outline {
        top: 6px;
        right: 6px;
        width: min(148px, 54vw);
      }
      .export-outline.is-collapsed {
        max-width: 80px;
      }
      .export-slide-nav .count {
        min-width: 44px;
        font-size: 12px;
      }
    }
    @media screen and (max-width: 979px) {
      body.export-slides {
        flex-direction: column;
        justify-content: flex-start;
      }
      body.export-stacked:not(.viewer-chrome-hidden) {
        padding-bottom: calc(76px + env(safe-area-inset-bottom, 0px));
      }
      .export-style-menu {
        position: relative;
        top: auto;
        left: auto;
        align-self: flex-start;
        width: min(320px, 100%);
        max-width: 100%;
        margin-bottom: 12px;
        z-index: auto;
      }
    }
  </style>
</head>
<body${bodyClass}${bodyData}>
${styleMenuHtml}
${bodyRenderedHtml}
${fallbackNav}
${outlineHtml}
${warningHtml}
<script>
${buildEnhancementScript({ mermaid: enableMermaid, appearanceOptions: normalizedAppearance })}
</script>
</body>
</html>`;
}
