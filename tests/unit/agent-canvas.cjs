const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { createCanvasLaunchJournal } = require('../../electron/services/canvas-launch.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const memory = require('../../electron/services/contexts.cjs');

function load(name, imports) {
  const file = path.join(__dirname, '../../src/features/orchestrator', name);
  const source = fs.readFileSync(file, 'utf8').replaceAll('import.meta.url', JSON.stringify(require('node:url').pathToFileURL(file).href));
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const module = { exports: {} };
  const loadImport = id => imports[id] ?? (id.startsWith('.') ? {} : require(id));
  new Function('module', 'exports', 'require', outputText)(module, module.exports, loadImport);
  return module.exports;
}

const titles = require('../../shared/session-title.mjs');
const controls = load('../../shared/ui/controls.tsx', {});
const ui = load('../../shared/ui/ui.tsx', { './controls': controls });
const registry = { ...require('../../shared/providers.json'), future: { id: 'future', displayName: 'Novo provedor' } };
const providers = load('../../shared/ui/providers.tsx', {
  './controls': controls, '../../../shared/providers.json': { default: registry },
});
const shared = { '../../shared/ui/ui': ui, '../../shared/ui/providers': providers,
  '../../shared/ui/patterns': load('../../shared/ui/patterns.tsx', {}) };
const agents = load('agents.tsx', { ...shared, '../../../shared/session-title.mjs': titles });
const areas = load('canvas-area-model.ts', {});
const minimapModel = load('canvas-minimap-model.ts', { './canvas-area-model': areas });
const minimap = load('canvas-minimap.tsx', {
  './canvas-minimap-model': minimapModel,
  react: { ...React, useLayoutEffect: React.useEffect },
});
const canvasImports = { ...shared, './agents': agents, './canvas-area-model': areas };
const canvasModel = load('agent-canvas-model.ts', canvasImports);
const { arrangeCanvas, canvasAreaTokenSummary, canvasAttention, canvasChatActivity, canvasCurve, canvasDetail, canvasHasChat, canvasLinks, canvasTokenSummary, centerCanvas, canDelegateFromCanvas, canvasFolders, canvasSessionInView, canvasSessions, canvasSidebarMenuPosition, canvasSidebarSessions,
  canvasStatus, formatCompactTokens, formatExactTokens, placeCanvasNode, readCanvasLayout, writeCanvasLayout, zoomCanvas, arrangeAreaSessions,
  centerCanvasAtZoom, prepareCanvasNodes, resizeCanvasCard } =
  canvasModel;
const { isWorkspaceSidebarShortcut, readWorkspaceSidebarHidden, writeWorkspaceSidebarHidden } =
  load('../../app/workspace-navigation.ts', {});

const { sidebarTree, sidebarTitle, sections } = load('canvas-sidebar-model.ts', {
  './agents': agents, './agent-canvas-model': load('agent-canvas-model.ts', canvasImports),
});
const { areaActivity, CanvasAreaSidebar } = load('canvas-areas.tsx', {
  ...canvasImports, './agent-canvas-model': load('agent-canvas-model.ts', canvasImports),
});
const { AgentCanvas } = load('agent-canvas.tsx', {
  ...canvasImports, './agent-canvas-model': canvasModel,
  './canvas-minimap-model': minimapModel, './canvas-minimap': minimap,
  './canvas-sidebar': { CanvasSidebar: () => null }, './canvas-areas': { CanvasAreaFrame: () => null },
  react: { ...React, useLayoutEffect: React.useEffect },
});

for (const driver of Object.keys(registry)) {
  test(driver + ': marca acessível e alternativa sem imagem', () => {
    assert.equal(providers.isRegisteredProvider(driver), true);
    const html = renderToStaticMarkup(React.createElement(providers.ProviderIcon, { id: driver, decorative: false }));
    assert.ok(html.includes('aria-label="' + registry[driver].displayName + '"'));
    assert.match(html, /<img|<svg|data-glyph/);
    if (driver === 'future') assert.match(html, /<svg/);
  });

  test(driver + ': foco preserva geometria e zoom registrado, e o zoom distante preserva vínculos', () => {
    const parent = { id: 'parent', driver };
    const child = { id: 'child', parentId: 'parent', driver };
    const card = { x: -250, y: 420, width: 650, height: 430 };
    const layout = { camera: { x: 24, y: 24, zoom: 0.23 }, nodes: { parent: card } };
    const storage = new Map();
    global.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
    try {
      writeCanvasLayout('repo', 'ctx', 'all', layout);
      const restored = readCanvasLayout('repo', 'ctx', 'all');
      const camera = centerCanvasAtZoom(restored.nodes.parent, 900, 600, restored.camera);
      assert.deepEqual(camera, { x: 450 - 75 * 0.23, y: 300 - 635 * 0.23, zoom: 0.23 });
      assert.deepEqual(restored.nodes.parent, card);
      assert.equal(canvasDetail(camera.zoom), 'mini');
      assert.deepEqual(canvasLinks([parent, child], [parent, child]), [{ parent: 'parent', child: 'child', session: child }]);
      assert.equal(canvasDetail(zoomCanvas(camera, { x: 450, y: 300 }, 1).zoom), 'full');
      const entries = [parent, child, { id: 'loose', driver }];
      const grouped = areas.createCanvasArea(restored, 'group', [parent.id], card);
      const render = current => {
        writeCanvasLayout('repo', 'ctx', 'all', { ...grouped, camera: current });
        return renderToStaticMarkup(React.createElement(AgentCanvas, {
          project: 'repo', context: 'ctx', view: 'all', sessions: entries, visible: entries,
          conversations: new Map(), attentionSessions: [], activity: {}, closing: [],
        }));
      };
      const overview = render(camera);
      assert.match(overview, /data-detail="mini"/);
      const cards = overview.match(/<article\b[^>]+>/g);
      assert.equal(cards.length, 3);
      assert(cards.every(card => !card.includes('hidden') && card.includes('data-tone="running"')));
      assert.match(overview, /<svg class="canvas-edges".*?<path[^>]*class="canvas-flow"/);
      assert.match(render({ ...camera, zoom: 1 }), /data-detail="full"/);
    } finally { delete global.localStorage; }
  });

  test(driver + ': menu principal persiste e Ctrl+B preserva atalhos locais', () => {
    const storage = new Map();
    global.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
    try {
      assert.equal(readWorkspaceSidebarHidden(), false);
      writeWorkspaceSidebarHidden(true);
      assert.equal(readWorkspaceSidebarHidden(), true);
      writeWorkspaceSidebarHidden(false);
      assert.equal(readWorkspaceSidebarHidden(), false);
    } finally { delete global.localStorage; }
    const ctrlB = { ctrlKey: true, key: 'b' };
    assert.equal(isWorkspaceSidebarShortcut(ctrlB), true);
    for (const selector of ['.monaco-editor', '.xterm', 'textarea', 'dialog']) {
      const target = { closest: choices => choices.includes(selector) };
      assert.equal(isWorkspaceSidebarShortcut({ ...ctrlB, target }), false);
    }
    assert.equal(isWorkspaceSidebarShortcut({ ...ctrlB, defaultPrevented: true }), false);
  });

  test(driver + ': vínculos lógicos recuperam colisões em coluna sem perder geometria manual', () => {
    const parent = { id: 'parent', canvasId: 'anchor', driver };
    const children = ['new-a', 'new-b', 'manual', 'overlap', 'loose'].map(id => ({ id, parentId: 'parent', driver }));
    const sessions = [parent, ...children];
    const root = { x: 0, y: 0, width: 520, height: 350 };
    const manual = { x: 100, y: 420, width: 360, height: 200 };
    const original = areas.createCanvasArea({ camera: { x: 10, y: 20, zoom: .4 },
      nodes: { anchor: root, manual, overlap: { ...root, width: 330 } } }, 'team', ['anchor', 'manual', 'overlap'], root);
    const layout = prepareCanvasNodes({ ...original, detached: ['loose'] }, sessions, sessions);
    const [team] = layout.areas;
    assert.deepEqual(team.members, ['anchor', 'manual', 'overlap', 'new-a', 'new-b']);
    assert.deepEqual(layout.nodes.manual, manual);
    assert.equal(layout.nodes.overlap.width, 330);
    const [a, b, repaired] = ['new-a', 'new-b', 'overlap'].map(id => layout.nodes[id]);
    assert.equal(a.x, root.x + root.width + 48);
    assert.equal(b.x, a.x);
    assert.equal(repaired.x, a.x);
    assert(b.y >= a.y + a.height + 24 && repaired.y >= b.y + b.height + 24);
    for (const id of team.members) assert(areas.areaContainsCard(team, layout.nodes[id]));
    assert.equal(prepareCanvasNodes(layout, sessions, sessions), layout);

    for (const zoom of [.22, .78, 1.45]) {
      const before = { ...layout, camera: { ...layout.camera, zoom } };
      const moved = areas.moveCanvasArea(before, team, 48 / zoom, -32 / zoom);
      for (const id of team.members) {
        assert(Math.abs((moved.nodes[id].x - before.nodes[id].x) * zoom - 48) < 1e-9);
        assert(Math.abs((moved.nodes[id].y - before.nodes[id].y) * zoom + 32) < 1e-9);
      }
      assert.equal(moved.nodes.loose, before.nodes.loose);
    }
  });

  test(driver + ': subagentes sem área empilham perto do pai e preservam posições manuais', () => {
    const parent = { id: 'parent', canvasId: 'anchor', driver };
    const sessions = [parent, ...['first', 'second'].map(id => ({ id, parentId: parent.id, driver }))];
    const root = { x: 2000, y: 1200, width: 420, height: 285 };
    const original = { camera: { x: 24, y: 24, zoom: 1 }, nodes: { anchor: root } };
    const layout = prepareCanvasNodes(original, sessions, sessions);
    const { first, second } = layout.nodes;
    assert.equal(first.x, root.x + root.width + 48);
    assert.equal(first.y, root.y);
    assert.equal(second.x, first.x);
    assert(second.y >= first.y + first.height + 24);
    assert.equal(prepareCanvasNodes(layout, sessions, sessions), layout);

    const manual = { ...first, x: root.x - 100, y: root.y + 50 };
    const dragged = { ...layout, nodes: { ...layout.nodes, first: manual } };
    const restored = prepareCanvasNodes(dragged, sessions, sessions);
    assert.equal(restored, dragged);
    assert.deepEqual(restored.nodes.first, manual);
  });

  test(driver + ': subagente sem área evita área alheia e outros cards na coluna', () => {
    const sessions = [{ id: 'parent', driver }, { id: 'child', parentId: 'parent', driver }];
    const parent = { x: 2000, y: 1200, width: 420, height: 285 };
    const x = parent.x + parent.width + 48;
    const blocker = { x, y: 1512, width: 420, height: 285 };
    const original = areas.createCanvasArea({ camera: { x: 24, y: 24, zoom: 1 }, nodes: { parent, blocker } },
      'other', [], { x, y: parent.y });
    const layout = prepareCanvasNodes(original, sessions, sessions);
    const { child } = layout.nodes;
    const [area] = layout.areas;
    assert.equal(child.x, x);
    assert.equal(child.y, blocker.y + blocker.height + 24);
    assert(!areas.canvasRectsOverlap(child, area.rect, 24));
    assert(!area.members.includes('child'));
  });

  test(driver + ': cadeia sem área posiciona ancestrais antes dos descendentes', () => {
    const sessions = [
      { id: 'grandchild', parentId: 'child', driver },
      { id: 'child', parentId: 'parent', driver },
      { id: 'parent', driver },
    ];
    const parent = { x: 2000, y: 1200, width: 420, height: 285 };
    const original = { camera: { x: 24, y: 24, zoom: 1 }, nodes: { parent } };
    const { child, grandchild } = prepareCanvasNodes(original, sessions, sessions).nodes;
    assert.equal(child.x, parent.x + parent.width + 48);
    assert.equal(child.y, parent.y);
    assert.equal(grandchild.x, child.x + child.width + 48);
    assert.equal(grandchild.y, child.y);
  });

  test(driver + ': prévia ajusta margens em cada borda, com retirada e transferência explícitas', () => {
    const card = { x: 0, y: 0, width: 420, height: 285 };
    let layout = areas.createCanvasArea({ camera: { x: 0, y: 0, zoom: .55 }, nodes: { card } }, 'source', ['card'], card);
    layout = areas.createCanvasArea(layout, 'target', [], { x: 800, y: 0 });
    const [source, destination] = layout.areas;
    for (const [edge, dx, dy] of [['w', -70, 0], ['n', 0, -70], ['e', 70, 0], ['s', 0, 70]]) {
      const resized = resizeCanvasCard(card, edge, dx, dy);
      const preview = areas.fitCanvasAreas({ ...layout, nodes: { card: resized } }, ['card']);
      assert(areas.areaContainsCard(preview.areas[0], resized));
      const translated = { ...card, x: dx, y: dy };
      const drag = areas.previewAreaCardDrag(layout, { card: translated }, ['card'], { x: translated.x + 10, y: translated.y + 10 });
      assert.deepEqual(drag.layout.areas[0].members, ['card']);
      assert(areas.areaContainsCard(drag.layout.areas[0], translated));
      assert.notDeepEqual(drag.layout.areas[0].rect, source.rect);
    }
    const removed = areas.previewAreaCardDrag(layout, { card: { ...card, x: -600 } }, ['card'], { x: -590, y: 10 });
    assert.deepEqual(removed.layout.areas[0].members, []);
    assert.deepEqual(removed.layout.detached, ['card']);
    assert.deepEqual(removed.layout.areas[0].rect, source.rect);
    const moved = areas.previewAreaCardDrag(layout, { card: { ...card, x: 820 } }, ['card'], { x: 830, y: 10 });
    assert.equal(moved.target, destination.id);
    assert(areas.areaContainsCard(moved.layout.areas[1], moved.layout.nodes.card));
    assert.deepEqual(layout.areas[0].members, ['card']);
  });

  test(driver + ' · áreas seguem canvasId, sem alterar vínculos de delegação', () => {
    const sessions = [{ id: 'root', canvasId: 'anchor', driver },
      { id: 'child', parentId: 'root', canvasId: 'task', driver }];
    const initial = { camera: { x: 24, y: 24, zoom: 1 }, nodes: {} };
    let layout = placeCanvasNode(placeCanvasNode(initial, 'anchor', { x: 0, y: 0 }), 'task', { x: 640, y: 0 });
    layout = areas.createCanvasArea(layout, 'a', ['anchor', 'task'], { x: 0, y: 0 });
    layout = areas.createCanvasArea(layout, 'b', ['task'], { x: 0, y: 0 });
    assert.deepEqual(layout.areas.map(area => area.members), [['anchor'], ['task']]);
    layout = areas.moveCanvasArea(layout, layout.areas[1], -50, 80);
    assert.deepEqual(layout.nodes.task, { x: 590, y: 80, width: 420, height: 285 });
    layout = areas.transferAreaMembers(layout, ['task'], 'a', true);
    assert.deepEqual(layout.areas.map(area => area.members), [['anchor', 'task'], []]);
    const retry = [{ ...sessions[0], id: 'resumed' }, { ...sessions[1], parentId: 'resumed' }];
    assert.deepEqual(canvasLinks(retry, retry).map(({ parent, child }) => [parent, child]), [['anchor', 'task']]);
    const organized = arrangeAreaSessions(layout, layout.areas[0], retry);
    assert(organized.nodes.task.x > organized.nodes.anchor.x);
    assert.deepEqual(areas.transferAreaMembers(organized, ['task']).areas.map(area => area.members), [['anchor'], []]);
  });

  test(driver + ' · área recolhida anuncia erro, aprovação e execução e busca membros ocultos', () => {
    const { createElement } = require('react');
    const sessions = ['error', 'approval', 'running'].map((id, index) => ({
      id, driver, name: driver, customTitle: 'Sessão ' + id, mode: 'interactive',
      interrupted: index === 0, exitCode: index === 0 ? 1 : undefined,
    }));
    const activity = { approval: { approvals: 1, running: true } };
    const { label, tone } = areaActivity(sessions, activity);
    assert.equal(tone, 'error');
    assert.equal(label, '1 com erro, 1 aguardando aprovação, 1 em execução');
    const area = { id: 'a', name: 'Pesquisa', color: 'rose', rect: {}, members: sessions.map(session => session.id) };
    const props = { areas: [area], sessions: new Map(sessions.map(session => [session.id, session])),
      activity, hidden: new Set(['error']), active: 'a' };
    const collapsed = renderToStaticMarkup(createElement(CanvasAreaSidebar, { ...props, query: '' }));
    assert.match(collapsed, /aria-expanded="false"/);
    assert.match(collapsed, /aria-label="1 com erro, 1 aguardando aprovação, 1 em execução"/);
    assert.doesNotMatch(collapsed, /Sessão error/);
    const filtered = renderToStaticMarkup(createElement(CanvasAreaSidebar, { ...props, query: 'error' }));
    assert.match(filtered, /Sessão error · Oculta/);
    assert.doesNotMatch(filtered, /Sessão approval/);
  });
}

test('Áreas persistem em ordem por projeto e contexto e recuperam layouts anteriores', () => {
  const storage = new Map();
  const previous = global.localStorage;
  global.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  try {
    const initial = placeCanvasNode(readCanvasLayout('repo', 'geral', 'all'), 'oculta');
    writeCanvasLayout('repo', 'geral', 'all', initial);
    assert.deepEqual(readCanvasLayout('repo', 'geral', 'all'), initial);
    let layout = areas.createCanvasArea(initial, 'a', ['oculta'], { x: 0, y: 0 });
    layout = areas.createCanvasArea(layout, 'b', [], { x: 0, y: 0 });
    layout.areas[1] = { ...layout.areas[1], color: 'rose', name: 'Vazia' };
    writeCanvasLayout('repo', 'geral', 'all', layout);
    assert.deepEqual(readCanvasLayout('repo', 'geral', 'all'), layout);
    for (const scope of [['outra-cópia', 'geral', 'all'], ['repo', 'outro', 'all'], ['repo', 'geral', 'terminals']]) {
      assert.equal(readCanvasLayout(...scope).areas, undefined);
    }
    assert.deepEqual(areas.normalizeCanvasAreas([layout.areas[0], null, { ...layout.areas[1], members: ['oculta', 2] }]),
      layout.areas);
  } finally {
    if (previous === undefined) delete global.localStorage;
    else global.localStorage = previous;
  }
});

test('Organização preserva 100 cartões em 20 áreas, incluindo membros ocultos e dimensões personalizadas', () => {
  const sessions = Array.from({ length: 100 }, (_, id) => ({ id: String(id) }));
  let layout = { camera: { x: 24, y: 24, zoom: 1 }, nodes: {} };
  for (const [index, session] of sessions.entries()) {
    layout = placeCanvasNode(layout, session.id, { x: index % 5 * 500, y: Math.floor(index / 5) * 350 });
  }
  for (let i = 0; i < 20; i++) {
    layout = areas.createCanvasArea(layout, 'area-' + i, sessions.slice(i * 5, i * 5 + 5).map(session => session.id), { x: 0, y: 0 });
  }
  layout.nodes['0'].width += 24;
  layout.areas[0] = areas.fitAreaMembers(layout.areas[0], layout.nodes);
  const organized = arrangeCanvas(layout, sessions.slice(5), sessions);
  assert.equal(organized.areas.length, 20);
  assert.equal(new Set(organized.areas.flatMap(area => area.members)).size, 100);
  for (const [index, area] of organized.areas.entries()) {
    const original = layout.areas[index];
    assert.deepEqual(area.members, original.members);
    for (const member of area.members) {
      const rect = organized.nodes[member];
      const former = layout.nodes[member];
      assert.deepEqual([rect.x - area.rect.x, rect.y - area.rect.y, rect.width, rect.height],
        [former.x - original.rect.x, former.y - original.rect.y, former.width, former.height]);
    }
    for (const [edge, delta] of [['n', 9999], ['w', 9999], ['e', -9999], ['s', -9999]]) {
      assert.deepEqual(areas.resizeCanvasArea(area, organized.nodes, edge, delta).rect, area.rect);
    }
  }
  const rect = organized.areas[0].rect;
  const camera = areas.frameCanvasArea(rect, 260, 470);
  assert(camera.zoom > 0 && camera.x + rect.x * camera.zoom >= 64 - 1e-8);
  assert(camera.x + (rect.x + rect.width) * camera.zoom <= 260 - 64 + 1e-8);
});
for (const driver of ['claude', 'codex', 'antigravity', 'future']) {
  test(driver + ' · lançamento abre chat integrado ou do subagente', () => {
    const terminal = { driver, mode: 'interactive', integrated: false };
    assert.equal(canvasHasChat(terminal), false);
    assert.equal(canvasHasChat({ ...terminal, integrated: true }), true);
    assert.equal(canvasHasChat({ ...terminal, mode: 'background-subagent' }), true);
  });

  test(driver + ' · prévia do Canvas acompanha atividade ao vivo e volta ao histórico', () => {
    const conversation = { entries: [
      { kind: 'user', text: 'Revisar alterações' },
      { kind: 'assistant', text: 'Alterações revisadas por ' + driver },
      { kind: 'log', text: 'Saída bruta' },
    ] };
    const tool = { id: 'a', title: 'Ler alterações' };
    const draft = { id: 'b', text: 'Conferindo testes' };
    assert.deepEqual(canvasChatActivity(conversation, { tools: [tool], drafts: [draft] }),
      { kind: 'tool', key: 'tool:a', label: 'Em andamento', text: tool.title });
    assert.deepEqual(canvasChatActivity(conversation, { tools: [], drafts: [draft] }),
      { kind: 'draft', key: 'draft:b', label: 'Respondendo', text: draft.text });
    assert.deepEqual(canvasChatActivity(conversation, { tools: [], drafts: [] }),
      { kind: 'assistant', key: 'entry:1', label: 'Resposta', text: 'Alterações revisadas por ' + driver });
    assert.deepEqual(canvasChatActivity({ entries: [{ seq: 7, kind: 'tool', text: 'Detalhes', summary: 'Ler arquivos' }] }),
      { kind: 'tool', key: 'entry:7', label: 'Atividade', text: 'Ler arquivos' });
    assert.deepEqual(canvasChatActivity({ entries: [{ seq: 9, kind: 'error', text: 'Falha' }] }),
      { kind: 'error', key: 'entry:9', label: 'Erro', text: 'Falha' });
    assert.equal(canvasChatActivity({ entries: [] }), undefined);
  });

  test(driver + ' · árvore do Canvas mantém contexto, prioridade, títulos e filtros', () => {
    const root = { id: 'root', canvasId: 'stable', integrated: true, mode: 'interactive', driver, title: 'Nova conversa', task: 'Revisão de código' };
    const child = { id: 'child', parentId: root.id, mode: 'background-subagent', driver, task: 'Inspeção visual' };
    const shell = { id: 'shell', mode: 'interactive', driver, archived: true, startedAt: '2025-01-01', endedAt: '2026-12-10' };
    const sessions = [root, child, shell];
    const activity = { root: { running: false } };
    const tree = (pins = [], query = '') => sidebarTree(sessions, agents.groupSessions(sessions), activity, pins, query, Date.parse('2026-12-12'));
    assert.equal(sidebarTitle(root), 'Revisão de código');
    assert.equal(sidebarTitle({ ...root, task: '' }), 'Conversa stable');
    assert.equal(sidebarTitle({ ...root, customTitle: 'Preferida' }), 'Preferida');
    assert.equal(tree().terminals, 1);
    assert.equal(tree().count, 3);
    assert.equal(sections[tree().trees.find(t => t.terminal).section], 'Recentes');
    const branch = () => tree([], 'INSPECAO').trees[0];
    assert.equal(branch().root.session.id, root.id);
    assert.equal(branch().kids[0].session.id, child.id);
    assert.equal(sections[branch().section], 'Em execução');
    child.exitCode = 1;
    assert.equal(sections[branch().section], 'Com erro');
    activity.root.questions = 1;
    assert.equal(sections[branch().section], 'Aguardando');
    assert.equal(sections[tree(['stable'], 'revisao').trees[0].section], 'Fixadas');
    assert.equal(sections[tree(['child'], 'revisao').trees[0].section], 'Fixadas');
    assert.equal(tree([], 'inexistente').trees.length, 0);
    child.exitCode = 0;
    activity.root.questions = 0;
    assert.equal(sections[branch().section], 'Anteriores');
  });
}

test('Menu da sessão permanece dentro da janela e lista os nós da pasta ativa', () => {
  const size = { width: 150, height: 40 };
  const viewport = { width: 440, height: 600 };
  assert.deepEqual(canvasSidebarMenuPosition({ x: 430, y: 598 }, size, viewport), { x: 290, y: 560 });
  assert.deepEqual(canvasSidebarMenuPosition({ x: 25, y: 30 }, size, viewport), { x: 25, y: 30 });
  assert.deepEqual(canvasSidebarMenuPosition({ x: -20, y: 12 }, size, { width: 80, height: 20 }), { x: 0, y: 0 });
  const root = { id: 'leader' };
  const worker = { id: 'worker', parentId: 'leader' };
  const terminal = { id: 'terminal' };
  assert.deepEqual(canvasSidebarSessions('all', [root, worker, terminal]), []);
  assert.deepEqual(canvasSidebarSessions('leader', [root, worker]), [worker]);
  assert.deepEqual(canvasSidebarSessions('leader', [worker]), [worker]);
  assert.deepEqual(canvasSidebarSessions('terminals', [terminal]), [terminal]);
});

test('Uma execução anterior abre no mesmo nó lógico sem tomar o nó de outra sessão', () => {
  const previous = { id: 'old' };
  const reopened = { id: 'new', canvasId: 'old' };
  const other = { id: 'other' };
  const sessions = [previous, reopened, other];
  assert.equal(canvasSessionInView('old', sessions, [reopened, other]), previous);
  assert.equal(canvasSessionInView('new', sessions, [reopened, other]), reopened);
  assert.equal(canvasSessionInView('other', sessions, [reopened]), undefined);
  assert.equal(canvasSessionInView('old', [reopened, other], [reopened]), undefined);
});

test('Modal Novo oferece subagentes conforme os orquestradores disponíveis na vista de origem', () => {
  const all = { project: 'repo', context: 'geral', view: 'all', kind: 'orchestrator' };
  assert.equal(canDelegateFromCanvas(all, []), false);
  assert.equal(canDelegateFromCanvas(all, ['other']), true);
  assert.equal(canDelegateFromCanvas({ ...all, view: 'terminals' }, ['other']), false);
  assert.equal(canDelegateFromCanvas({ ...all, view: 'leader', parent: 'leader' }, ['other']), false);
  assert.equal(canDelegateFromCanvas({ ...all, view: 'leader', parent: 'leader' }, ['leader', 'other']), true);
  assert.equal(canDelegateFromCanvas({ ...all, parent: 'leader' }, ['leader']), true);
});

for (const driver of ['claude', 'codex', 'antigravity', 'future-provider']) {
  test(`Excluir a sessão de ${driver} mantém seu subagente disponível no Canvas`, async t => {
    const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-delete-'));
    t.after(() => fs.promises.rm(temporary, { recursive: true, force: true }));
    const directory = path.join(temporary, 'project');
    await fs.promises.mkdir(directory);
    const storage = await memory.openProjectStorage(path.join(temporary, 'profile'), directory);
    const parentId = randomUUID();
    const childId = randomUUID();
    for (const session of [{ id: parentId, mode: 'interactive' }, { id: childId, parentId, mode: 'background-subagent' }]) {
      const run = await memory.startRun(storage, 'geral', { ...session, agent: driver, driver, task: 'Sessão de teste' });
      await run.finish(0, '');
    }
    const forgotten = [];
    const controller = createSessionController({
      sessions: new Map(), activeMemoryRuns: new Map(), deletingSessions: new Map(),
      selectedMemory: () => storage, withMemory: (_, action) => action(),
      stopSession: async () => {}, projectStore: () => ({
        forgetSession: async (project, id) => forgotten.push([project, id]),
      }),
    });

    await controller.deleteAgent(directory, 'geral', parentId);
    assert.deepEqual(forgotten, [[directory, parentId]]);
    await assert.rejects(memory.readAgentRecord(storage, 'geral', parentId), /não encontrado/);
    const { agents: saved } = await memory.getContext(storage, 'geral');
    assert.deepEqual(canvasSessions(saved, agents.groupSessions(saved), parentId).map(session => session.id), [childId]);
  });

  test(`Títulos curtos e manuais mantêm a tarefa da sessão de ${driver}`, async t => {
    const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-title-'));
    t.after(() => fs.promises.rm(temporary, { recursive: true, force: true }));
    const directory = path.join(temporary, 'project');
    await fs.promises.mkdir(directory);
    const storage = await memory.openProjectStorage(path.join(temporary, 'profile'), directory);
    const id = randomUUID();
    const task = 'Melhorar o Canvas do projeto. ' + 'Detalhes e referências da tarefa. '.repeat(7);
    const title = titles.summarizeSessionTitle(task);
    const session = { id, driver, integrated: true, task };
    assert.equal(agents.sessionTitle(session), 'Melhorar o Canvas do projeto');
    assert.equal(agents.sessionTitle({ ...session, title }), title);
    assert.equal(agents.sessionTitle({ ...session, customTitle: 'Mapa de agentes' }), 'Mapa de agentes');
    assert.equal(agents.sessionTitle({ ...session, task: '' }), 'Nova conversa');
    const run = await memory.startRun(storage, 'geral', { id, agent: driver, driver, mode: 'interactive', task, title });
    const active = new Map([[id, { storage, contextId: 'geral', rename: run.rename }]]);
    const controller = createSessionController({
      sessions: new Map(), activeMemoryRuns: active, deletingSessions: new Set(), selectedMemory: () => storage,
      withMemory: (_, action) => action(),
    });
    await assert.rejects(controller.renameAgent(directory, 'geral', id, ' '), /56 caracteres/);
    await controller.renameAgent(directory, 'geral', id, '  Mapa\n de agentes  ');
    await run.title('Título automático posterior');
    await run.finish(0, 'Saída preservada');
    const original = await memory.readAgentRecord(storage, 'geral', id);
    assert.equal(original.task, task);
    assert.equal(original.title, 'Título automático posterior');
    assert.equal(original.customTitle, 'Mapa de agentes');
    active.clear();
    await controller.renameAgent(directory, 'geral', id, 'Mapa arquivado');
    assert.equal((await memory.getContext(storage, 'geral')).agents[0].customTitle, 'Mapa arquivado');
    assert.equal((await memory.readAgentRecord(storage, 'geral', id)).result, 'Saída preservada');
  });

  test(`Canvas de ${driver} agrega instâncias, mantém vínculos e agrupa retomadas`, () => {
    const root = { id: 'parent', driver, mode: 'interactive', archived: true, integrated: true };
    const live = { id: 'live', driver, mode: 'background-subagent', parentId: root.id, archived: true, live: true };
    const done = { id: 'done', driver, mode: 'background-subagent', parentId: root.id, exitCode: 0 };
    const orphan = { id: 'orphan', driver, mode: 'background-subagent', parentId: 'removed' };
    const standalone = { ...orphan, id: 'solo', parentId: undefined };
    const other = { ...standalone, id: 'other' };
    const terminal = { ...root, id: 'terminal', integrated: false, canvasRole: 'terminal' };
    const restarted = { ...live, id: 'new-run', canvasId: live.id, archived: false };
    const sessions = [root, live, done, orphan, standalone, other, terminal, restarted];
    const groups = agents.groupSessions(sessions);
    assert.deepEqual(canvasFolders(groups).map(group => group.id), ['parent', 'removed', '']);
    assert.deepEqual(canvasSessions(sessions, groups, 'parent'), [root, restarted, done]);
    assert.deepEqual(canvasSessions(sessions, groups, 'removed'), [orphan]);
    assert.deepEqual(canvasSessions(sessions, groups, ''), [standalone, other]);
    assert.deepEqual(canvasSessions(sessions, groups, 'terminals'), [terminal]);
    assert.deepEqual(canvasSessions(sessions, groups, 'all'), [root, restarted, done, orphan, standalone, other, terminal]);
    assert.deepEqual(canvasSessions(sessions, groups, 'unknown'), []);
  });

  test(`Canvas de ${driver} atualiza estado e repasse com os eventos comuns`, () => {
    const root = { driver, mode: 'interactive', integrated: true };
    const idle = { running: false, queued: 0, approvals: 0 };
    assert.equal(canvasStatus(root, idle).label, 'Disponível');
    assert.equal(canvasStatus(root, { ...idle, running: true }).label, 'Em execução');
    assert.equal(canvasStatus(root, { ...idle, questions: 1 }).label, 'Aguardando resposta');
    assert.equal(canvasStatus(root, { ...idle, approvals: 1 }).label, 'Aguardando aprovação');
    assert.equal(canvasStatus({ ...root, mode: 'background-subagent' }, idle).label, 'Em execução');
    assert.equal(canvasStatus({ ...root, exitCode: 0, delivery: 'pending' }, idle).label, 'Repasse disponível');
    assert.equal(canvasStatus({ ...root, exitCode: 1 }, idle).tone, 'error');
  });
}

test('Resumo remove links e mantém o limite inclusive com Unicode', () => {
  assert.equal(titles.summarizeSessionTitle('# Melhorar o Canvas https://example.com'), 'Melhorar o Canvas');
  assert.equal(titles.summarizeSessionTitle('Revisar o [painel do Canvas](https://example.com). Restante da tarefa.'), 'Revisar o painel do Canvas');
  const result = titles.summarizeSessionTitle('🎨'.repeat(90));
  assert.equal(Array.from(result).length, titles.SESSION_TITLE_LIMIT);
  assert.equal(result.at(-1), '…');
  assert.equal(titles.normalizeCustomSessionTitle('🎨'.repeat(57)), '');
});

test('O quadro preserva geometria e câmera por vista, contexto e projeto', () => {
  const settings = new Map();
  Object.defineProperty(global, 'localStorage', { configurable: true, value: {
    getItem: key => settings.get(key),
    setItem: (key, value) => settings.set(key, value),
  } });
  try {
    const layout = placeCanvasNode(readCanvasLayout('repo', 'geral', 'all'), 'one', { x: -70, y: 80 });
    const zoomed = { ...layout, camera: zoomCanvas(layout.camera, { x: 24, y: 24 }, 0.7) };
    assert.equal(writeCanvasLayout('repo', 'geral', 'all', zoomed), true);
    assert.deepEqual(readCanvasLayout('repo', 'geral', 'all'), zoomed);
    for (const scope of [['outro', 'geral', 'all'], ['repo', 'outro', 'all'], ['repo', 'geral', 'parent']]) {
      assert.deepEqual(readCanvasLayout(...scope).nodes, {});
    }
    assert.equal(placeCanvasNode(zoomed, 'one'), zoomed);
    assert.equal(placeCanvasNode(zoomed, 'two').nodes.two.y, 0);
    global.localStorage.setItem = () => { throw new Error('Quota'); };
    assert.equal(writeCanvasLayout('repo', 'geral', 'all', layout), false);
    assert.deepEqual(readCanvasLayout('repo', 'geral', 'all'), zoomed);
  } finally {
    delete global.localStorage;
  }
});

for (const driver of ['claude', 'codex', 'antigravity', 'future-provider']) {
  test(`Lançamento de ${driver} reaproveita o mesmo resultado após perda da confirmação`, async t => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-ledger-'));
    t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
    const options = { canvasOperation: randomUUID(), driver };
    let started = 0;
    const session = { id: options.canvasOperation, driver };
    const launch = createCanvasLaunchJournal(directory, async (_, id) => {
      assert.equal(id, session.id);
      started++;
      return session;
    }, async () => session);
    const first = launch(options);
    assert.strictEqual(launch(options), first);
    await first;
    const restarted = createCanvasLaunchJournal(directory, async () => assert.fail('spawn duplicado'), async () => session);
    assert.deepEqual(await restarted(options), session);
    assert.equal(started, 1);
  });

  test(`Canvas de ${driver} exige histórico para retomar e confirma a raiz quando a worktree sumiu`, async t => {
    const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-resume-'));
    t.after(() => fs.promises.rm(temporary, { recursive: true, force: true }));
    const directory = path.join(temporary, 'project');
    await fs.promises.mkdir(directory);
    const storage = await memory.openProjectStorage(path.join(temporary, 'profile'), directory);
    const id = randomUUID();
    const canvasId = randomUUID();
    const run = await memory.startRun(storage, 'geral', {
      id, canvasId, driver, agent: driver, mode: 'interactive', task: 'Exemplo',
      worktree: { path: path.join(directory, 'worktree-ausente'), branch: 'teste' },
    });
    await run.finish(0, '');
    let count = 0;
    const controller = createSessionController({
      sessions: new Map(), activeMemoryRuns: new Map(), deletingSessions: new Set(), drivers: {},
      getProject: () => directory, selectedMemory: () => storage,
      withMemory: (_, action) => action(), projectStore: () => ({}),
      launchSession: (_, project, __, restore) => {
        count++;
        assert.equal(project, directory);
        assert.equal(restore.previous.canvasId, canvasId);
        assert.equal(restore.previous.worktree, undefined);
        assert.equal(restore.useProjectDirectory, true);
        return { id, canvasId };
      },
    });
    const request = { project: directory, contextId: 'geral', id, canvas: true };
    await assert.rejects(controller.resumeAgent({ ...request, fresh: false }), /Histórico nativo indisponível/);
    await assert.rejects(controller.resumeAgent({ ...request, fresh: true }), /canvas-worktree/);
    assert.equal(count, 0);
    assert.deepEqual(await controller.resumeAgent({ ...request, fresh: true, useProjectDirectory: true }), { id, canvasId });
    assert.equal(count, 1);
  });
}

