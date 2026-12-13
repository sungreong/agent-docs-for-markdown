import { parseMarkdownDocument, assignPageHeadingIds, renderDocument, renderToc, normalizeTocStyle, registerBuiltInTemplates, escapeHtml, splitSourceByPageBreak } from '/core/engine.js';
import { TemplateRegistry } from '/core/registry.js';
import { SNIPPETS } from '/core/snippets.js';
import { analyzeMarkdownQuality } from '/core/quality.js';
import { BRAND_DESIGN_LIST, buildBrandDesignStyle, getBrandDesign, normalizeBrandDesignSlug } from '/core/brand-designs.js';
import {
  APPEARANCE_BACKGROUND_OPTIONS,
  APPEARANCE_FONT_OPTIONS,
  APPEARANCE_FRAME_OPTIONS,
  APPEARANCE_PRESET_OPTIONS,
  APPEARANCE_RADIUS_OPTIONS,
  VIEWER_CHROME_OPTIONS,
  buildAppearanceRootAttributes,
  normalizeAppearanceOptions,
} from '/core/appearance.js';
let graph = null;

const STORAGE_KEY_MD = 'markdown-agent-docs:markdown';
const STORAGE_KEY_THEME = 'markdown-agent-docs:theme';
const STORAGE_KEY_DESIGN = 'markdown-agent-docs:design';
const STORAGE_KEY_APPEARANCE = 'markdown-agent-docs:appearance';
const STORAGE_KEY_APPEARANCE_BACKGROUND = 'markdown-agent-docs:appearance-background';
const STORAGE_KEY_APPEARANCE_FONT = 'markdown-agent-docs:appearance-font';
const STORAGE_KEY_APPEARANCE_RADIUS = 'markdown-agent-docs:appearance-radius';
const STORAGE_KEY_APPEARANCE_FRAME = 'markdown-agent-docs:appearance-frame';
const STORAGE_KEY_VIEWER_CHROME = 'markdown-agent-docs:viewer-chrome';
const STORAGE_KEY_SOURCE_BASE = 'markdown-agent-docs:source-base';

const registry = new TemplateRegistry();
registerBuiltInTemplates(registry);

const dom = {
  storageWarning: document.getElementById('storageWarning'),
  statusText: document.getElementById('statusText'),
  editorModePill: document.getElementById('editorModePill'),
  themeSelect: document.getElementById('themeSelect'),
  designSelect: document.getElementById('designSelect'),
  appearanceSelect: document.getElementById('appearanceSelect'),
  appearanceBackgroundSelect: document.getElementById('appearanceBackgroundSelect'),
  appearanceFontSelect: document.getElementById('appearanceFontSelect'),
  appearanceRadiusSelect: document.getElementById('appearanceRadiusSelect'),
  appearanceFrameSelect: document.getElementById('appearanceFrameSelect'),
  viewerChromeSelect: document.getElementById('viewerChromeSelect'),
  loadSampleBtn: document.getElementById('loadSampleBtn'),
  openMdBtn: document.getElementById('openMdBtn'),
  openMdInput: document.getElementById('openMdInput'),
  saveMdBtn: document.getElementById('saveMdBtn'),
  saveHtmlBtn: document.getElementById('saveHtmlBtn'),
  exportTargetSelect: document.getElementById('exportTargetSelect'),
  sourceGraphBtn: document.getElementById('sourceGraphBtn'),
  sourceGraphOverlay: document.getElementById('sourceGraphOverlay'),
  snippetGrid: document.getElementById('snippetGrid'),
  patternGuide: document.getElementById('patternGuide'),
  outlineList: document.getElementById('outlineList'),
  refreshOutlineBtn: document.getElementById('refreshOutlineBtn'),
  editorRoot: document.getElementById('editorRoot'),
  editorFallback: document.getElementById('editorFallback'),
  editorMeta: document.getElementById('editorMeta'),
  cursorMeta: document.getElementById('cursorMeta'),
  documentMeta: document.getElementById('documentMeta'),
  qualityPanel: document.getElementById('qualityPanel'),
  currentSectionBadge: document.getElementById('currentSectionBadge'),
  previewRoot: document.getElementById('previewRoot'),
  previewSource: document.getElementById('previewSource'),
  previewModeButtons: document.getElementById('previewModeButtons'),
  slideControls: document.getElementById('slideControls'),
  prevSlideBtn: document.getElementById('prevSlideBtn'),
  nextSlideBtn: document.getElementById('nextSlideBtn'),
  slideMeta: document.getElementById('slideMeta'),
};

const state = {
  source: '',
  model: null,
  view: null,
  previewMode: 'rendered',
  slideIndex: 0,
  renderedHtml: '',
  selectedSectionId: '',
  themeOverride: readStored(STORAGE_KEY_THEME) || 'auto',
  designOverride: readStored(STORAGE_KEY_DESIGN) ?? 'auto',
  appearanceOverride: readStored(STORAGE_KEY_APPEARANCE) || 'auto',
  appearanceBackgroundOverride: readStored(STORAGE_KEY_APPEARANCE_BACKGROUND) || 'default',
  appearanceFontOverride: readStored(STORAGE_KEY_APPEARANCE_FONT) || 'default',
  appearanceRadiusOverride: readStored(STORAGE_KEY_APPEARANCE_RADIUS) || 'default',
  appearanceFrameOverride: readStored(STORAGE_KEY_APPEARANCE_FRAME) || 'default',
  viewerChromeOverride: readStored(STORAGE_KEY_VIEWER_CHROME) || 'full',
  sourceBaseDir: readStored(STORAGE_KEY_SOURCE_BASE) || '',
  pages: [],
  activePage: null,
  renderTimer: null,
  dirty: false,
  statusTimer: null,
};

const DEFAULT_PAGE_WIDTH = '1120px';
const DEFAULT_PAGE_HEIGHT = '720px';

const THEMES = [
  { value: 'auto', label: 'front matter 따르기' },
  { value: 'report', label: 'report' },
  { value: 'default', label: 'default' },
  { value: 'slate', label: 'slate' },
  { value: 'paper', label: 'paper' },
  { value: 'forest', label: 'forest' },
  { value: 'sunset', label: 'sunset' },
  { value: 'ocean', label: 'ocean' },
  { value: 'mono', label: 'mono' },
  { value: 'midnight', label: 'midnight' },
  { value: 'coral', label: 'coral' },
  { value: 'terracotta', label: 'terracotta' },
  { value: 'charcoal', label: 'charcoal' },
  { value: 'teal-trust', label: 'teal-trust' },
  { value: 'berry', label: 'berry' },
  { value: 'cherry', label: 'cherry' },
  { value: 'sage', label: 'sage' },
  { value: 'alpine', label: 'alpine' },
  { value: 'executive', label: 'executive' },
  { value: 'editorial', label: 'editorial' },
  { value: 'classroom', label: 'classroom' },
  { value: 'conference', label: 'conference' },
  { value: 'workshop', label: 'workshop' },
];

