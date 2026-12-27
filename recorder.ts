import fs from 'node:fs';
import path from 'node:path';
import { test, type Page } from '@playwright/test';
import config, { type MarkContext, type ViewportName } from './config';

export interface CallerLocation {
  file: string;
  spec: string;
  line: number;
  column: number;
  sourceRef: string;
}

export interface FlowStepRecord {
  type: 'step';
  testId: string;
  spec: string;
  specFile: string;
  title: string;
  titlePath: string[];
  project: string;
  mark: string;
  stateId: string;
  label: string;
  route: string;
  line: number | null;
  sourceFile: string;
  sourceRef: string;
  reused: boolean;
  images: Partial<Record<ViewportName, string>>;
  timestamp: string;
}

export interface RecordFlowStepOptions {
  caller?: CallerLocation;
  detail?: string;
  label?: string;
  stateId?: string;
  meta?: Record<string, string | number | boolean | undefined>;
}

export function isFlowAuditEnabled(): boolean {
  return process.env.FLOW_AUDIT === '1';
}

export function getOutputDir(): string {
  const configured = process.env.FLOW_AUDIT_OUTPUT_DIR || config.outputDir || 'flow-audit-output';
  return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
}

export function sanitizeStateId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  return cleaned || 'state';
}

export function toPosixRelative(filePath: string): string {
  const normalized = filePath.replace(/^file:\/\/\/?/i, '');
  const resolved = path.isAbsolute(normalized) ? path.normalize(normalized) : path.resolve(normalized);
  const rel = path.relative(process.cwd(), resolved);
  return (rel && !rel.startsWith('..') ? rel : resolved).replace(/\\/g, '/');
}

export function toSpecName(filePath: string): string {
  return path.posix.basename(toPosixRelative(filePath));
}

function parseStackLocation(stackLine: string): { filePath: string; line: number; column: number } | null {
  const trimmed = stackLine.trim();
  const match =
    trimmed.match(/^at\s+(?:.+?\s+\()?(.+?):(\d+):(\d+)\)?$/) ??
    trimmed.match(/^at\s+(.+?):(\d+):(\d+)$/);
  if (!match) return null;

  let rawPath = match[1].trim();
  if (rawPath.startsWith('file:///')) {
    rawPath = decodeURIComponent(rawPath.slice('file:///'.length));
    // En POSIX conserva el slash inicial; en Windows el path ya empieza con C:/
    if (!/^[a-zA-Z]:/.test(rawPath)) {
      rawPath = `/${rawPath}`;
    }
  } else if (rawPath.startsWith('file://')) {
    rawPath = decodeURIComponent(rawPath.slice('file://'.length));
  }

  return {
    filePath: rawPath,
    line: Number(match[2]),
    column: Number(match[3]),
  };
}

/**
 * Captura la línea del spec de forma SINCRÓNICA antes del primer `await`
 * en cualquier helper o spec para evitar perder el frame async en V8.
 */
export function captureCallerLocation(): CallerLocation | undefined {
  if (!isFlowAuditEnabled()) return undefined;

  const stack = new Error().stack;
  if (!stack) return undefined;

  const lines = stack.split('\n').slice(1);
  for (const line of lines) {
    const loc = parseStackLocation(line);
    if (!loc) continue;
    const posix = toPosixRelative(loc.filePath);
    if (/\.spec\.(ts|js|mts|mjs)$/i.test(posix)) {
      const spec = path.posix.basename(posix);
      return {
        file: posix,
        spec,
        line: loc.line,
        column: loc.column,
        sourceRef: `${spec}:${loc.line}`,
      };
    }
  }

  return undefined;
}

function getRoute(page: Page): string {
  try {
    const url = new URL(page.url());
    return url.pathname + url.search;
  } catch {
    return '';
  }
}

async function waitForFrames(page: Page, count = 2): Promise<void> {
  if (page.isClosed()) return;
  await page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        let remaining = frames;
        const step = () => {
          remaining -= 1;
          if (remaining <= 0) {
            resolve();
          } else {
            requestAnimationFrame(step);
          }
        };
        requestAnimationFrame(step);
      }),
    count
  );
}

function getSafeTestId(raw: string): string {
  return sanitizeStateId(raw);
}