test('Lançamento diferencia erro confirmado e reserva sem confirmação', async t => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-ledger-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const failed = { canvasOperation: randomUUID() };
  let started = 0;
  const launch = createCanvasLaunchJournal(directory, async () => {
    started++;
    throw new Error('CLI indisponível');
  }, async (_, liveOnly) => {
    if (liveOnly) return undefined;
    throw new Error('Confirmação pendente');
  });
  await assert.rejects(launch(failed), /canvas-launch-failed.*CLI indisponível/);
  await assert.rejects(launch(failed), /canvas-launch-failed.*CLI indisponível/);
  const pending = { canvasOperation: randomUUID() };
  await fs.promises.mkdir(path.join(directory, pending.canvasOperation));
  await assert.rejects(launch(pending), /Confirmação pendente/);
  assert.equal(started, 1);
});

for (const driver of ['claude', 'codex', 'antigravity', 'future']) {
  test(driver + ': zoom, pendências e organização respeitam o nó lógico', () => {
    const root = { driver, id: 'next', canvasId: 'root' };
    const a = { driver, id: 'a', parentId: 'next' };
    const b = { driver, id: 'b', parentId: 'root' };
    const team = [a, root, b];
    const node = { x: -2100, y: 3400, width: 460, height: 280 };
    const camera = { x: 0, y: 0, zoom: .25 };
    const layout = { camera, nodes: { root: node, a: node, b: node, hidden: node } };
    const { nodes } = arrangeCanvas(layout, team, team);
    assert.equal(nodes.hidden, node);
    assert.equal(layout.nodes.a, node);
    assert(nodes.a.x > nodes.root.x + node.width);
    assert(nodes.a.y + node.height < nodes.b.y);
    assert.equal(nodes.root.y, (nodes.a.y + nodes.b.y) / 2);
    assert.equal(canvasLinks(team, team).length, 2);
    assert.deepEqual(canvasLinks([a], team), []);
    assert.equal(canvasCurve(nodes.root, nodes.a), 'M460,304 C516,304 516,140 572,140');
    assert.match(canvasCurve(nodes.a, nodes.b), /^M802,280 C/);
    assert.equal(canvasAttention(root, { approvals: 1, questions: 1 }), 'approval');
    assert.equal(canvasAttention(root, { questions: 1 }), 'question');
    assert.equal(canvasAttention({ ...root, exitCode: 0 }, { approvals: 1 }), undefined);
    assert.deepEqual([.25, .5, 1].map(canvasDetail), ['mini', 'summary', 'full']);
    const centered = centerCanvas(node, 900, 600, camera, true);
    assert.equal(centered.x + (node.x + node.width / 2) * centered.zoom, 450);
    assert.equal(centered.y + (node.y + node.height / 2) * centered.zoom, 300);
    assert.equal(centerCanvas(node, 900, 600, centered, true), centered);
    assert(centerCanvas(node, 300, 450, camera).zoom * node.width <= 300);
    const pair = centerCanvas(nodes.a, 1150, 620, camera, true, nodes.root);
    assert(pair.x >= 0 && pair.x + (nodes.a.x + nodes.a.width) * pair.zoom <= 1150);
    assert.deepEqual(centerCanvas(nodes.a, 480, 360, camera, true, nodes.root),
      centerCanvas(nodes.a, 480, 360, camera, true));
    const grid = arrangeCanvas(layout, team.map(session => ({ ...session, parentId: undefined })), team);
    assert(grid.nodes.root.x > grid.nodes.a.x && grid.nodes.b.y > grid.nodes.a.y);
  });
}

