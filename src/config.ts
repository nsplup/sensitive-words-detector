import * as vscode from 'vscode';

export interface ExtensionConfig {
  languageModes: string[];
  wordsFile: string;
  replacementsFile: string;
  severity: vscode.DiagnosticSeverity;
  caseSensitive: boolean;
  debounceMs: number;
  fullScanThrottleMs: number;
  scanChunkLines: number;
  scanSliceBudgetMs: number;
  maxConcurrentScans: number;
  maxDiagnosticsPerDocument: number;
  maxLongLineSegment: number;
  maxCachedDocuments: number;
  enableStatusBar: boolean;
  watchLexicon: boolean;
}

const SEVERITY_MAP: Record<string, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

function clampInt(value: number, min: number, fallback: number, max?: number): number {
  if (!Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  let v = Math.max(min, floored);
  if (max !== undefined) v = Math.min(max, v);
  return v;
}

/** 读取设置项（scope 为 workspace folder，支持 resource 级配置） */
export function loadConfig(scope?: vscode.ConfigurationScope): ExtensionConfig {
  const c = vscode.workspace.getConfiguration('sensitiveWords', scope);
  const severityKey = c.get<string>('severity', 'warning');
  return {
    languageModes: c.get<string[]>('languageModes', ['markdown', 'plaintext']),
    wordsFile: c.get<string>('wordsFile', ''),
    replacementsFile: c.get<string>('replacementsFile', ''),
    severity: SEVERITY_MAP[severityKey] ?? vscode.DiagnosticSeverity.Warning,
    caseSensitive: c.get<boolean>('caseSensitive', false),
    debounceMs: clampInt(c.get<number>('debounceMs', 200), 0, 200, 10_000),
    fullScanThrottleMs: clampInt(c.get<number>('fullScanThrottleMs', 1500), 0, 1500, 60_000),
    scanChunkLines: clampInt(c.get<number>('scanChunkLines', 200), 1, 200),
    scanSliceBudgetMs: clampInt(c.get<number>('scanSliceBudgetMs', 8), 1, 8, 100),
    maxConcurrentScans: clampInt(c.get<number>('maxConcurrentScans', 2), 1, 2, 16),
    maxDiagnosticsPerDocument: clampInt(
      c.get<number>('maxDiagnosticsPerDocument', 1000),
      1,
      1000,
      100_000
    ),
    maxLongLineSegment: clampInt(c.get<number>('maxLongLineSegment', 10_000), 64, 10_000),
    maxCachedDocuments: clampInt(c.get<number>('maxCachedDocuments', 32), 1, 32, 10_000),
    enableStatusBar: c.get<boolean>('enableStatusBar', true),
    watchLexicon: c.get<boolean>('watchLexicon', true),
  };
}
