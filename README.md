# Flow Audit

Automated visual flow auditing built on top of existing Playwright E2E tests. It captures multi-viewport screenshots during real test runs, builds a structured state-flow graph, and generates both an interactive HTML viewer and a ready-to-use AI audit prompt without modifying your test suite.

## Why We Built It

Manual QA across desktop, tablet, and mobile viewports is slow and easy to miss regressions on. Blind crawlers struggle with authentication, role permissions, closed cash registers, stock constraints, and mutable state.

Flow Audit solves this by reusing your existing Playwright E2E specs:

- **Zero changes to your real tests:** specs are copied into a temporary directory, instrumented automatically by action/assertion patterns, executed, and deleted in a `finally` block.
- **Multi-viewport in a single run:** each captured state is resized on the fly (`pc`, `tablet`, `mobile`) with animations disabled and viewport restoration guaranteed.
- **Structured output for humans and AI:** produces `graph.json`, a static `index.html` storyboard, and a `prompt.md` that groups screenshots by test flow and intent.

> [!NOTE]
> The tool is intentionally isolated in `tools/flow-audit/` so it does not pollute `tests/` or application code.

## How It Works

1. Copies `tests/` into `<outputDir>/.instrumented/tests/`.
2. Scans target `.spec.ts` files and automatically injects `recordFlowStep(...)` calls on:
   - **Before click:** after one or more `.fill(...)` calls followed by a `.click(...)` (captures filled forms with field/button hints).
   - **After state assertion:** after single-line `expect(...).toBeVisible()`, `.toBeHidden()`, or `.toBeDisabled()` assertions.
3. Runs Playwright against the instrumented copy using a temporary config that extends your repo's `playwright.config.ts`.
4. Consolidates worker JSONL records and reporter statuses into `graph.json`, `index.html`, and `prompt.md`.
5. Removes `<outputDir>/.instrumented/` in `finally`.

## Usage

Run with the defaults in `tools/flow-audit/config.ts`:

```powershell
npm run flow-audit
```

Override specs, project, or output directory from the CLI:

```powershell
node tools/flow-audit/flow-audit.mjs --spec=tests/caja.spec.ts --project=empleado
node tools/flow-audit/flow-audit.mjs --output=flow-audit-output
```

Rebuild `index.html` and `prompt.md` from an existing `graph.json` without re-running Playwright:

```powershell
node tools/flow-audit/flow-audit.mjs --no-run
```

## Configuration

All settings live in `tools/flow-audit/config.ts`:

| Field | Description |
| --- | --- |
| `title` | Report and prompt title (defaults to `'Flow Audit'`). |
| `globalSetup` | Optional path to the real `globalSetup` file so relative paths inside it stay intact. |
| `specs` | Default list of Playwright spec files to audit. |
| `project` | Default Playwright project name. |
| `projectsBySpec` | Optional per-spec project overrides. |
| `outputDir` | Directory where `index.html`, `graph.json`, `prompt.md`, and `images/` are written. |
| `viewports` | Viewport presets (`pc`, `tablet`, `mobile`). |
| `defaults` | Default `reuse`, `fullPage`, `animations`, and `viewports` settings. |
| `rules` | Label, `stateId`, and optional viewport hook rules per mark (`auto:before-click`, `auto:state`). |

## Output Structure

```text
flow-audit-output/
├── index.html      # Static visual storyboard grouped by spec and flow
├── graph.json      # Source of truth: flows[], nodes{}, edges[], summary
├── prompt.md       # Flow-by-flow Markdown prompt referencing each viewport image
└── images/         # Captured PNG screenshots per state and viewport
```

> [!TIP]
> Pass `flow-audit-output/prompt.md` together with your own `criterio.md` and the referenced screenshots to an AI model to audit UI consistency, hierarchy, transitions, and responsive layout per flow.

## Files

- `tools/flow-audit/flow-audit.mjs` — Orchestrator, pattern-based auto-injector, graph builder, HTML generator, and prompt generator.
- `tools/flow-audit/config.ts` — Declarative configuration and capture rules.
- `tools/flow-audit/recorder.ts` — Worker-side step recorder and multi-viewport screenshot engine.
- `tools/flow-audit/reporter.ts` — Main-process Playwright reporter persisting final test statuses.
