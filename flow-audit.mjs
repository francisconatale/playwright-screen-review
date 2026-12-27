import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT_DIR = process.cwd();
const CONFIG_PATH = path.resolve(ROOT_DIR, 'tools', 'flow-audit', 'config.ts');
const RECORDER_PATH = path.resolve(ROOT_DIR, 'tools', 'flow-audit', 'recorder.ts').replace(/\\/g, '/');

function parseCliArgs(argv) {
  const opts = {
    specs: [],
    project: undefined,
    outputDir: undefined,
    noRun: false,
  };

  for (const arg of argv) {
    if (arg === '--no-run') {
      opts.noRun = true;
    } else if (arg.startsWith('--spec=')) {
      const raw = arg.slice('--spec='.length);
      for (const piece of raw.split(',')) {
        const trimmed = piece.trim();
        if (trimmed) opts.specs.push(trimmed);
      }
    } else if (arg.startsWith('--project=')) {
      opts.project = arg.slice('--project='.length).trim() || undefined;
    } else if (arg.startsWith('--output=')) {
      opts.outputDir = arg.slice('--output='.length).trim() || undefined;
    }
  }

  return opts;
}

function toPosixSpec(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  return path.posix.basename(normalized);
}

function groupSpecsByProject(specs, defaultProject, projectsBySpec = {}) {
  const groups = new Map();
  for (const spec of specs) {
    const posix = spec.replace(/\\/g, '/');
    const base = path.posix.basename(posix);
    const project = projectsBySpec[posix] ?? projectsBySpec[base] ?? defaultProject;
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project).push(posix);
  }
  return groups;
}

function slugifyDetail(line) {
  return String(line)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'step';
}

function extractLabelHint(line) {
  const nameMatch = line.match(/name:\s*(?:\/([^/]+)\/[a-z]*|['"]([^'"]+)['"])/);
  if (nameMatch) return (nameMatch[1] || nameMatch[2]).trim().slice(0, 40);
  const textMatch = line.match(/(?:getByLabel|getByText|getByPlaceholder)\(\s*(?:\/([^/]+)\/[a-z]*|['"]([^'"]+)['"])/);
  if (textMatch) return (textMatch[1] || textMatch[2]).trim().slice(0, 40);
  return '';
}

function autoInstrumentSpec(content, specRelPath) {
  const lines = content.split(/\r?\n/);
  const out = [];
  let filledFields = [];
  let injectedCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = line.match(/^\s*/)?.[0] ?? '';

    if (trimmed.includes('.fill(')) {
      const field = extractLabelHint(trimmed);
      if (field && !filledFields.includes(field)) filledFields.push(field);
      out.push(line);
      continue;
    }

    if (/^await\s+.+\.click\(/.test(trimmed)) {
      const target = extractLabelHint(trimmed) || 'boton';
      const detailParts = [];
      if (filledFields.length) detailParts.push(`fill-${filledFields.join('-')}`);
      detailParts.push(`click-${target}`);
      const detail = slugifyDetail(`${detailParts.join('-')}-${i + 1}`);
      if (filledFields.length) {
        out.push(`${indent}await recordFlowStep(page, 'auto:before-click', { detail: '${detail}' });`);
        injectedCount += 1;
      }
      filledFields = [];
      out.push(line);
      continue;
    }

    out.push(line);

    const expectMatch = trimmed.match(/^await\s+expect\(.*\)\.(toBeVisible|toBeHidden|toBeDisabled)\(.*\);\s*$/);
    if (expectMatch) {
      const hint = extractLabelHint(trimmed);
      const stateKind = expectMatch[1].replace(/^toBe/, '').toLowerCase();
      const detail = slugifyDetail(`${hint || stateKind}-${stateKind}-${i + 1}`);
      out.push(`${indent}await recordFlowStep(page, 'auto:state', { detail: '${detail}' });`);
      injectedCount += 1;
    }
  }

  if (injectedCount === 0) return { content, injectedCount: 0 };
  const importLine = `import { recordFlowStep } from '${RECORDER_PATH}';`;
  return { content: `${importLine}\n${out.join('\n')}`, injectedCount };
}

function prepareInstrumentedTests({ outputDir, specs = [], globalSetup }) {
  const instrumentedRoot = path.join(outputDir, '.instrumented');
  const srcTestsDir = path.resolve(ROOT_DIR, 'tests');
  const dstTestsDir = path.join(instrumentedRoot, 'tests');

  fs.rmSync(instrumentedRoot, { recursive: true, force: true });
  fs.cpSync(srcTestsDir, dstTestsDir, { recursive: true });

  for (const spec of specs) {
    const relFromTests = spec.replace(/\\/g, '/').replace(/^tests\//, '');
    const targetPath = path.join(dstTestsDir, relFromTests);
    if (!fs.existsSync(targetPath)) continue;

    const raw = fs.readFileSync(targetPath, 'utf8');
    if (raw.includes('recordFlowStep')) continue;

    const { content, injectedCount } = autoInstrumentSpec(raw, relFromTests);
    if (injectedCount > 0) {
      fs.writeFileSync(targetPath, content, 'utf8');
      console.log(`[flow-audit] Auto-inyectados ${injectedCount} puntos en ${relFromTests}`);
    }
  }

  const baseConfigPath = path.resolve(ROOT_DIR, 'playwright.config.ts').replace(/\\/g, '/');
  const dstTestsPosix = dstTestsDir.replace(/\\/g, '/');
  const globalSetupLine = globalSetup
    ? `\n  globalSetup: '${path.resolve(ROOT_DIR, globalSetup).replace(/\\/g, '/')}',`
    : `\n  globalSetup: baseConfig.globalSetup ? '${path.resolve(ROOT_DIR, 'tests', 'setup', 'global-setup.ts').replace(/\\/g, '/')}' : undefined,`;
  const tempConfigPath = path.join(instrumentedRoot, 'playwright.config.ts');
  const tempConfigSource = `import baseConfig from '${baseConfigPath}';\nexport default {\n  ...baseConfig,${globalSetupLine}\n  testDir: '${dstTestsPosix}',\n};\n`;
  fs.writeFileSync(tempConfigPath, tempConfigSource, 'utf8');

  return { instrumentedRoot, tempConfigPath };
}

function runPlaywright({ specs, defaultProject, projectsBySpec, outputDir, configPath }) {
  const playwrightCli = require.resolve('@playwright/test/cli');
  const groups = groupSpecsByProject(specs, defaultProject, projectsBySpec);
  let exitCode = 0;

  for (const [project, groupSpecs] of groups.entries()) {
    const args = [
      playwrightCli,
      'test',
      ...(configPath ? [`--config=${configPath}`] : []),
      ...groupSpecs,
      `--project=${project}`,
      '--reporter=list,./tools/flow-audit/reporter.ts',
    ];

    console.log(`\n[flow-audit] Ejecutando Playwright (${project}): ${groupSpecs.join(', ')}`);
    const result = spawnSync(process.execPath, args, {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: {
        ...process.env,
        FLOW_AUDIT: '1',
        FLOW_AUDIT_OUTPUT_DIR: outputDir,
      },
    });

    if (result.error) {
      console.error('[flow-audit] Error al lanzar Playwright:', result.error);
      exitCode = 1;
      continue;
    }

    if (typeof result.status === 'number' && result.status !== 0) {
      exitCode = result.status;
    } else if (result.signal) {
      exitCode = 1;
    }
  }

  return exitCode;
}

function readJsonLines(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const records = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Ignora líneas corruptas si un worker murió a mitad de escritura.
    }
  }
  return records;
}