test('Minimapa: projeção, navegação preservando zoom e persistência de visibilidade', () => {
  const storage = new Map();
  global.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  try {
    assert.equal(minimapModel.readMinimapVisible(), true);
    assert.equal(minimapModel.writeMinimapVisible(false), true);
    assert.equal(minimapModel.readMinimapVisible(), false);
    assert.equal(minimapModel.writeMinimapVisible(true), true);
    assert.equal(minimapModel.readMinimapVisible(), true);
  } finally { delete global.localStorage; }
  assert.equal(minimapModel.readMinimapVisible(), true);

  assert.equal(minimapModel.viewportWorldRect({ x: 0, y: 0, zoom: 1 }, { width: 0, height: 600 }), undefined);
  assert.equal(minimapModel.computeMinimapProjection([]), undefined);

  const camera = { x: -400, y: 200, zoom: 0.5 };
  const viewport = { width: 1000, height: 600 };
  const vpWorld = minimapModel.viewportWorldRect(camera, viewport);
  assert.deepEqual(vpWorld, { x: 800, y: -400, width: 2000, height: 1200 });

  const cards = [
    { x: -1200, y: -800, width: 420, height: 285 },
    { x: 3400, y: 1900, width: 420, height: 285 },
  ];
  const projection = minimapModel.computeMinimapProjection(cards, vpWorld, { width: 220, height: 140 });
  assert.ok(projection && projection.scale > 0);
  const mappedVp = minimapModel.worldRectToMinimap(vpWorld, projection);
  assert(mappedVp.x >= 0 && mappedVp.y >= 0 && mappedVp.x + mappedVp.width <= 220 && mappedVp.y + mappedVp.height <= 140);

  const tiny = minimapModel.worldRectToMinimap({ x: 0, y: 0, width: 10, height: 10 }, projection, { width: 5, height: 4 });
  assert(tiny.width >= 5 && tiny.height >= 4);

  const probe = { x: 142, y: 67 };
  const world = minimapModel.minimapPointToWorld(probe, projection);
  const roundtrip = minimapModel.worldPointToMinimap(world, projection);
  assert(Math.abs(roundtrip.x - probe.x) < 1e-6 && Math.abs(roundtrip.y - probe.y) < 1e-6);

  const jumped = minimapModel.cameraForMinimapPoint({ x: 1000, y: 500 }, viewport, camera);
  assert.equal(jumped.zoom, camera.zoom);
  assert.equal(jumped.x + 1000 * jumped.zoom, viewport.width / 2);
  assert.equal(jumped.y + 500 * jumped.zoom, viewport.height / 2);

  const dragged = minimapModel.cameraForMinimapDrag(camera, { x: 20, y: -10 }, projection);
  assert.equal(dragged.zoom, camera.zoom);
  assert(Math.abs(dragged.x - (camera.x - (20 / projection.scale) * camera.zoom)) < 1e-6);
  assert(Math.abs(dragged.y - (camera.y - (-10 / projection.scale) * camera.zoom)) < 1e-6);
});