function appendJsonLine(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(data)}\n`, 'utf8');
}

function resolveRuleField<T>(
  value: T | ((ctx: MarkContext) => T) | undefined,
  ctx: MarkContext,
  fallback: T
): T {
  if (typeof value === 'function') {
    return (value as (c: MarkContext) => T)(ctx);
  }
  return value !== undefined ? value : fallback;
}

function getCurrentTestMeta(caller?: CallerLocation) {
  try {
    const info = test.info();
    const specFile = toPosixRelative(info.file);
    return {
      testId: info.testId,
      spec: path.posix.basename(specFile),
      specFile,
      title: info.title,
      titlePath: info.titlePath,
      project: info.project.name,
    };
  } catch {
    const specFile = caller?.file ?? 'unknown.spec.ts';
    return {
      testId: `standalone-${Date.now()}`,
      spec: path.posix.basename(specFile),
      specFile,
      title: 'unknown',
      titlePath: [],
      project: config.project,
    };
  }
}

export async function recordFlowStep(
  page: Page,
  mark: string,
  options: RecordFlowStepOptions = {}
): Promise<void> {
  // Captura sincrónica antes del primer await en caso de invocación directa desde el spec.
  const caller = options.caller ?? captureCallerLocation();
  if (!isFlowAuditEnabled()) return;
  if (page.isClosed()) return;

  const rule = config.rules[mark];
  if (rule?.enabled === false) return;

  const route = getRoute(page);
  const ctx: MarkContext = {
    mark,
    detail: options.detail,
    route,
    meta: options.meta,
  };

  const rawStateId =
    options.stateId ??
    resolveRuleField(
      rule?.stateId,
      ctx,
      options.detail ? `${mark}-${options.detail}` : mark
    );
  const stateId = sanitizeStateId(rawStateId);

  const label =
    options.label ??
    resolveRuleField(rule?.label, ctx, options.detail ? `${mark} (${options.detail})` : mark);

  const reuse = rule?.reuse ?? config.defaults.reuse;
  const fullPage = rule?.fullPage ?? config.defaults.fullPage;
  const animations = rule?.animations ?? config.defaults.animations;
  const viewports = rule?.viewports ?? config.defaults.viewports;

  const outputDir = getOutputDir();
  const imagesDir = path.join(outputDir, 'images');
  fs.mkdirSync(imagesDir, { recursive: true });

  const images: Partial<Record<ViewportName, string>> = {};
  const missingViewports: ViewportName[] = [];

  for (const vpName of viewports) {
    const filename = `${stateId}--${vpName}.png`;
    const absPath = path.join(imagesDir, filename);
    images[vpName] = `images/${filename}`;
    if (!reuse || !fs.existsSync(absPath)) {
      missingViewports.push(vpName);
    }
  }

  const reused = missingViewports.length === 0;

  if (!reused) {
    const originalViewport = page.viewportSize();
    try {
      for (const vpName of missingViewports) {
        if (page.isClosed()) break;
        const size = config.viewports[vpName];
        if (!size) continue;

        await page.setViewportSize(size);
        await waitForFrames(page, 2);

        const hookState: Record<string, unknown> = {};
        try {
          if (rule?.beforeViewport) {
            await rule.beforeViewport({
              page,
              viewportName: vpName,
              size,
              mark,
              stateId,
              state: hookState,
            });
            await waitForFrames(page, 2);
          }

          if (!page.isClosed()) {
            const absPath = path.join(imagesDir, `${stateId}--${vpName}.png`);
            await page.screenshot({
              path: absPath,
              fullPage,
              animations,
            });
          }
        } finally {
          if (rule?.afterViewport) {
            await rule
              .afterViewport({
                page,
                viewportName: vpName,
                size,
                mark,
                stateId,
                state: hookState,
              })
              .catch(() => {});
            await waitForFrames(page, 1).catch(() => {});
          }
        }
      }
    } finally {
      if (originalViewport && !page.isClosed()) {
        await page.setViewportSize(originalViewport).catch(() => {});
        await waitForFrames(page, 1).catch(() => {});
      }
    }
  }

  const meta = getCurrentTestMeta(caller);
  const record: FlowStepRecord = {
    type: 'step',
    testId: meta.testId,
    spec: meta.spec,
    specFile: meta.specFile,
    title: meta.title,
    titlePath: meta.titlePath,
    project: meta.project,
    mark,
    stateId,
    label,
    route,
    line: caller?.line ?? null,
    sourceFile: caller?.spec ?? meta.spec,
    sourceRef: caller?.sourceRef ?? meta.spec,
    reused,
    images,
    timestamp: new Date().toISOString(),
  };

  const runsDir = path.join(outputDir, '.runs');
  const recordFile = path.join(runsDir, `${getSafeTestId(meta.testId)}.jsonl`);
  appendJsonLine(recordFile, record);
}