function buildGraph({ outputDir, config, project }) {
  const runsDir = path.join(outputDir, '.runs');
  const resultsFile = path.join(runsDir, 'results.json');
  const reportedTests = new Map();

  if (fs.existsSync(resultsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
      for (const item of parsed?.tests ?? []) {
        reportedTests.set(item.testId, item);
      }
    } catch {
      console.warn('[flow-audit] No se pudo leer results.json; se usaran estados desconocidos.');
    }
  }

  const stepsByTestId = new Map();
  if (fs.existsSync(runsDir)) {
    for (const entry of fs.readdirSync(runsDir)) {
      if (!entry.endsWith('.jsonl')) continue;
      const records = readJsonLines(path.join(runsDir, entry));
      for (const rec of records) {
        if (rec?.type !== 'step' || !rec.testId) continue;
        if (!stepsByTestId.has(rec.testId)) stepsByTestId.set(rec.testId, []);
        stepsByTestId.get(rec.testId).push(rec);
      }
    }
  }

  const allTestIds = new Set([...reportedTests.keys(), ...stepsByTestId.keys()]);
  const nodes = {};
  const edgeMap = new Map();
  const flows = [];
  let totalSteps = 0;
  let reusedSteps = 0;

  for (const testId of allTestIds) {
    const report = reportedTests.get(testId);
    const rawSteps = (stepsByTestId.get(testId) ?? []).sort((a, b) =>
      String(a.timestamp).localeCompare(String(b.timestamp))
    );
    const firstStep = rawSteps[0];
    const specFile = (report?.specFile ?? firstStep?.specFile ?? 'unknown.spec.ts').replace(
      /\\/g,
      '/'
    );
    const spec = toPosixSpec(specFile);

    const steps = rawSteps.map((s, idx) => {
      totalSteps += 1;
      if (s.reused) reusedSteps += 1;

      if (!nodes[s.stateId]) {
        nodes[s.stateId] = {
          stateId: s.stateId,
          label: s.label,
          route: s.route,
          mark: s.mark,
          hits: 0,
          images: {},
          specs: [],
        };
      }

      const node = nodes[s.stateId];
      node.hits += 1;
      if (!node.route && s.route) node.route = s.route;
      if (!node.specs.includes(spec)) node.specs.push(spec);
      for (const [vp, relImg] of Object.entries(s.images ?? {})) {
        const absImg = path.join(outputDir, relImg);
        if (fs.existsSync(absImg)) {
          node.images[vp] = relImg.replace(/\\/g, '/');
        }
      }

      if (idx > 0) {
        const prevStateId = rawSteps[idx - 1].stateId;
        const edgeKey = `${prevStateId}__->___${s.stateId}`;
        if (!edgeMap.has(edgeKey)) {
          edgeMap.set(edgeKey, { from: prevStateId, to: s.stateId, hits: 0 });
        }
        edgeMap.get(edgeKey).hits += 1;
      }

      return {
        index: idx + 1,
        mark: s.mark,
        stateId: s.stateId,
        label: s.label,
        route: s.route,
        line: s.line ?? null,
        sourceFile: s.sourceFile ?? spec,
        sourceRef: s.sourceRef ?? spec,
        reused: Boolean(s.reused),
        timestamp: s.timestamp,
      };
    });

    flows.push({
      testId,
      spec,
      specFile,
      title: report?.title ?? firstStep?.title ?? 'Sin titulo',
      project: report?.project || firstStep?.project || project,
      status: report?.status ?? 'unknown',
      duration: report?.duration ?? 0,
      error: report?.error ?? null,
      line: report?.line ?? null,
      steps,
    });
  }

  flows.sort((a, b) => {
    const bySpec = a.spec.localeCompare(b.spec);
    if (bySpec !== 0) return bySpec;
    return (a.line ?? 0) - (b.line ?? 0) || a.title.localeCompare(b.title);
  });

  const specs = Array.from(new Set(flows.map((f) => f.spec))).sort();
  const edges = Array.from(edgeMap.values()).sort((a, b) => b.hits - a.hits);

  const summary = {
    totalFlows: flows.length,
    passed: flows.filter((f) => f.status === 'passed').length,
    failed: flows.filter((f) => f.status === 'failed' || f.status === 'timedOut').length,
    skipped: flows.filter((f) => f.status === 'skipped').length,
    uniqueNodes: Object.keys(nodes).length,
    totalSteps,
    reusedSteps,
    newCaptures: totalSteps - reusedSteps,
  };

  return {
    generatedAt: new Date().toISOString(),
    project,
    specs,
    viewports: config.viewports,
    summary,
    flows,
    nodes,
    edges,
  };
}