const PATTERN_GUIDE = [
  {
    title: '커버 섹션',
    note: 'heading 뒤에 .cover 와 eyebrow 속성을 넣으면 표지처럼 렌더됩니다.',
    snippet: '# 2026년 3월 운영 보고서 {#cover .cover eyebrow="Monthly Report"}',
  },
  {
    title: '2단 레이아웃',
    note: '부모 섹션에 .two-column 을 주고 하위 섹션 2개를 작성하면 좌우 배치됩니다.',
    snippet: '## 핵심 요약 {#summary .two-column}\n\n### 핵심 KPI\n...\n\n### 분석 요약\n...',
  },
  {
    title: 'KPI 카드',
    note: '리스트 항목을 label | value | delta 형식으로 쓰고 .stats 를 주면 카드로 변환됩니다.',
    snippet: '### 핵심 KPI {#kpi .stats}\n- 전환율 | 4.1% | +0.8%p\n- 매출 | 1.24억 | +18%',
  },
  {
    title: '표 옵션',
    note: '표 바로 아래 {: ... } 한 줄로 줄무늬, 캡션, 강조 컬럼을 지정합니다.',
    snippet: '{: .zebra .bordered .compact caption="월별 성과 비교" emphasis="last-col"}',
  },
  {
    title: '이미지 옵션',
    note: '이미지 아래 {: width="88%" align="center" caption="..." } 식으로 씁니다.',
    snippet: '{: width="88%" align="center" caption="차트 캡션"}',
  },
  {
    title: 'Callout',
    note: '옵시디안과 비슷하게 > [!INFO] 형식으로 씁니다.',
    snippet: '> [!INFO] 메모\n> 강조할 메시지',
  },
  {
    title: '페이지 분리',
    note: '--- 아래에 {: .page-break} 를 두면 HTML이 다음 페이지로 나뉩니다.',
    snippet: '---\n{: .page-break}',
  },
  {
    title: 'Agenda Slide',
    note: '의제를 3~5개 범주로 정리할 때 사용합니다.',
    snippet: '## Agenda {#agenda .agenda}\n- 1. 배경\n- 2. 지표\n- 3. 실행',
  },
  {
    title: 'Key Message',
    note: '첫 문장 하나로 핵심을 전달하고 {: .lead}로 강조합니다.',
    snippet: '## 핵심 메시지 {#message .message}\n핵심 문장\n{: .lead}',
  },
  {
    title: 'Data Slide',
    note: '큰 표는 .table-fit으로 축소 우선 + 스크롤 fallback을 적용합니다.',
    snippet: '{: .zebra .bordered .compact .table-fit caption="성과 표"}',
  },
];

boot();

async function boot() {
  populateThemeSelect();
  populateDesignSelect();
  populateAppearanceControls();
  renderSnippetGrid();
  renderPatternGuide();
  await restoreOrLoadSample();
  initTextareaFallback();
  bindEvents();
  render();
  initEditor();
}

function populateOptionSelect(select, options, value, leadingOptions = []) {
  if (!select) return;
  const allOptions = [...leadingOptions, ...options];
  select.innerHTML = allOptions
    .map((item) => `<option value="${escapeHtml(item.value)}">${escapeHtml(item.label)}</option>`)
    .join('');
  select.value = allOptions.some((item) => item.value === value) ? value : allOptions[0]?.value || '';
}

function populateAppearanceControls() {
  populateOptionSelect(dom.appearanceSelect, APPEARANCE_PRESET_OPTIONS, state.appearanceOverride, [
    { value: 'auto', label: 'front matter 따르기' },
  ]);
  populateOptionSelect(dom.appearanceBackgroundSelect, APPEARANCE_BACKGROUND_OPTIONS, state.appearanceBackgroundOverride);
  populateOptionSelect(dom.appearanceFontSelect, APPEARANCE_FONT_OPTIONS, state.appearanceFontOverride);
  populateOptionSelect(dom.appearanceRadiusSelect, APPEARANCE_RADIUS_OPTIONS, state.appearanceRadiusOverride);
  populateOptionSelect(dom.appearanceFrameSelect, APPEARANCE_FRAME_OPTIONS, state.appearanceFrameOverride);
  populateOptionSelect(dom.viewerChromeSelect, VIEWER_CHROME_OPTIONS, state.viewerChromeOverride);
}

function populateThemeSelect() {
  dom.themeSelect.innerHTML = THEMES.map((theme) => `<option value="${theme.value}">${theme.label}</option>`).join('');
  dom.themeSelect.value = THEMES.some((theme) => theme.value === state.themeOverride) ? state.themeOverride : 'auto';
}

function populateDesignSelect() {
  if (!dom.designSelect) return;
  const grouped = BRAND_DESIGN_LIST.reduce((acc, item) => {
    const key = item.category || 'Other';
    (acc[key] = acc[key] || []).push(item);
    return acc;
  }, {});
  const groups = Object.keys(grouped)
    .sort()
    .map((category) => `
      <optgroup label="${escapeHtml(category)}">
        ${grouped[category]
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((item) => `<option value="${escapeHtml(item.slug)}">${escapeHtml(item.name)}</option>`)
          .join('')}
      </optgroup>
    `)
    .join('');
  dom.designSelect.innerHTML = `<option value="auto">front matter 따르기</option><option value="">브랜드 없음</option>${groups}`;
  const saved = normalizeBrandDesignSlug(state.designOverride);
  dom.designSelect.value = state.designOverride === '' || saved ? state.designOverride : 'auto';
}

function renderSnippetGrid() {
  dom.snippetGrid.innerHTML = SNIPPETS.map((snippet) => `<button type="button" data-snippet="${snippet.name}" title="${escapeHtml(snippet.description)}">${escapeHtml(snippet.label)}</button>`).join('');
}

function renderPatternGuide() {
  dom.patternGuide.innerHTML = PATTERN_GUIDE.map((item, index) => `
    <details class="pattern-card" ${index === 0 ? 'open' : ''}>
      <summary>
        <strong>${escapeHtml(item.title)}</strong>
      </summary>
      <p>${escapeHtml(item.note)}</p>
      <pre>${escapeHtml(item.snippet)}</pre>
      <button type="button" class="pattern-insert-button" data-pattern-index="${index}">삽입</button>
    </details>
  `).join('');
}

function showPane(name) {
  document.querySelector('.workspace').dataset.pane = name;
  document.querySelectorAll('.pane-switcher button').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.pane === name));
  });
  if (name === 'preview') applySlideContainScale();
  if (name === 'editor') state.view?.requestMeasure();
}

