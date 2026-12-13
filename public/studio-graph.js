import { escapeHtml } from '/core/engine.js';
import { buildSourceGraphIndex, searchSourceGraph } from '/core/source-graph.js';

const dom = {
  sourceGraphOverlay: document.getElementById('sourceGraphOverlay'),
  sourceGraphCloseBtn: document.getElementById('sourceGraphCloseBtn'),
  sourceGraphRefreshBtn: document.getElementById('sourceGraphRefreshBtn'),
  sourceGraphSearch: document.getElementById('sourceGraphSearch'),
  sourceGraphMeta: document.getElementById('sourceGraphMeta'),
  sourceGraphSvg: document.getElementById('sourceGraphSvg'),
  sourceGraphDetails: document.getElementById('sourceGraphDetails'),
};
const state = { sourceGraphDb: null, selectedGraphNodeId: '', visibleGraphNodes: [] };

export function initSourceGraph({ getDocument, moveEditorToLine }) {
  const refresh = () => renderSourceGraph(getDocument());
  dom.sourceGraphCloseBtn?.addEventListener('click', () => {
    dom.sourceGraphOverlay.close();
  });

  dom.sourceGraphRefreshBtn?.addEventListener('click', () => {
    refresh();
  });

  dom.sourceGraphSearch?.addEventListener('input', () => {
    paintSourceGraph();
    renderSourceGraphDetails();
  });

  dom.sourceGraphSvg?.addEventListener('click', (event) => {
    const node = event.target.closest?.('[data-graph-node]');
    if (!node) return;
    selectGraphNode(node.dataset.graphNode);
  });
  dom.sourceGraphSvg.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    const node = event.target.closest('[data-graph-node]');
    if (node) selectGraphNode(node.dataset.graphNode);
  });
  dom.sourceGraphDetails.addEventListener('click', (event) => {
    const pick = event.target.closest('[data-graph-pick]');
    if (pick) selectGraphNode(pick.dataset.graphPick);
    const link = event.target.closest('[data-source-line]');
    if (link) {
      dom.sourceGraphOverlay.close();
      moveEditorToLine(Number(link.dataset.sourceLine));
    }
  });

  window.addEventListener('resize', () => {
    if (dom.sourceGraphOverlay.open) paintSourceGraph();
  });
  return {
    open() {
      dom.sourceGraphOverlay.showModal();
      refresh();
      dom.sourceGraphSearch.focus();
    },
    refreshIfOpen() {
      if (dom.sourceGraphOverlay.open) refresh();
    },
  };
}

function renderSourceGraph({ model, source }) {
  const title = model?.meta?.title || model?.sections?.[0]?.title || 'current-document.md';
  const safePath = `${String(title).trim().replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80) || 'current-document'}.md`;
  state.sourceGraphDb = buildSourceGraphIndex(
    [
      {
        path: safePath,
        source,
      },
    ],
    { includeExternal: true },
  );
  const db = state.sourceGraphDb;
  if (dom.sourceGraphMeta) {
    dom.sourceGraphMeta.textContent = `${db.tables.documents.length} doc · ${db.tables.links.length} links · ${db.graph.nodes.length} nodes`;
  }
  if (!db.graph.nodes.some((node) => node.id === state.selectedGraphNodeId)) {
    state.selectedGraphNodeId = db.graph.nodes.find((node) => node.kind === 'document')?.id || '';
  }
  paintSourceGraph();
  renderSourceGraphDetails();
}

function getFilteredGraphNodes(db) {
  const query = String(dom.sourceGraphSearch?.value || '').trim();
  if (!query) return db.graph.nodes;
  const resultIds = new Set(searchSourceGraph(db, query, 40).map((doc) => doc.id));
  const queryLower = query.toLowerCase();
  return db.graph.nodes.filter((node) => {
    if (resultIds.has(node.id)) return true;
    return `${node.label} ${node.path}`.toLowerCase().includes(queryLower);
  });
}

function paintSourceGraph() {
  const svg = dom.sourceGraphSvg;
  const db = state.sourceGraphDb;
  if (!svg || !db) return;
  const width = Math.max(720, svg.clientWidth || 720);
  const height = Math.max(420, svg.clientHeight || 420);
  const nodes = getFilteredGraphNodes(db);
  state.visibleGraphNodes = nodes;
  const nodeIds = new Set(nodes.map((node) => node.id));
  if (!nodeIds.has(state.selectedGraphNodeId)) state.selectedGraphNodeId = nodes[0]?.id || '';
  const edges = db.graph.edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));
  const positions = layoutGraph(nodes, width, height);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.innerHTML = `
    <defs>
      <marker id="graphArrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
        <path d="M0,0 L8,4 L0,8 Z" fill="rgba(154,171,195,0.72)"></path>
      </marker>
    </defs>
    <g class="source-graph-edges">
      ${edges
        .map((edge) => {
          const source = positions.get(edge.source);
          const target = positions.get(edge.target);
          if (!source || !target) return '';
          return `<line x1="${source.x}" y1="${source.y}" x2="${target.x}" y2="${target.y}" class="source-graph-edge edge-${escapeHtml(edge.status)}" marker-end="url(#graphArrow)" />`;
        })
        .join('')}
    </g>
    <g class="source-graph-nodes">
      ${nodes
        .map((node) => {
          const pos = positions.get(node.id);
          if (!pos) return '';
          const selected = node.id === state.selectedGraphNodeId ? ' is-selected' : '';
          const radius = Math.min(30, Math.max(13, 10 + Math.sqrt(node.weight || 1) * 4));
          return `
            <g class="source-graph-node node-${escapeHtml(node.kind)}${selected}" role="button" tabindex="0" aria-pressed="${Boolean(selected)}" aria-label="${escapeHtml(node.label || node.path)}" data-graph-node="${escapeHtml(node.id)}" transform="translate(${pos.x} ${pos.y})">
              <circle r="${radius}"></circle>
              <text y="${radius + 17}" text-anchor="middle">${escapeHtml(compactGraphLabel(node.label || node.path))}</text>
            </g>
          `;
        })
        .join('')}
    </g>
  `;
}