function generateHtml(graph) {
  const safeJson = JSON.stringify(graph).replace(/<\//g, '<\\/');
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Flow Audit</title>
  <style>
    :root {
      --bg: #0b1020;
      --surface: #131a2e;
      --surface-2: #1b243f;
      --border: #2a3556;
      --text: #eef2ff;
      --muted: #9aa7c7;
      --accent: #60a5fa;
      --green: #34d399;
      --red: #f87171;
      --amber: #fbbf24;
      --violet: #a78bfa;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.4;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(11, 16, 32, 0.92);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      padding: 14px 24px;
    }
    .header-top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 800;
      letter-spacing: -0.02em;
    }
    .brand p {
      margin: 2px 0 0;
      font-size: 12px;
      color: var(--muted);
    }
    .stats {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 6px 10px;
      font-size: 12px;
    }
    .stat b { color: var(--text); margin-right: 4px; }
    .stat span { color: var(--muted); }
    .stat.ok b { color: var(--green); }
    .stat.bad b { color: var(--red); }
    .toolbar {
      margin-top: 12px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }
    .seg {
      display: inline-flex;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 3px;
      gap: 2px;
    }
    .seg button {
      border: 0;
      background: transparent;
      color: var(--muted);
      padding: 6px 11px;
      border-radius: 7px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .seg button.active {
      background: var(--accent);
      color: #081121;
    }
    .search {
      flex: 1;
      min-width: 220px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      color: var(--text);
      padding: 8px 12px;
      font-size: 13px;
    }
    .search::placeholder { color: var(--muted); }
    main {
      padding: 20px 24px 64px;
      max-width: 1700px;
      margin: 0 auto;
    }
    .spec-group {
      border: 1px solid var(--border);
      border-radius: 14px;
      background: var(--surface);
      margin-bottom: 18px;
      overflow: hidden;
    }
    .spec-header {
      width: 100%;
      border: 0;
      background: var(--surface-2);
      color: var(--text);
      padding: 12px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      cursor: pointer;
      text-align: left;
    }
    .spec-title {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 14px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .spec-meta {
      font-size: 12px;
      color: var(--muted);
      display: flex;
      gap: 10px;
    }
    .spec-body {
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .spec-group.collapsed .spec-body { display: none; }
    .flow {
      border: 1px solid var(--border);
      border-radius: 12px;
      background: #0f1629;
      padding: 12px;
    }
    .flow-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
    }
    .flow-title {
      font-size: 14px;
      font-weight: 700;
    }
    .badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .badge {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      color: var(--muted);
      background: var(--surface);
    }
    .badge.passed { color: var(--green); border-color: rgba(52,211,153,.35); background: rgba(52,211,153,.1); }
    .badge.failed, .badge.timedOut { color: var(--red); border-color: rgba(248,113,113,.35); background: rgba(248,113,113,.1); }
    .badge.skipped, .badge.unknown { color: var(--amber); border-color: rgba(251,191,36,.35); background: rgba(251,191,36,.1); }
    .badge.new { color: var(--accent); border-color: rgba(96,165,250,.35); background: rgba(96,165,250,.1); }
    .badge.reused { color: var(--violet); border-color: rgba(167,139,250,.35); background: rgba(167,139,250,.1); }
    .error-box {
      margin-bottom: 10px;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid rgba(248,113,113,.4);
      background: rgba(248,113,113,.08);
      color: #fecaca;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      overflow-x: auto;
    }
    .strip {
      display: flex;
      align-items: stretch;
      gap: 8px;
      overflow-x: auto;
      padding-bottom: 6px;
    }
    .arrow {
      display: flex;
      align-items: center;
      color: var(--muted);
      font-size: 18px;
      flex: 0 0 auto;
      padding: 0 2px;
    }
    .card {
      flex: 0 0 270px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .card.mobile-card { flex-basis: 195px; }
    .card.tablet-card { flex-basis: 230px; }
    .thumb-wrap {
      background: #060913;
      border-bottom: 1px solid var(--border);
      height: 165px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: zoom-in;
      overflow: hidden;
    }
    .card.mobile-card .thumb-wrap, .card.tablet-card .thumb-wrap { height: 240px; }
    .thumb-wrap img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }
    .missing {
      color: var(--muted);
      font-size: 11px;
      padding: 12px;
      text-align: center;
    }
    .card-body {
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
    }
    .card-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .step-num {
      font-weight: 800;
      color: var(--accent);
      font-size: 11px;
    }
    .card-label {
      font-weight: 700;
      color: var(--text);
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      color: var(--muted);
      word-break: break-all;
    }
    .nodes-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 14px;
    }
    .node-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
    }
    .empty {
      padding: 36px;
      text-align: center;
      color: var(--muted);
      border: 1px dashed var(--border);
      border-radius: 12px;
    }
    .lightbox {
      position: fixed;
      inset: 0;
      z-index: 50;
      background: rgba(4, 7, 15, 0.92);
      display: none;
      flex-direction: column;
      padding: 16px;
    }
    .lightbox.open { display: flex; }
    .lb-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }
    .lb-title { font-size: 14px; font-weight: 700; }
    .lb-body {
      flex: 1;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      padding: 12px 44px;
    }
    .lb-body img {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #000;
    }
    .lb-nav {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      width: 36px;
      height: 52px;
      border-radius: 10px;
      font-size: 20px;
      cursor: pointer;
    }
    .lb-nav.prev { left: 0; }
    .lb-nav.next { right: 0; }
    .lb-foot {
      padding-top: 10px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
    }
    .btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      padding: 6px 10px;
      border-radius: 8px;
      font-size: 12px;
      cursor: pointer;
      text-decoration: none;
    }
    .btn:hover { border-color: var(--accent); }
  </style>