function bindEvents() {
  const appearance = document.querySelector('.appearance-controls');
  document.addEventListener('click', (event) => {
    if (!appearance.contains(event.target)) appearance.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && appearance.open) {
      appearance.open = false;
      appearance.querySelector('summary').focus();
    }
  });
  document.querySelector('.pane-switcher').addEventListener('click', (event) => {
    const button = event.target.closest('[data-pane]');
    if (button) showPane(button.dataset.pane);
  });
  new ResizeObserver(() => applySlideContainScale()).observe(dom.previewRoot);

  const preferences = [
    [dom.themeSelect, STORAGE_KEY_THEME],
    [dom.designSelect, STORAGE_KEY_DESIGN],
    [dom.appearanceSelect, STORAGE_KEY_APPEARANCE],
    [dom.appearanceBackgroundSelect, STORAGE_KEY_APPEARANCE_BACKGROUND],
    [dom.appearanceFontSelect, STORAGE_KEY_APPEARANCE_FONT],
    [dom.appearanceRadiusSelect, STORAGE_KEY_APPEARANCE_RADIUS],
    [dom.appearanceFrameSelect, STORAGE_KEY_APPEARANCE_FRAME],
    [dom.viewerChromeSelect, STORAGE_KEY_VIEWER_CHROME],
  ];
  for (const [select, key] of preferences) {
    select.addEventListener('change', () => {
      writeStored(key, select.value);
      render();
    });
  }
  window.addEventListener('pagehide', flushDraft);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushDraft();
  });

  dom.loadSampleBtn.addEventListener('click', async () => {
    try {
      const sample = await fetchSample();
      if (getSource() && getSource() !== sample && !confirm('현재 문서와 자동 저장본을 샘플로 바꿀까요?')) return;
      replaceDocument(sample, '');
    } catch {
      flashStatus('샘플을 불러올 수 없습니다.', 3000);
    }
  });

  dom.openMdBtn.addEventListener('click', () => dom.openMdInput.click());
  dom.openMdInput.addEventListener('change', async () => {
    const file = dom.openMdInput.files?.[0];
    if (!file) return;
    try {
      replaceDocument(await file.text(), deriveSourceBaseFromFile(file) || '');
    } catch {
      flashStatus('파일을 열 수 없습니다.', 3000);
    } finally {
      dom.openMdInput.value = '';
    }
  });

  dom.saveMdBtn.addEventListener('click', () => {
    downloadFile('document.md', getSource(), 'text/markdown;charset=utf-8');
    flashStatus('Markdown 파일 저장됨');
    pulseButtonLabel(dom.saveMdBtn, '저장됨');
  });

  dom.saveHtmlBtn.addEventListener('click', async () => {
    const originalLabel = setButtonPending(dom.saveHtmlBtn, 'HTML 생성 중');
    try {
      const exportTarget = resolveExportTarget(dom.exportTargetSelect?.value);
      const { html, warnings } = await buildStandaloneHtml(exportTarget);
      downloadFile(EXPORT_TARGET_FILENAMES[exportTarget], html, 'text/html;charset=utf-8');
      flashStatus(warnings ? 'HTML 저장됨 · 이미지 ' + warnings + '개 경로 확인 필요' : 'HTML 파일 저장됨', warnings ? 4000 : 1400);
      pulseButtonLabel(dom.saveHtmlBtn, '저장됨', 1200, originalLabel);
    } catch (error) {
      console.error('[html-export-failed]', error);
      flashStatus('HTML 저장 실패: 미리보기 오류를 확인하세요', 2400);
      restoreButtonLabel(dom.saveHtmlBtn, originalLabel);
    }
  });

  dom.sourceGraphBtn.addEventListener('click', async () => {
    try {
      if (!graph) {
        const { initSourceGraph } = await import('/studio-graph.js');
        graph ??= initSourceGraph({
          getDocument: () => ({ model: state.model, source: getSource() }),
          moveEditorToLine,
        });
      }
      if (state.dirty) render();
      graph.open();
    } catch (error) {
      console.error(error);
      flashStatus('출처 그래프를 열 수 없습니다.');
    }
  });

  dom.snippetGrid.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-snippet]');
    if (!button) return;
    const snippet = SNIPPETS.find((item) => item.name === button.dataset.snippet);
    if (!snippet) return;
    insertText(snippet.text);
  });

  dom.patternGuide.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-pattern-index]');
    if (!button) return;
    const index = Number(button.dataset.patternIndex);
    const pattern = PATTERN_GUIDE[index];
    if (!pattern) return;
    insertText(withInsertionSpacing(pattern.snippet));
    flashStatus(`${pattern.title} 패턴 삽입됨`);
  });

  dom.refreshOutlineBtn.addEventListener('click', () => renderOutline());

  dom.qualityPanel?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-quality-line]');
    if (!button) return;
    const line = Number(button.dataset.qualityLine || 0);
    if (line > 0) moveEditorToLine(line);
  });

  dom.outlineList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-section-id]');
    if (!button) return;
    revealSection(button.dataset.sectionId);
  });

  dom.previewModeButtons.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-preview-mode]');
    if (!button) return;
    state.previewMode = button.dataset.previewMode;
    if (state.previewMode === 'slides') {
      state.slideIndex = 0;
    }
    updatePreviewMode();
  });

  dom.previewRoot.addEventListener('click', (event) => {
    const copyButton = event.target.closest('[data-copy-code]');
    if (copyButton) {
      event.preventDefault();
      handleCodeCopyClick(copyButton);
      return;
    }
    if (event.target.closest('a, button, summary, input, select, textarea') || !window.getSelection()?.isCollapsed) return;
    const section = event.target.closest('[data-section-id]');
    if (!section) return;
    revealSection(section.dataset.sectionId, { scrollPreview: false });
  });

  dom.prevSlideBtn?.addEventListener('click', () => {
    moveSlide(-1);
  });

  dom.nextSlideBtn?.addEventListener('click', () => {
    moveSlide(1);
  });

  window.addEventListener('keydown', (event) => {
    const key = String(event.key || '').toLowerCase();
    if ((event.ctrlKey || event.metaKey) && key === 's') {
      event.preventDefault();
      if (persist()) flashStatus('이 브라우저에 저장했습니다.');
      return;
    }

    if (state.previewMode !== 'slides' || dom.previewRoot.clientWidth === 0) return;
    if (!state.pages.length || dom.sourceGraphOverlay.open) return;
    const tag = document.activeElement?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;
    if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      event.preventDefault();
      moveSlide(1);
    } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault();
      moveSlide(-1);
    }
  });
}

async function restoreOrLoadSample() {
  const stored = readStored(STORAGE_KEY_MD);
  if (stored !== null) {
    state.source = stored;
    return;
  }
  state.sourceBaseDir = '';
  try {
    state.source = await fetchSample();
  } catch (error) {
    console.warn('Sample load failed, using empty document', error);
  }
}

