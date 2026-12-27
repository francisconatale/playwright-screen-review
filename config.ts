import type { Page } from '@playwright/test';

export type ViewportName = 'pc' | 'tablet' | 'mobile';

export interface ViewportSize {
  width: number;
  height: number;
}

export interface MarkContext {
  mark: string;
  detail?: string;
  route: string;
  meta?: Record<string, string | number | boolean | undefined>;
}

export interface ViewportHookContext {
  page: Page;
  viewportName: ViewportName;
  size: ViewportSize;
  mark: string;
  stateId: string;
  state: Record<string, unknown>;
}

export interface AuditRule {
  enabled?: boolean;
  label?: string | ((ctx: MarkContext) => string);
  stateId?: string | ((ctx: MarkContext) => string);
  reuse?: boolean;
  fullPage?: boolean;
  animations?: 'disabled' | 'allow';
  viewports?: ViewportName[];
  beforeViewport?: (ctx: ViewportHookContext) => Promise<void>;
  afterViewport?: (ctx: ViewportHookContext) => Promise<void>;
}

export interface FlowAuditConfig {
  title?: string;
  globalSetup?: string;
  specs: string[];
  project: string;
  projectsBySpec?: Record<string, string>;
  outputDir: string;
  viewports: Record<ViewportName, ViewportSize>;
  defaults: {
    reuse: boolean;
    fullPage: boolean;
    animations: 'disabled' | 'allow';
    viewports: ViewportName[];
  };
  rules: Record<string, AuditRule>;
}

const config: FlowAuditConfig = {
  title: 'Flow Audit',
  specs: ['tests/ventas-online.spec.ts', 'tests/caja.spec.ts'],
  project: 'empleado',
  outputDir: 'flow-audit-output',
  viewports: {
    pc: { width: 1280, height: 720 },
    tablet: { width: 768, height: 1024 },
    mobile: { width: 390, height: 844 },
  },
  defaults: {
    reuse: true,
    fullPage: false,
    animations: 'disabled',
    viewports: ['pc', 'tablet', 'mobile'],
  },
  rules: {
    'auto:before-click': {
      label: (ctx) => `Antes de accion (${ctx.detail ?? 'click'})`,
      stateId: (ctx) => `auto-before-${ctx.detail ?? 'click'}`,
    },
    'auto:state': {
      label: (ctx) => `Estado (${ctx.detail ?? 'ui'})`,
      stateId: (ctx) => `auto-state-${ctx.detail ?? 'ui'}`,
    },
  },
};

export default config;