for (const driver of Object.keys(registry)) {
  test(driver + ': minimapa renderiza áreas, cards, vínculos e respeita visibilidade e vista', () => {
    const parent = { id: 'p1', driver, name: 'Orquestrador ' + driver };
    const child = { id: 'c1', parentId: 'p1', driver, name: 'Subagente ' + driver };
    const base = {
      camera: { x: 24, y: 24, zoom: 0.8 },
      nodes: {
        p1: { x: 0, y: 0, width: 420, height: 285 },
        c1: { x: 520, y: 40, width: 420, height: 285 },
      },
    };
    const grouped = areas.createCanvasArea(base, 'area-1', ['p1'], { x: 0, y: 0 });
    const storage = new Map();
    global.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
    try {
      writeCanvasLayout('repo', 'ctx', 'all', grouped);
      writeCanvasLayout('repo', 'ctx', 'terminals', { camera: base.camera, nodes: { p1: base.nodes.p1 } });
      const render = (extra = {}) => renderToStaticMarkup(React.createElement(AgentCanvas, {
        project: 'repo', context: 'ctx', view: 'all', sessions: [parent, child], visible: [parent, child],
        hiddenIds: new Set(), groups: [], contexts: [], conversations: new Map(), attentionSessions: [],
        activity: { c1: { approvals: 1 } }, closing: [], revision: 0, loading: false,
        ...extra,
      }));

      const openHtml = render();
      assert.match(openHtml, /class="canvas-minimap"/);
      assert.match(openHtml, /aria-label="Minimapa"[^>]*aria-pressed="true"/);
      assert.match(openHtml, /data-minimap-area="area-1"[^>]*data-color="teal"/);
      assert.match(openHtml, /data-minimap-card="p1"[^>]*data-tone="running"/);
      assert.match(openHtml, /data-minimap-card="c1"[^>]*data-tone="approval"/);
      assert.match(openHtml, /class="canvas-minimap-link"/);

      const filteredHtml = render({ view: 'terminals', visible: [parent] });
      assert.match(filteredHtml, /class="canvas-minimap"/);
      assert.doesNotMatch(filteredHtml, /data-minimap-area=/);
      assert.match(filteredHtml, /data-minimap-card="p1"/);

      const emptyHtml = render({ view: 'terminals', visible: [], sessions: [] });
      assert.doesNotMatch(emptyHtml, /class="canvas-minimap"/);

      minimapModel.writeMinimapVisible(false);
      const hiddenHtml = render();
      assert.doesNotMatch(hiddenHtml, /class="canvas-minimap"/);
      assert.match(hiddenHtml, /aria-label="Minimapa"[^>]*aria-pressed="false"/);
    } finally { delete global.localStorage; }
  });
}