async function fetchSample() {
  const response = await fetch('/examples/sample.md');
  if (!response.ok) throw new Error('Sample unavailable');
  return response.text();
}

function replaceDocument(text, baseDir) {
  showPane('editor');
  state.sourceBaseDir = baseDir;
  state.slideIndex = 0;
  setSource(text);
  state.dirty = true;
  render();
}

async function initEditor() {
  const cm = await loadCodeMirror();
  // Never swap editors under an active cursor or interrupt IME composition.
  if (!cm || document.activeElement === dom.editorFallback) return;
  try {
    initCodeMirror(cm);
  } catch (error) {
    console.warn('Using the basic editor', error);
  }
}

async function loadCodeMirror() {
  try {
    // Load all CM modules with a single @codemirror/state lineage.
    const loader = Promise.all([
      import('https://esm.sh/@codemirror/state@6.4.1'),
      import('https://esm.sh/@codemirror/view@6.28.6?deps=@codemirror/state@6.4.1'),
      import('https://esm.sh/@codemirror/commands@6.6.0?deps=@codemirror/state@6.4.1,@codemirror/view@6.28.6'),
      import('https://esm.sh/@codemirror/lang-markdown@6.2.5?deps=@codemirror/state@6.4.1,@codemirror/view@6.28.6'),
    ]);
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('CodeMirror load timeout')), 3000);
    });
    const [stateModule, viewModule, commandsModule, markdownModule] = await Promise.race([loader, timeout]);
    return { ...stateModule, ...viewModule, ...commandsModule, ...markdownModule };
  } catch (error) {
    console.error('CodeMirror load failed', error);
    return null;
  }
}

function initCodeMirror(cm) {
  const { EditorState, EditorView, keymap, markdown, defaultKeymap, historyKeymap, indentWithTab, insertNewlineAndIndent, insertNewlineContinueMarkup } = cm;
  const editorTheme = EditorView.theme(
    {
      '&': {
        height: '100%',
        color: '#edf3ff',
        backgroundColor: 'transparent',
        fontSize: '14px',
      },
      '.cm-scroller': {
        fontFamily: 'var(--editor-font)',
        lineHeight: '1.75',
      },
      '.cm-content': {
        padding: '18px 0 28px',
        caretColor: '#9fb9ff',
      },
      '.cm-line': {
        padding: '0 16px',
      },
      '.cm-gutters': {
        backgroundColor: 'transparent',
        color: '#52637f',
        border: 'none',
      },
      '.cm-activeLine': {
        backgroundColor: 'rgba(111, 149, 255, 0.08)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: 'rgba(111, 149, 255, 0.08)',
      },
      '.cm-selectionBackground, ::selection': {
        backgroundColor: 'rgba(111, 149, 255, 0.24)',
      },
      '.cm-focused': {
        outline: 'none',
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: '#9fb9ff',
      },
      '.cm-panels, .cm-tooltip': {
        backgroundColor: '#172134',
        color: '#e8eef9',
        border: '1px solid rgba(111, 149, 255, 0.18)',
      },
    },
    { dark: true },
  );

  state.view = new EditorView({
    state: EditorState.create({
      doc: state.source,
      extensions: [
        markdown(),
        cm.history(),
        EditorView.contentAttributes.of({ 'aria-label': 'Markdown 편집기' }),
        editorTheme,
        keymap.of([
          {
            key: 'Enter',
            run: (view) => {
              if (typeof insertNewlineContinueMarkup === 'function' && insertNewlineContinueMarkup(view)) return true;
              if (typeof insertNewlineAndIndent === 'function') return insertNewlineAndIndent(view);
              return false;
            },
          },
          ...(indentWithTab ? [indentWithTab] : []),
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            state.source = update.state.doc.toString();
            scheduleRender();
          }
          if (update.docChanged || update.selectionSet) {
            updateCursorMeta();
          }
        }),
      ],
    }),
    parent: dom.editorRoot,
  });

  dom.editorRoot.hidden = false;
  dom.editorFallback.hidden = true;
  dom.statusText.textContent = '실시간 렌더 준비 완료';
  dom.editorModePill.textContent = 'CodeMirror 6';
  updateCursorMeta();
}

function initTextareaFallback() {
  dom.editorFallback.hidden = false;
  dom.editorRoot.hidden = true;
  dom.editorFallback.value = state.source;
  dom.editorFallback.setSelectionRange(0, 0);
  dom.editorFallback.addEventListener('input', () => {
    state.source = dom.editorFallback.value;
    scheduleRender();
  });
  let allowTabExit = false;
  dom.editorFallback.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      allowTabExit = true;
      return;
    }
    if (allowTabExit) {
      allowTabExit = false;
      return;
    }
    if (event.key !== 'Tab') return;
    event.preventDefault();
    const input = dom.editorFallback;
    const start = input.selectionStart || 0;
    const end = input.selectionEnd || 0;
    const value = input.value || '';
    const tabText = '  ';
    if (!event.shiftKey) {
      input.value = `${value.slice(0, start)}${tabText}${value.slice(end)}`;
      const next = start + tabText.length;
      input.selectionStart = next;
      input.selectionEnd = next;
      state.source = input.value;
      scheduleRender();
      return;
    }

    const selected = value.slice(start, end);
    const hasSelection = end > start;
    if (!hasSelection) {
      if (value.slice(Math.max(0, start - tabText.length), start) === tabText) {
        input.value = `${value.slice(0, start - tabText.length)}${value.slice(start)}`;
        const next = Math.max(0, start - tabText.length);
        input.selectionStart = next;
        input.selectionEnd = next;
      }
      state.source = input.value;
      scheduleRender();
      return;
    }

    const lines = selected.split('\n');
    const outdented = lines
      .map((line) => {
        if (line.startsWith(tabText)) return line.slice(tabText.length);
        if (line.startsWith('\t')) return line.slice(1);
        return line;
      })
      .join('\n');
    input.value = `${value.slice(0, start)}${outdented}${value.slice(end)}`;
    input.selectionStart = start;
    input.selectionEnd = start + outdented.length;
    state.source = input.value;
    scheduleRender();
  });
  dom.editorFallback.addEventListener('keyup', updateCursorMeta);
  dom.editorFallback.addEventListener('click', updateCursorMeta);
  dom.editorFallback.addEventListener('select', updateCursorMeta);
  dom.statusText.textContent = '편집 준비 완료';
  dom.editorModePill.textContent = '기본 편집기';
  updateCursorMeta();
}

function getSource() {
  return state.view ? state.source : dom.editorFallback.value;
}