</head>
<body>
  <header>
    <div class="header-top">
      <div class="brand">
        <h1>Flow Audit</h1>
        <p id="meta-line"></p>
      </div>
      <div class="stats" id="stats"></div>
    </div>
    <div class="toolbar">
      <div class="seg" id="view-tabs">
        <button data-view="flows" class="active">Por flujo</button>
        <button data-view="nodes">Nodos unicos</button>
      </div>
      <div class="seg" id="vp-tabs"></div>
      <div class="seg" id="status-tabs">
        <button data-status="all" class="active">Todos</button>
        <button data-status="failed">Fallidos</button>
        <button data-status="passed">Pasados</button>
      </div>
      <input class="search" id="search" type="search" placeholder="Buscar flujo, spec, stateId o ruta..." />
    </div>
  </header>
  <main id="app"></main>

  <div class="lightbox" id="lightbox">
    <div class="lb-head">
      <div>
        <div class="lb-title" id="lb-title"></div>
        <div class="mono" id="lb-subtitle"></div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <div class="seg" id="lb-vp-tabs"></div>
        <a class="btn" id="lb-raw" target="_blank" rel="noopener">Abrir PNG</a>
        <button class="btn" id="lb-close">Cerrar (Esc)</button>
      </div>
    </div>
    <div class="lb-body">
      <button class="lb-nav prev" id="lb-prev" aria-label="Anterior">&#8249;</button>
      <img id="lb-img" alt="Captura" />
      <button class="lb-nav next" id="lb-next" aria-label="Siguiente">&#8250;</button>
    </div>
    <div class="lb-foot" id="lb-foot"></div>
  </div>

  <script>
    const GRAPH = ${safeJson};
    const vpNames = Object.keys(GRAPH.viewports || { pc: {}, tablet: {}, mobile: {} });
    const state = {
      view: 'flows',
      vp: vpNames[0] || 'pc',
      status: 'all',
      query: '',
      collapsed: {},
      lb: null,
    };

    const el = (tag, attrs = {}, children = []) => {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
      for (const c of Array.isArray(children) ? children : [children]) {
        if (c === null || c === undefined || c === false) continue;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      }
      return node;
    };

    const vpLabel = (vp) => {
      const size = GRAPH.viewports?.[vp];
      const name = vp === 'pc' ? 'PC' : vp === 'tablet' ? 'Tablet' : vp === 'mobile' ? 'Mobile' : vp;
      return size ? name + ' (' + size.width + 'x' + size.height + ')' : name;
    };

    function formatDuration(ms) {
      if (!ms) return '0s';
      return (ms / 1000).toFixed(1) + 's';
    }

    function renderHeader() {
      const s = GRAPH.summary;
      document.getElementById('meta-line').textContent =
        'Generado: ' + new Date(GRAPH.generatedAt).toLocaleString('es-AR') +
        ' · Proyecto: ' + GRAPH.project +
        ' · Specs: ' + GRAPH.specs.join(', ');

      const statsEl = document.getElementById('stats');
      statsEl.replaceChildren(
        el('div', { class: 'stat' }, [el('b', { text: String(s.totalFlows) }), el('span', { text: 'flujos' })]),
        el('div', { class: 'stat ok' }, [el('b', { text: String(s.passed) }), el('span', { text: 'ok' })]),
        el('div', { class: 'stat bad' }, [el('b', { text: String(s.failed) }), el('span', { text: 'fail' })]),
        el('div', { class: 'stat' }, [el('b', { text: String(s.uniqueNodes) }), el('span', { text: 'nodos unicos' })]),
        el('div', { class: 'stat' }, [el('b', { text: String(s.newCaptures) }), el('span', { text: 'nuevas' })]),
        el('div', { class: 'stat' }, [el('b', { text: String(s.reusedSteps) }), el('span', { text: 'reusadas' })]),
      );

      const vpTabs = document.getElementById('vp-tabs');
      vpTabs.replaceChildren(
        ...vpNames.map((vp) =>
          el('button', {
            class: state.vp === vp ? 'active' : '',
            text: vpLabel(vp),
            onclick: () => {
              state.vp = vp;
              render();
            },
          })
        )
      );
    }

    function buildThumb(nodeData, vp, onClick) {
      const src = nodeData?.images?.[vp];
      const wrap = el('div', { class: 'thumb-wrap', onclick: onClick });
      if (src) {
        wrap.appendChild(el('img', { src, alt: nodeData.label || nodeData.stateId, loading: 'lazy' }));
      } else {
        wrap.appendChild(el('div', { class: 'missing', text: 'Sin captura en ' + vp }));
      }
      return wrap;
    }

    function openLightbox(items, index, title) {
      state.lb = { items, index, title, vp: state.vp };
      renderLightbox();
    }

    function renderLightbox() {
      const lbEl = document.getElementById('lightbox');
      if (!state.lb) {
        lbEl.classList.remove('open');
        return;
      }
      lbEl.classList.add('open');
      const { items, index, title, vp } = state.lb;
      const item = items[index];
      const nodeData = GRAPH.nodes[item.stateId] || {};
      const src = nodeData.images?.[vp] || '';

      document.getElementById('lb-title').textContent =
        title + ' · ' + (item.label || item.stateId) + ' (' + (index + 1) + '/' + items.length + ')';
      document.getElementById('lb-subtitle').textContent =
        item.stateId + ' · ' + (item.route || '') + (item.sourceRef ? ' · ' + item.sourceRef : '');

      const img = document.getElementById('lb-img');
      img.src = src;
      img.alt = item.label || item.stateId;
      const raw = document.getElementById('lb-raw');
      raw.href = src || '#';
      raw.style.display = src ? 'inline-block' : 'none';

      const vpTabs = document.getElementById('lb-vp-tabs');
      vpTabs.replaceChildren(
        ...vpNames.map((v) =>
          el('button', {
            class: vp === v ? 'active' : '',
            text: v.toUpperCase(),
            onclick: () => {
              state.lb.vp = v;
              renderLightbox();
            },
          })
        )
      );

      document.getElementById('lb-foot').textContent =
        'Marca: ' + (item.mark || '-') +
        ' · Hits nodo: ' + (nodeData.hits ?? 0) +
        (item.reused !== undefined ? ' · ' + (item.reused ? 'REUSADO' : 'NUEVO') : '') +
        ' · Atajos: ←/→ cambiar paso, 1/2/3 viewport, Esc cerrar';
    }

    function matchesQuery(flow) {
      if (!state.query) return true;
      const q = state.query.toLowerCase();
      if (flow.title.toLowerCase().includes(q)) return true;
      if (flow.spec.toLowerCase().includes(q)) return true;
      return flow.steps.some(
        (st) =>
          st.stateId.toLowerCase().includes(q) ||
          st.label.toLowerCase().includes(q) ||
          st.route.toLowerCase().includes(q) ||
          st.sourceRef.toLowerCase().includes(q)
      );
    }

    function renderFlows(root) {
      const filtered = GRAPH.flows.filter((f) => {
        if (state.status === 'failed' && f.status !== 'failed' && f.status !== 'timedOut') return false;
        if (state.status === 'passed' && f.status !== 'passed') return false;
        return matchesQuery(f);
      });

      if (!filtered.length) {
        root.appendChild(el('div', { class: 'empty', text: 'No hay flujos que coincidan con el filtro.' }));
        return;
      }

      const bySpec = new Map();
      for (const f of filtered) {
        if (!bySpec.has(f.spec)) bySpec.set(f.spec, []);
        bySpec.get(f.spec).push(f);
      }

      const vpCardClass = state.vp === 'mobile' ? ' mobile-card' : state.vp === 'tablet' ? ' tablet-card' : '';

      for (const [spec, flows] of bySpec.entries()) {
        const passed = flows.filter((f) => f.status === 'passed').length;
        const failed = flows.filter((f) => f.status === 'failed' || f.status === 'timedOut').length;
        const collapsed = Boolean(state.collapsed[spec]);

        const body = el('div', { class: 'spec-body' });
        for (const flow of flows) {
          const strip = el('div', { class: 'strip' });
          if (!flow.steps.length) {
            strip.appendChild(el('div', { class: 'missing', text: 'Sin pasos capturados en este flujo.' }));
          } else {
            flow.steps.forEach((step, idx) => {
              if (idx > 0) strip.appendChild(el('div', { class: 'arrow', text: '→' }));
              const nodeData = GRAPH.nodes[step.stateId] || {};
              strip.appendChild(
                el('div', { class: 'card' + vpCardClass }, [
                  buildThumb(nodeData, state.vp, () => openLightbox(flow.steps, idx, flow.title)),
                  el('div', { class: 'card-body' }, [
                    el('div', { class: 'card-top' }, [
                      el('span', { class: 'step-num', text: '#' + step.index }),
                      el('div', { class: 'badges' }, [
                        el('span', {
                          class: 'badge ' + (step.reused ? 'reused' : 'new'),
                          text: step.reused ? 'REUSADO' : 'NUEVO',
                        }),
                        el('span', { class: 'badge', text: '×' + (nodeData.hits ?? 1) }),
                      ]),
                    ]),
                    el('div', { class: 'card-label', text: step.label }),
                    el('div', { class: 'mono', text: step.stateId }),
                    el('div', { class: 'mono', text: step.route || '-' }),
                    el('div', { class: 'mono', text: 'Linea: ' + step.sourceRef }),
                  ]),
                ])
              );
            });
          }

          body.appendChild(
            el('article', { class: 'flow' }, [
              el('div', { class: 'flow-head' }, [
                el('div', { class: 'flow-title', text: flow.title }),
                el('div', { class: 'badges' }, [
                  el('span', { class: 'badge ' + flow.status, text: flow.status.toUpperCase() }),
                  el('span', { class: 'badge', text: flow.project }),
                  el('span', { class: 'badge', text: formatDuration(flow.duration) }),
                  el('span', { class: 'badge', text: flow.steps.length + ' pasos' }),
                ]),
              ]),
              flow.error ? el('div', { class: 'error-box', text: flow.error }) : null,
              strip,
            ])
          );
        }

        const section = el('section', { class: 'spec-group' + (collapsed ? ' collapsed' : '') }, [
          el(
            'button',
            {
              class: 'spec-header',
              onclick: () => {
                state.collapsed[spec] = !state.collapsed[spec];
                render();
              },
            },
            [
              el('span', { class: 'spec-title', text: (collapsed ? '▸ ' : '▾ ') + spec }),
              el('span', { class: 'spec-meta' }, [
                el('span', { text: flows.length + ' flujos' }),
                el('span', { text: passed + ' ok' }),
                failed ? el('span', { style: 'color:var(--red)', text: failed + ' fail' }) : null,
              ]),
            ]
          ),
          body,
        ]);

        root.appendChild(section);
      }
    }

    function renderNodes(root) {
      const q = state.query.toLowerCase();
      const nodes = Object.values(GRAPH.nodes)
        .filter((n) => {
          if (!q) return true;
          return (
            n.stateId.toLowerCase().includes(q) ||
            n.label.toLowerCase().includes(q) ||
            (n.route || '').toLowerCase().includes(q) ||
            (n.specs || []).some((sp) => sp.toLowerCase().includes(q))
          );
        })
        .sort((a, b) => b.hits - a.hits || a.stateId.localeCompare(b.stateId));

      if (!nodes.length) {
        root.appendChild(el('div', { class: 'empty', text: 'No hay nodos capturados.' }));
        return;
      }

      const grid = el('div', { class: 'nodes-grid' });
      const items = nodes.map((n) => ({
        stateId: n.stateId,
        label: n.label,
        route: n.route,
        mark: n.mark,
        sourceRef: (n.specs || []).join(', '),
      }));

      nodes.forEach((n, idx) => {
        grid.appendChild(
          el('div', { class: 'node-card' }, [
            buildThumb(n, state.vp, () => openLightbox(items, idx, 'Nodos unicos')),
            el('div', { class: 'card-body' }, [
              el('div', { class: 'card-top' }, [
                el('span', { class: 'card-label', text: n.label }),
                el('span', { class: 'badge', text: '×' + n.hits }),
              ]),
              el('div', { class: 'mono', text: n.stateId }),
              el('div', { class: 'mono', text: n.route || '-' }),
              el('div', { class: 'mono', text: (n.specs || []).join(', ') }),
            ]),
          ])
        );
      });

      root.appendChild(grid);
    }

    function render() {
      renderHeader();
      const root = document.getElementById('app');
      root.replaceChildren();
      if (state.view === 'flows') renderFlows(root);
      else renderNodes(root);
    }

    document.querySelectorAll('#view-tabs button').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#view-tabs button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.view = btn.dataset.view;
        render();
      });
    });

    document.querySelectorAll('#status-tabs button').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#status-tabs button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.status = btn.dataset.status;
        render();
      });
    });

    document.getElementById('search').addEventListener('input', (e) => {
      state.query = e.target.value.trim();
      render();
    });

    document.getElementById('lb-close').addEventListener('click', () => {
      state.lb = null;
      renderLightbox();
    });
    document.getElementById('lb-prev').addEventListener('click', () => {
      if (!state.lb) return;
      state.lb.index = (state.lb.index - 1 + state.lb.items.length) % state.lb.items.length;
      renderLightbox();
    });
    document.getElementById('lb-next').addEventListener('click', () => {
      if (!state.lb) return;
      state.lb.index = (state.lb.index + 1) % state.lb.items.length;
      renderLightbox();
    });

    window.addEventListener('keydown', (e) => {
      if (!state.lb) return;
      if (e.key === 'Escape') {
        state.lb = null;
        renderLightbox();
      } else if (e.key === 'ArrowLeft') {
        state.lb.index = (state.lb.index - 1 + state.lb.items.length) % state.lb.items.length;
        renderLightbox();
      } else if (e.key === 'ArrowRight') {
        state.lb.index = (state.lb.index + 1) % state.lb.items.length;
        renderLightbox();
      } else if (['1', '2', '3'].includes(e.key)) {
        const vp = vpNames[Number(e.key) - 1];
        if (vp) {
          state.lb.vp = vp;
          renderLightbox();
        }
      }
    });

    render();
  </script>
