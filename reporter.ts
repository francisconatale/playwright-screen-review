import fs from 'node:fs';
import path from 'node:path';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import config from './config';

interface ReportedTestResult {
  testId: string;
  spec: string;
  specFile: string;
  title: string;
  titlePath: string[];
  line: number;
  project: string;
  status: string;
  duration: number;
  error: string | null;
}

function getOutputDir(): string {
  const configured = process.env.FLOW_AUDIT_OUTPUT_DIR || config.outputDir || 'flow-audit-output';
  return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
}

function toPosixRelative(filePath: string): string {
  const resolved = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(filePath);
  const rel = path.relative(process.cwd(), resolved);
  return (rel && !rel.startsWith('..') ? rel : resolved).replace(/\\/g, '/');
}

function stripAnsi(input: string): string {
  return input.replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * Reporter que corre en el proceso principal de Playwright.
 * No comparte memoria con `recorder.ts` (worker): persiste los estados finales
 * en `flow-audit-output/.runs/results.json` para su consolidación posterior.
 */
class FlowAuditReporter implements Reporter {
  private readonly results: ReportedTestResult[] = [];

  onTestEnd(test: TestCase, result: TestResult): void {
    const specFile = toPosixRelative(test.location.file);
    const project = test.parent?.project()?.name ?? '';
    const firstError = result.error?.message ? stripAnsi(result.error.message).split('\n')[0] : null;

    this.results.push({
      testId: test.id,
      spec: path.posix.basename(specFile),
      specFile,
      title: test.title,
      titlePath: test.titlePath(),
      line: test.location.line,
      project,
      status: result.status,
      duration: result.duration,
      error: firstError,
    });
  }

  onEnd(result: FullResult): void {
    const runsDir = path.join(getOutputDir(), '.runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const outFile = path.join(runsDir, 'results.json');

    let previousTests: ReportedTestResult[] = [];
    if (fs.existsSync(outFile)) {
      try {
        const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        if (Array.isArray(prev?.tests)) previousTests = prev.tests;
      } catch {
        previousTests = [];
      }
    }

    const merged = new Map<string, ReportedTestResult>();
    for (const item of previousTests) {
      merged.set(item.testId, item);
    }
    for (const item of this.results) {
      merged.set(item.testId, item);
    }

    fs.writeFileSync(
      outFile,
      JSON.stringify(
        {
          status: result.status,
          finishedAt: new Date().toISOString(),
          tests: Array.from(merged.values()),
        },
        null,
        2
      ),
      'utf8'
    );
  }
}

export default FlowAuditReporter;