function setSource(value) {
  const text = String(value || '');
  state.source = text;
  if (state.view) {
    const current = state.view.state.doc.toString();
    if (current !== text) {
      state.view.dispatch({
        changes: { from: 0, to: state.view.state.doc.length, insert: text },
        selection: { anchor: 0 },
        scrollIntoView: true,
      });
    }
  } else {
    dom.editorFallback.value = text;
    dom.editorFallback.setSelectionRange(0, 0);
  }
  updateCursorMeta();
}

function insertText(text) {
  showPane('editor');
  if (state.view) {
    const selection = state.view.state.selection.main;
    state.view.dispatch({
      changes: { from: selection.from, to: selection.to, insert: text },
      selection: { anchor: selection.from + text.length },
      scrollIntoView: true,
    });
    state.view.focus();
    return;
  }

  const input = dom.editorFallback;
  const start = input.selectionStart || 0;
  const end = input.selectionEnd || 0;
  const next = input.value.slice(0, start) + text + input.value.slice(end);
  input.value = next;
  input.selectionStart = input.selectionEnd = start + text.length;
  state.source = next;
  state.dirty = true;
  render();
  input.focus();
}

function withInsertionSpacing(text) {
  const source = getSource();
  const needsPrefix = source.trim() ? '\n\n' : '';
  return `${needsPrefix}${String(text || '')}\n`;
}

function scheduleRender() {
  state.dirty = true;
  clearTimeout(state.renderTimer);
  state.renderTimer = setTimeout(render, 110);
}

function flashStatus(message, duration = 1400) {
  clearTimeout(state.statusTimer);
  dom.statusText.textContent = message;
  state.statusTimer = setTimeout(() => {
    if (dom.statusText.textContent === message) {
      dom.statusText.textContent = '\uC2E4\uC2DC\uAC04 \uB80C\uB354 \uC644\uB8CC';
    }
  }, duration);
}

const buttonTimers = new WeakMap();

function setButtonPending(button, label) {
  if (!button) return '';
  clearTimeout(buttonTimers.get(button));
  button.dataset.defaultLabel ??= button.textContent;
  const original = button.dataset.defaultLabel;
  button.textContent = label;
  button.disabled = true;
  return original;
}

function restoreButtonLabel(button, label) {
  if (!button) return;
  button.textContent = label || button.textContent || '';
  button.disabled = false;
}

function pulseButtonLabel(button, label, duration = 1200, originalLabel = '') {
  if (!button) return;
  clearTimeout(buttonTimers.get(button));
  button.dataset.defaultLabel ??= originalLabel || button.textContent;
  const original = button.dataset.defaultLabel;
  button.textContent = label;
  button.disabled = false;
  buttonTimers.set(button, window.setTimeout(() => restoreButtonLabel(button, original), duration));
}

function isAbsoluteAssetPath(value = '') {
  const text = String(value || '').trim();
  return /^(https?:|data:|blob:|file:)/i.test(text) || text.startsWith('/');
}

function deriveSourceBaseFromFile(file) {
  const directPath = String(file?.path || '').trim();
  if (directPath) {
    return directPath.replace(/\\/g, '/').replace(/\/[^/]+$/, '');
  }
  const relativePath = String(file?.webkitRelativePath || '').trim();
  if (relativePath.includes('/')) {
    return relativePath.replace(/\/[^/]+$/, '');
  }
  return '';
}