</body>
</html>
`;
}

function generatePromptMarkdown(graph, title = 'Flow Audit') {
  const lines = [
    `# Auditoría Visual de Flujos (${title})`,
    '',
    `- **Generado:** ${graph.generatedAt ?? new Date().toISOString()}`,
    `- **Proyecto / Rol por defecto:** ${graph.project ?? 'desconocido'}`,
    `- **Resumen:** ${graph.summary.totalFlows} flujos (${graph.summary.passed} ok, ${graph.summary.failed} fail), ${graph.summary.uniqueNodes} nodos únicos, ${graph.summary.newCaptures} capturas nuevas.`,
    '- **Criterio:** Adjuntar o pegar `criterio.md` junto a este prompt.',
    '',
    '---',
    '',
  ];

  const bySpec = new Map();
  for (const flow of graph.flows ?? []) {
    if (!flow.steps?.length) continue;
    const key = flow.spec ?? 'unknown.spec.ts';
    if (!bySpec.has(key)) bySpec.set(key, []);
    bySpec.get(key).push(flow);
  }

  if (bySpec.size === 0) {
    lines.push('No se registraron flujos con capturas en esta corrida.');
    return lines.join('\n');
  }

  for (const [spec, flows] of bySpec.entries()) {
    lines.push(`## Spec: \`${spec}\``);
    lines.push('');

    for (const flow of flows) {
      lines.push(`### Flujo: ${flow.title}`);
      lines.push(`- **Rol / Project:** \`${flow.project ?? graph.project ?? 'unknown'}\``);
      lines.push(`- **Estado E2E:** \`${flow.status ?? 'unknown'}\``);
      lines.push('');
      lines.push('#### Secuencia de capturas');
      for (const step of flow.steps) {
        const node = graph.nodes?.[step.stateId];
        const route = step.route || node?.route || '/';
        const label = step.label || node?.label || step.stateId;
        const origin = step.line ? ` (\`${step.line}\`)` : '';
        lines.push(`${step.index}. **${label}** — ruta \`${route}\`${origin}`);
        const imgs = node?.images ?? step.images ?? {};
        for (const [vp, relPath] of Object.entries(imgs)) {
          lines.push(`   - ${vp}: \`${relPath}\``);
        }
      }
      lines.push('');
    }
  }

  lines.push('---');
  lines.push('');
  lines.push('## Qué evaluar');
  lines.push('- Coherencia y claridad en las transiciones entre paso y paso.');
  lines.push('- Jerarquía visual, textos, feedback y estados vacíos/deshabilitados.');
  lines.push('- Problemas de layout, overflow o recortes en `pc`, `tablet` y `mobile`.');
  lines.push('');

  return lines.join('\n');
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const configMod = await import(pathToFileURL(CONFIG_PATH).href);
  const config = configMod.default ?? configMod;

  const specs = opts.specs.length ? opts.specs : config.specs;
  const project = opts.project ?? config.project;
  const rawOutputDir = opts.outputDir ?? config.outputDir ?? 'flow-audit-output';
  const outputDir = path.isAbsolute(rawOutputDir)
    ? rawOutputDir
    : path.resolve(ROOT_DIR, rawOutputDir);

  if (!opts.noRun) {
    fs.rmSync(outputDir, { recursive: true, force: true });
    fs.mkdirSync(outputDir, { recursive: true });
  }

  let exitCode = 0;
  let instrumentedRoot;
  try {
    if (!opts.noRun) {
      const prepared = prepareInstrumentedTests({
        outputDir,
        specs,
        globalSetup: config.globalSetup,
      });
      instrumentedRoot = prepared.instrumentedRoot;
      exitCode = runPlaywright({
        specs,
        defaultProject: project,
        projectsBySpec: opts.project ? {} : config.projectsBySpec,
        outputDir,
        configPath: prepared.tempConfigPath,
      });
    }
  } finally {
    if (instrumentedRoot) {
      fs.rmSync(instrumentedRoot, { recursive: true, force: true });
    }
    const graph = buildGraph({ outputDir, config, project });
    fs.mkdirSync(outputDir, { recursive: true });
    const graphPath = path.join(outputDir, 'graph.json');
    const htmlPath = path.join(outputDir, 'index.html');
    const promptPath = path.join(outputDir, 'prompt.md');
    fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2), 'utf8');
    fs.writeFileSync(htmlPath, generateHtml(graph), 'utf8');
    fs.writeFileSync(promptPath, generatePromptMarkdown(graph, config.title), 'utf8');
    console.log(
      `\n[flow-audit] Reporte generado: ${htmlPath}\n` +
        `[flow-audit] Grafo: ${graphPath}\n` +
        `[flow-audit] Prompt: ${promptPath}\n` +
        `[flow-audit] Resumen: ${graph.summary.totalFlows} flujos (${graph.summary.passed} ok, ${graph.summary.failed} fail), ` +
        `${graph.summary.uniqueNodes} nodos unicos, ${graph.summary.newCaptures} capturas nuevas, ${graph.summary.reusedSteps} reusadas.`
    );
  }

  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error('[flow-audit] Error fatal:', err);
  process.exitCode = 1;
});