test('Formatação compacta e exata de tokens em pt-BR', () => {
  assert.equal(formatCompactTokens(undefined), '—');
  assert.equal(formatCompactTokens(850), '850');
  assert.equal(formatCompactTokens(12400), '12,4k');
  assert.equal(formatCompactTokens(142000), '142k');
  assert.equal(formatCompactTokens(1200000), '1,2M');
  assert.equal(formatExactTokens(142350), '142.350');
});

for (const driver of ['claude', 'codex', 'antigravity']) {
  test(`${driver} · canvasTokenSummary e canvasAreaTokenSummary agregam sem duplicar subagentes`, () => {
    const orch = { id: `orch-${driver}`, driver, mode: 'interactive', integrated: true };
    const subIncluded = { id: `sub-inc-${driver}`, parentId: orch.id, driver, mode: 'background-subagent' };
    const subOrphan = { id: `sub-orp-${driver}`, parentId: 'other-orch', driver, mode: 'background-subagent' };
    const solo = { id: `solo-${driver}`, driver, mode: 'interactive', integrated: true };

    const orchUsage = {
      total: 80000,
      totals: { input: 65000, output: 15000 },
      composition: {
        orchestrator: { total: 80000, totals: { input: 65000, output: 15000 } },
        subagents: {
          count: 1,
          runningCount: 1,
          total: 20000,
          items: [{ id: subIncluded.id, title: 'Sub', status: 'running', usage: { total: 20000 } }],
        },
        combined: { total: 100000, totals: { input: 80000, output: 20000 } },
      },
    };
    const subIncUsage = { total: 20000, breakdown: { input: 15000, output: 5000 } };
    const subOrpUsage = { total: 15000, totals: { input: 10000, output: 5000 } };
    const soloUsage = { current: 5000 };

    const summary = canvasTokenSummary(orchUsage);
    assert.equal(summary.total, 100000);
    assert.equal(summary.input, 80000);
    assert.equal(summary.output, 20000);
    assert.equal(summary.subagentsCount, 1);
    assert.equal(summary.subagentsRunning, 1);
    assert.equal(summary.inputShare, 80);
    assert.equal(summary.outputShare, 20);
    assert.equal(summary.hasUsage, true);
    assert.equal(canvasTokenSummary(undefined).hasUsage, false);

    const usageById = new Map([
      [orch.id, orchUsage],
      [subIncluded.id, subIncUsage],
      [subOrphan.id, subOrpUsage],
      [solo.id, soloUsage],
    ]);
    const areaTokens = canvasAreaTokenSummary([orch, subIncluded, subOrphan, solo], usageById);
    assert.equal(areaTokens.total, 120000);
    assert.equal(areaTokens.input, 90000);
    assert.equal(areaTokens.output, 25000);
    assert.equal(areaTokens.hasUsage, true);
  });
}