function createBrowserAssetResolver(sourceBaseDir) {
  const base = String(sourceBaseDir || '').trim();
  return (rawSrc) => {
    const src = String(rawSrc || '').trim();
    if (!src) return { src, error: true };
    if (isAbsoluteAssetPath(src)) return { src, error: false };
    if (!base) return { src, error: false };
    try {
      const normalizedBaseRaw = base.replace(/\\/g, '/');
      const normalizedBase = /^(file:|https?:)/i.test(normalizedBaseRaw)
        ? normalizedBaseRaw
        : /^[A-Za-z]:\//.test(normalizedBaseRaw)
          ? `file:///${normalizedBaseRaw}`
          : normalizedBaseRaw;
      if (!/^(file:|https?:)/i.test(normalizedBase) && !normalizedBase.startsWith('/')) {
        return { src: `${normalizedBase.replace(/\/+$/, '')}/${src.replace(/^\/+/, '')}`, error: false };
      }
      const withSlash = normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`;
      return { src: new URL(src, withSlash).href, error: false };
    } catch (error) {
      try {
        return { src: `${base.replace(/\/+$/, '')}/${src.replace(/^\/+/, '')}`, error: false };
      } catch (nestedError) {
        console.warn('[asset-resolve-failed]', nestedError);
        return { src, error: true };
      }
    }
  };
}

function sanitizeCssSize(value, fallback) {
  const text = String(value || '').trim();
  if (!text) return fallback;
  if (/^\d+(\.\d+)?$/.test(text)) return `${text}px`;
  if (/^\d+(\.\d+)?(px|%|vw|vh|rem|em)$/.test(text)) return text;
  return fallback;
}

function resolvePageSizing(meta = {}) {
  return {
    width: sanitizeCssSize(meta.pageWidth || meta.slideWidth, DEFAULT_PAGE_WIDTH),
    height: sanitizeCssSize(meta.pageHeight || meta.slideHeight, DEFAULT_PAGE_HEIGHT),
  };
}

function extractPageContent(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const shell = template.content.querySelector('.studio-document > .document-shell');
  if (!shell) return html.trim();
  if (!shell.textContent.trim() && !shell.querySelector('img,table,pre,code,blockquote,ul,ol,section,article,figure')) return '';
  return shell.innerHTML.trim();
}

const EXPORT_TARGET_FILENAMES = {
  standalone: 'document.html',
  'blog-embed': 'document.blog-embed.html',
  fragment: 'document.fragment.html',
};

function resolveExportTarget(value) {
  return Object.prototype.hasOwnProperty.call(EXPORT_TARGET_FILENAMES, value) ? value : 'standalone';
}

function buildRenderBundle(source) {
  const model = parseMarkdownDocument(source);
  const sourceBaseDir = String(state.sourceBaseDir || model.meta.sourceBaseDir || '').trim();
  const resolveAssetUrl = createBrowserAssetResolver(sourceBaseDir);
  const hasRelativeImage = (model.blocks || []).some((block) => block.type === 'image' && !isAbsoluteAssetPath(block.src || ''));
  if (hasRelativeImage && !sourceBaseDir) {
    console.warn('[relative-image-without-base] source base directory unavailable; keeping original relative src');
  }
  const design =
    dom.designSelect?.value === 'auto'
      ? model.meta.design || model.meta.designMd || ''
      : dom.designSelect?.value || '';
  const brandDesignForDefaults = getBrandDesign(design);
  const theme = dom.themeSelect.value === 'auto' ? model.meta.theme || brandDesignForDefaults?.theme || 'report' : dom.themeSelect.value;
  const intent = model.meta.intent || brandDesignForDefaults?.intent || '';
  const appearance = normalizeAppearanceOptions(
    {
      appearance: dom.appearanceSelect?.value === 'auto' ? undefined : dom.appearanceSelect?.value,
      appearanceBackground: dom.appearanceBackgroundSelect?.value,
      appearanceFont: dom.appearanceFontSelect?.value,
      appearanceRadius: dom.appearanceRadiusSelect?.value,
      appearanceFrame: dom.appearanceFrameSelect?.value,
      viewerChrome: dom.viewerChromeSelect?.value,
    },
    model.meta,
  );
  const options = {
    theme,
    design,
    intent,
    ...appearance,
    toc: Boolean(model.meta.toc),
    tocDepth: Number(model.meta.tocDepth || 3),
    mode: model.meta.mode || 'web',
    sourceBaseDir,
    resolveAssetUrl,
    enableMermaid: true,
    enableCodeCopy: true,
  };

  const tocStyle = normalizeTocStyle(options.tocStyle ?? model.meta.tocStyle);
  const buildTocHtml = (sections) => (options.toc ? renderToc(sections, options.tocDepth, tocStyle).trim() : '');

  const segments = splitSourceByPageBreak(source);
  if (segments.length <= 1) {
    return {
      model,
      options,
      sections: model.sections,
      tocHtml: buildTocHtml(model.sections),
      html: renderDocument(model, options, registry),
    };
  }

  const pages = [];
  const pageSections = [];
  const pageModels = assignPageHeadingIds(segments.map((segment) => parseMarkdownDocument(segment)));
  for (const segmentModel of pageModels) {
    const segmentHtml = renderDocument(
      segmentModel,
      {
        ...options,
        toc: false,
      },
      registry,
    );
    const inner = extractPageContent(segmentHtml);
    if (!inner) continue;
    pageSections.push(...segmentModel.sections);
    pages.push(inner);
  }

  if (!pages.length) {
    return {
      model,
      options,
      sections: model.sections,
      tocHtml: buildTocHtml(model.sections),
      html: renderDocument(model, options, registry),
    };
  }

  const { width, height } = resolvePageSizing(model.meta);
  const totalPages = pages.length;
  const pageHtml = pages
    .map(
      (page, index) => `
        <section class="doc-page" id="page-${index + 1}" data-page-number="${index + 1}">
          <div class="doc-page-inner">${page}</div>
          <footer class="doc-page-footer">
            <span>Page ${index + 1}</span>
            <span class="doc-page-links">
              ${index > 0 ? `<a href="#page-${index}">Prev</a>` : ''}
              ${index < totalPages - 1 ? `<a href="#page-${index + 2}">Next</a>` : ''}
            </span>
          </footer>
        </section>
      `,
    )
    .join('');
  const brandDesign = getBrandDesign(options.design);
  const designClass = brandDesign?.className ? ` design-${escapeHtml(brandDesign.className)}` : '';
  const intentClass = options.intent ? ` intent-${escapeHtml(options.intent)}` : '';
  const appearanceAttrs = buildAppearanceRootAttributes(appearance);
  const appearanceClass = appearanceAttrs.className ? ` ${escapeHtml(appearanceAttrs.className)}` : '';
  const appearanceData = appearanceAttrs.attrs ? ` ${appearanceAttrs.attrs}` : '';
  const designStyle = brandDesign ? buildBrandDesignStyle(brandDesign) : '';
  const styleAttr = `${designStyle}--page-width:${escapeHtml(width)};--page-height:${escapeHtml(height)};`;

  return {
    model,
    options,
    sections: pageSections,
    tocHtml: buildTocHtml(pageSections),
    html: `
      <div class="studio-document theme-${escapeHtml(options.theme)} mode-${escapeHtml(options.mode)}${intentClass}${designClass}${appearanceClass}"${appearanceData} style="${escapeHtml(styleAttr)}">
        <div class="document-shell is-paginated">
          ${pageHtml}
        </div>
      </div>
    `,
  };
}

function render() {
  clearTimeout(state.renderTimer);
  state.source = getSource();
  flushDraft();
  try {
    const bundle = buildRenderBundle(state.source);
    state.model = bundle.model;
    // Page-local parsing allocates different IDs. Keep the original editor line numbers.
    if (bundle.sections !== state.model.sections && bundle.sections.length === state.model.sections.length) {
      state.model.sections.forEach((section, index) => { section.id = bundle.sections[index].id; });
    }
    state.renderedHtml = bundle.html;
    dom.previewRoot.innerHTML = state.renderedHtml;
    renderMermaidInContainer(dom.previewRoot);
    state.pages = Array.from(dom.previewRoot.querySelectorAll('.document-shell.is-paginated > .doc-page'));
    state.activePage = null;
    dom.statusText.textContent = '실시간 렌더 완료';
    updatePreviewMode();
    updateDocumentMeta();
    renderQualityPanel();
    updateOutlineAndSelection();
    graph?.refreshIfOpen();
  } catch (error) {
    console.error(error);
    dom.statusText.textContent = '렌더 실패';
    dom.previewRoot.innerHTML = `<div class="render-error"><pre>${escapeHtml(error.stack || error.message)}</pre></div>`;
    state.pages = [];
    state.activePage = null;
    state.renderedHtml = error.stack || error.message;
    updatePreviewMode();
    renderQualityPanel(error);
  }
}

let mermaidLoaderPromise = null;
function loadMermaidRuntime() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (mermaidLoaderPromise) return mermaidLoaderPromise;
  mermaidLoaderPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
    script.async = true;
    script.onload = () => resolve(window.mermaid || null);
    script.onerror = () => reject(new Error('mermaid-load-failed'));
    document.head.appendChild(script);
  }).catch((error) => {
    mermaidLoaderPromise = null;
    throw error;
  });
  return mermaidLoaderPromise;
}

function renderMermaidInContainer(container) {
  const blocks = Array.from(container.querySelectorAll('.mermaid-block'));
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

  loadMermaidRuntime()
    .then((mermaid) => {
      if (!mermaid || typeof mermaid.initialize !== 'function' || typeof mermaid.render !== 'function') {
        blocks.forEach(showFallback);
        return;
      }
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
      return Promise.all(
        blocks.map(async (block, index) => {
          if (!block.isConnected) return;
          const source = block.querySelector('.mermaid-source');
          const renderTarget = block.querySelector('.mermaid-render');
          if (!source || !renderTarget) {
            showFallback(block);
            return;
          }
          try {
            const renderId = `preview-mermaid-${Date.now()}-${index}`;
            const result = await mermaid.render(renderId, source.textContent || '');
            renderTarget.innerHTML = result.svg || '';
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
}

function updatePreviewMode() {
  dom.previewRoot.hidden = state.previewMode === 'html';
  dom.previewSource.hidden = state.previewMode !== 'html';
  if (state.previewMode === 'html') dom.previewSource.textContent = state.renderedHtml.trim();
  else dom.previewSource.textContent = '';
  dom.previewModeButtons.querySelectorAll('button[data-preview-mode]').forEach((button) => {
    const active = button.dataset.previewMode === state.previewMode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  syncSlides();
  applySlideContainScale();
}

function moveSlide(delta) {
  const index = Math.max(0, Math.min(state.slideIndex + delta, state.pages.length - 1));
  if (index === state.slideIndex) return;
  state.slideIndex = index;
  syncSlides();
}

function applySlideContainScale() {
  if (state.previewMode !== 'slides') return;
  const doc = dom.previewRoot.querySelector('.studio-document');
  const activePage = state.activePage;
  if (!doc || !activePage || !dom.previewRoot.clientWidth) return;
  const width = activePage.offsetWidth;
  const height = activePage.offsetHeight;
  if (!width || !height) {
    doc.style.setProperty('--page-scale', '1');
    return;
  }
  const availableWidth = Math.max(120, dom.previewRoot.clientWidth - 28);
  const availableHeight = Math.max(120, dom.previewRoot.clientHeight - 28);
  const scale = Math.min(1, availableWidth / width, availableHeight / height);
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  doc.style.setProperty('--page-scale', String(safeScale));
  doc.style.setProperty('--scaled-page-width', `${width * safeScale}px`);
  doc.style.setProperty('--scaled-page-height', `${height * safeScale}px`);
}

function syncSlides() {
  const count = state.pages.length;
  const enabled = state.previewMode === 'slides' && count > 0;
  dom.previewRoot.classList.toggle('is-slide-mode', enabled);
  dom.slideControls.hidden = !enabled || count === 1;
  state.activePage?.classList.remove('is-slide-active');
  state.activePage = null;
  if (!enabled) return;

  state.slideIndex = Math.min(state.slideIndex, count - 1);
  state.activePage = state.pages[state.slideIndex];
  state.activePage.classList.add('is-slide-active');
  dom.slideMeta.textContent = (state.slideIndex + 1) + ' / ' + count;
  dom.prevSlideBtn.disabled = state.slideIndex === 0;
  dom.nextSlideBtn.disabled = state.slideIndex === count - 1;
}

function updateDocumentMeta() {
  if (!state.model) return;
  const words = state.source.trim() ? state.source.trim().split(/\s+/).length : 0;
  const chars = state.source.length;
  const tableCount = state.model.blocks.filter((item) => item.type === 'table').length;
  const imageCount = state.model.blocks.filter((item) => item.type === 'image').length;
  dom.editorMeta.textContent = `${state.model.sections.length}개 섹션 · ${tableCount}개 표 · ${imageCount}개 이미지`;
  dom.documentMeta.textContent = `Words ${words} · Chars ${chars}`;
}

function renderQualityPanel(renderError = null) {
  if (!dom.qualityPanel) return;
  if (renderError) {
    dom.qualityPanel.innerHTML = `
      <div class="quality-summary quality-error">미리보기를 만들지 못했습니다</div>
      <div class="quality-empty">문법이 깨진 지점을 고친 뒤 다시 저장하거나 미리보기를 갱신하세요.</div>
      <div class="quality-item level-error">${escapeHtml(renderError.message || String(renderError))}</div>
    `;
    return;
  }
  const report = analyzeMarkdownQuality(state.source, state.model);
  const issues = report.issues || [];
  const counts = issues.reduce((acc, item) => {
    acc[item.level] = (acc[item.level] || 0) + 1;
    return acc;
  }, {});
  const nextIssue = issues[0] || null;
  const summary = issues.length
    ? `${nextIssue.title}${nextIssue.line ? ` · L${nextIssue.line}` : ''} · ${report.score}점`
    : `문서 검사 통과 · ${report.score}점`;
  dom.qualityPanel.innerHTML = `
    <div class="quality-summary">${escapeHtml(summary)}</div>
    ${
      issues.length
        ? `<div class="quality-empty">오류 ${counts.error || 0} · 경고 ${counts.warn || 0} · 참고 ${counts.info || 0} · 항목을 눌러 해당 줄로 이동하세요.</div>`
        : ''
    }
    ${
      issues.length
        ? issues
            .slice(0, 8)
            .map(
              (issue) => `
                <button type="button" class="quality-item level-${escapeHtml(issue.level)} ${issue === nextIssue ? 'is-priority' : ''}" data-quality-line="${Number(issue.line) || 0}">
                  <span>${issue === nextIssue ? '<b>먼저 수정</b>' : ''}${escapeHtml(issue.title)}</span>
                  <small>${issue.line ? `L${issue.line} · ` : ''}${escapeHtml(issue.detail)}</small>
                </button>
              `,
            )
            .join('')
        : '<div class="quality-empty">문서 구조, 코드, 표, 이미지에서 문제를 찾지 못했습니다.</div>'
    }
  `;
}

function updateCursorMeta() {
  const info = getCursorInfo();
  syncActiveSectionFromCursor(info.line);
  dom.cursorMeta.textContent = `Ln ${info.line}, Col ${info.column}`;
}

function getCursorInfo() {
  if (state.view) {
    const head = state.view.state.selection.main.head;
    const line = state.view.state.doc.lineAt(head);
    return { line: line.number, column: head - line.from + 1 };
  }
  const input = dom.editorFallback;
  const pos = input.selectionStart || 0;
  let start = 0;
  let line = 1;
  const text = input.value;
  for (let i = 0; i < pos; i++) {
    if (text.charCodeAt(i) === 10) {
      start = i + 1;
      line++;
    }
  }
  return { line, column: pos - start + 1 };
}

function updateOutlineAndSelection() {
  state.selectedSectionId = null;
  renderOutline();
  updateCursorMeta();
}

function syncActiveSectionFromCursor(line) {
  const sections = state.model?.sections || [];
  let low = 0;
  let high = sections.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sections[mid].line <= line) low = mid + 1;
    else high = mid;
  }
  const current = sections[low - 1];
  const id = current?.id || '';
  if (state.selectedSectionId === id) return;
  dom.currentSectionBadge.textContent = current ? '현재 섹션 · ' + current.title : '현재 섹션 없음';
  state.selectedSectionId = id;
  dom.outlineList.querySelector('.is-active')?.classList.remove('is-active');
  if (id) dom.outlineList.querySelector('[data-section-id="' + CSS.escape(id) + '"]')?.classList.add('is-active');
  highlightPreviewSelection();
}

function renderOutline() {
  if (!state.model?.sections?.length) {
    dom.outlineList.innerHTML = '<div class="empty-note">문서에 heading 이 없습니다.</div>';
    return;
  }
  dom.outlineList.innerHTML = state.model.sections
    .map((section) => {
      const active = section.id === state.selectedSectionId ? 'is-active' : '';
      return `
        <button type="button" class="outline-item outline-depth-${section.depth} ${active}" data-section-id="${escapeHtml(section.id)}">
          <span class="outline-label">${escapeHtml(section.title)}</span>
          <span class="outline-line">L${section.line}</span>
        </button>
      `;
    })
    .join('');
}

function highlightPreviewSelection() {
  dom.previewRoot.querySelector('[data-section-id].is-selected')?.classList.remove('is-selected');
  if (!state.selectedSectionId) return;
  const target = dom.previewRoot.querySelector(`[data-section-id="${CSS.escape(state.selectedSectionId)}"]`);
  target?.classList.add('is-selected');
}

function resolvePreviewTarget(sectionId) {
  if (!sectionId) return null;
  const headingTarget = dom.previewRoot.querySelector(`#${CSS.escape(sectionId)}`);
  if (headingTarget) return headingTarget;
  return dom.previewRoot.querySelector(`[data-section-id="${CSS.escape(sectionId)}"]`);
}

function revealSection(sectionId, options = {}) {
  if (!sectionId || !state.model?.sections?.length) return;
  const target = state.model.sections.find((section) => section.id === sectionId);
  if (!target) return;
  moveEditorToLine(target.line);
  if (options.scrollPreview !== false) {
    const previewTarget = resolvePreviewTarget(sectionId);
    if (previewTarget && state.previewMode === 'slides') {
      const pageNode = previewTarget.closest('.doc-page');
      const pages = state.pages;
      const pageIndex = pageNode ? pages.indexOf(pageNode) : -1;
      if (pageIndex >= 0) {
        state.slideIndex = pageIndex;
        updatePreviewMode();
      }
      return;
    }
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    previewTarget?.scrollIntoView({ block: 'start', behavior: reduceMotion ? 'auto' : 'smooth' });
  }
}

function positionForLine(text, lineNumber) {
  let start = 0;
  for (let index = 1; index < lineNumber; index++) {
    const end = text.indexOf('\n', start);
    if (end === -1) break;
    start = end + 1;
  }
  return start;
}

function readStored(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function flushDraft() {
  if (state.dirty) persist();
}

function persist() {
  const saved = writeStored(STORAGE_KEY_MD, state.source)
    && writeStored(STORAGE_KEY_SOURCE_BASE, state.sourceBaseDir || null);
  state.dirty = !saved;
  dom.storageWarning.hidden = saved;
  return saved;
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function moveEditorToLine(lineNumber) {
  showPane('editor');
  const safeLine = Math.max(1, Number(lineNumber) || 1);
  if (state.view) {
    const lineInfo = state.view.state.doc.line(Math.min(safeLine, state.view.state.doc.lines));
    state.view.dispatch({ selection: { anchor: lineInfo.from }, scrollIntoView: true });
    state.view.focus();
    return;
  }
  const pos = positionForLine(dom.editorFallback.value, safeLine);
  dom.editorFallback.focus();
  dom.editorFallback.setSelectionRange(pos, pos);
  updateCursorMeta();
}

async function copyTextWithFallback(text) {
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
}

function getCodeTextFromButton(button) {
  const root = button?.closest?.('.md-code');
  if (!root) return '';
  const mermaidSource = root.querySelector('.mermaid-source');
  if (mermaidSource?.textContent) return mermaidSource.textContent;
  const code = root.querySelector('pre code');
  return code?.textContent || '';
}

async function handleCodeCopyClick(button) {
  if (!button) return;
  const originalLabel = button.textContent || '복사';
  const text = getCodeTextFromButton(button);
  if (!text) return;
  const ok = await copyTextWithFallback(text);
  button.textContent = ok ? '복사됨' : '복사 실패';
  window.setTimeout(() => {
    button.textContent = originalLabel;
  }, 1200);
}

async function buildStandaloneHtml(exportTarget = 'standalone') {
  const source = getSource();
  const bundle = buildRenderBundle(source);
  const model = bundle.model;
  const [{ buildStandaloneHtmlDocument, buildEmbeddableHtmlFragment }, documentStyles, inlined] = await Promise.all([
    import('/core/export-standalone.js'),
    fetch('/document.css').then((response) => {
      if (!response.ok) throw new Error('Document CSS unavailable');
      return response.text();
    }),
    inlineExportImages(bundle.html),
  ]);
  const html = inlined.html;
  const pageCount = (html.match(/class="doc-page"/g) || []).length;
  const exportWarnings = inlined.unresolved.map((src) => `이미지 경로를 해석하지 못했습니다: ${src} (절대 경로 또는 기준 경로 지정 필요)`);
  const result = (content) => ({ html: content, warnings: exportWarnings.length });
  if (exportTarget === 'blog-embed' || exportTarget === 'fragment') {
    return result(buildEmbeddableHtmlFragment({
      renderedHtml: html,
      cssText: documentStyles,
      exportTarget,
      enableMermaid: exportTarget === 'blog-embed',
      exportWarnings,
      tocHtml: bundle.tocHtml || '',
      hostProvidesTitle: Boolean(model.meta.hostProvidesTitle),
    }));
  }
  return result(buildStandaloneHtmlDocument({
    title: model.meta.title || 'Document',
    renderedHtml: html,
    cssText: documentStyles,
    pageCount,
    outlineItems: bundle.sections || model.sections || [],
    tocHtml: bundle.tocHtml || '',
    enableMermaid: true,
    exportWarnings,
    appearance: bundle.options,
  }));
}

function isResolvableRelativeSrc(src = '') {
  const text = String(src || '').trim();
  if (!text) return false;
  if (/^(data:|blob:|https?:|file:)/i.test(text)) return false;
  if (text.startsWith('/')) return false;
  return true;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('blob-read-failed'));
    reader.readAsDataURL(blob);
  });
}

async function inlineExportImages(renderedHtml = '') {
  const template = document.createElement('template');
  template.innerHTML = String(renderedHtml || '');
  const groups = new Map();
  for (const img of template.content.querySelectorAll('img')) {
    const src = (img.getAttribute('src') || '').trim();
    if (!isResolvableRelativeSrc(src)) continue;
    if (!groups.has(src)) groups.set(src, []);
    groups.get(src).push(img);
  }

  const unresolved = [];
  for (const [src, images] of groups) {
    try {
      const response = await fetch(new URL(src, window.location.href));
      if (!response.ok) throw new Error('Image unavailable');
      const dataUrl = await blobToDataUrl(await response.blob());
      for (const img of images) {
        img.setAttribute('src', dataUrl);
        img.removeAttribute('data-src-resolve-error');
      }
    } catch {
      for (const img of images) img.setAttribute('data-src-resolve-error', 'true');
      unresolved.push(src);
    }
  }
  return { html: template.innerHTML, unresolved };
}