function layoutGraph(nodes, width, height) {
  const positions = new Map();
  if (!nodes.length) return positions;
  const centerX = width / 2;
  const centerY = height / 2;
  const docNodes = nodes.filter((node) => node.kind === 'document');
  const otherNodes = nodes.filter((node) => node.kind !== 'document');
  docNodes.forEach((node, index) => {
    const angle = (Math.PI * 2 * index) / Math.max(1, docNodes.length);
    const radius = docNodes.length <= 1 ? 0 : Math.min(width, height) * 0.18;
    positions.set(node.id, { x: centerX + Math.cos(angle) * radius, y: centerY + Math.sin(angle) * radius });
  });
  otherNodes.forEach((node, index) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * index) / Math.max(1, otherNodes.length);
    const radiusX = Math.max(180, width * 0.36);
    const radiusY = Math.max(130, height * 0.31);
    positions.set(node.id, { x: centerX + Math.cos(angle) * radiusX, y: centerY + Math.sin(angle) * radiusY });
  });
  return positions;
}

function selectGraphNode(id) {
  state.selectedGraphNodeId = id;
  for (const node of dom.sourceGraphSvg.querySelectorAll('[data-graph-node]')) {
    const selected = node.dataset.graphNode === id;
    node.classList.toggle('is-selected', selected);
    node.setAttribute('aria-pressed', String(selected));
  }
  renderSourceGraphDetails();
}

function renderSourceGraphDetails() {
  const db = state.sourceGraphDb;
  if (!dom.sourceGraphDetails || !db) return;
  const selected = state.visibleGraphNodes.find((node) => node.id === state.selectedGraphNodeId);
  if (!selected) {
    dom.sourceGraphDetails.innerHTML = '<div class="empty-note">검색 결과가 없습니다. 다른 검색어를 입력하세요.</div>';
    return;
  }
  const outbound = db.tables.links.filter((link) => link.sourceDocumentId === selected.id);
  const inbound = db.tables.links.filter((link) =>
    link.targetDocumentId ? link.targetDocumentId === selected.id : link.href === selected.path);
  const searchResults = String(dom.sourceGraphSearch?.value || '').trim()
    ? state.visibleGraphNodes.slice(0, 6)
    : [];
  dom.sourceGraphDetails.innerHTML = `
    <div class="source-graph-detail-block">
      <span class="source-graph-kicker">${escapeHtml(selected.kind)}</span>
      <strong>${escapeHtml(selected.label || selected.path)}</strong>
      <small>${escapeHtml(selected.path || '')}</small>
    </div>
    ${searchResults.length ? `
      <div class="source-graph-detail-block">
        <span class="source-graph-kicker">검색 결과</span>
        ${searchResults.map((doc) => `<button type="button" data-graph-pick="${escapeHtml(doc.id)}">${escapeHtml(doc.label || doc.path)}</button>`).join('')}
      </div>
    ` : ''}
    <div class="source-graph-detail-block">
      <span class="source-graph-kicker">나가는 링크</span>
      ${outbound.length ? outbound.map(renderGraphLinkRow).join('') : '<small>연결된 출처 링크가 없습니다.</small>'}
    </div>
    <div class="source-graph-detail-block">
      <span class="source-graph-kicker">들어오는 링크</span>
      ${inbound.length ? inbound.map(renderGraphLinkRow).join('') : '<small>이 문서를 가리키는 링크가 없습니다.</small>'}
    </div>
  `;

}

function renderGraphLinkRow(link) {
  const target = link.targetPath || link.href;
  return `
    <button type="button" class="source-graph-link-row" data-source-line="${Number(link.line) || 1}" title="편집기에서 보기">
      <span>${escapeHtml(link.label || target)}</span>
      <small>L${Number(link.line) || 1} · ${escapeHtml(link.status)} · ${escapeHtml(target)}</small>
    </button>
  `;
}

function compactGraphLabel(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > 22 ? `${text.slice(0, 19)}...` : text;
}
