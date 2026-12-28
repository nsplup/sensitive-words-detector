import * as vscode from 'vscode';
import * as path from 'path';
import {
  DocumentLineCache,
  applyIncremental,
  canApplyIncremental,
  collectHits,
  newLineCountOf,
} from './core/lineCache.ts';
import type { ChangeSpec, HitItem, LineMatch } from './core/lineCache.ts';
import { normalizeDir } from './core/blacklist.ts';
import type { ExtensionConfig } from './config.ts';
import { loadConfig } from './config.ts';
import type { Logger } from './logger.ts';
import type { BlacklistStore } from './blacklistStore.ts';
import type { FolderLexicon, LexiconLoader } from './lexiconLoader.ts';
import type { StatusBarManager } from './statusBar.ts';
import type { ScanToken } from './scheduler.ts';
import { ScanScheduler } from './scheduler.ts';

interface PendingEvent {
  version: number;
  changes: ChangeSpec[];
}

const MAX_INCREMENTAL_CHANGES = 20;
const LEXICON_WATCH_DEBOUNCE_MS = 300;

/**
 * 检测服务：全量/增量扫描、诊断、替换、取消与队列、词库监听、状态聚合。
 */
export class DetectorService implements vscode.Disposable {
  private readonly diagnosticCollection: vscode.DiagnosticCollection;
  private readonly scheduler: ScanScheduler;

  /** uri → 行缓存（Map 迭代顺序即 LRU 顺序） */
  private readonly caches = new Map<string, DocumentLineCache>();
  /** uri → 防抖期间积累的变更事件 */
  private readonly pendingEvents = new Map<string, PendingEvent[]>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lexiconTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly scanningUris = new Set<string>();
  /** folderKey → FolderLexicon */
  private lexicons = new Map<string, FolderLexicon>();
  private watchers: vscode.FileSystemWatcher[] = [];
  private listeners: vscode.Disposable[] = [];
  private suspended = false;
  /** 当前窗口检测开关（仅内存态，不持久化；每个窗口独立的扩展宿主各有一份） */
  private windowEnabled = true;
  private rescanTimer: ReturnType<typeof setTimeout> | null = null;
  private lastGlobalRescanAt = 0;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logger: Logger,
    private readonly statusBar: StatusBarManager,
    private readonly blacklist: BlacklistStore,
    private readonly lexiconLoader: LexiconLoader
  ) {
    this.diagnosticCollection = vscode.languages.createDiagnosticCollection('sensitiveWords');
    this.scheduler = new ScanScheduler(loadConfig().maxConcurrentScans, logger);
  }

  // ==================== 生命周期 ====================

  /** 激活：黑名单命中则只保留黑名单管理与状态栏，不启动检测服务 */
  async initialize(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0 && folders.every((f) => this.blacklist.isBlacklisted(f.uri.fsPath))) {
      this.suspended = true;
      this.statusBar.setVisible(loadConfig().enableStatusBar);
      this.updateStatusBar();
      this.logger.info('所有工作区目录均在黑名单中：不加载词库、不注册文档监听，仅保留黑名单管理');
      return;
    }
    this.suspended = false;
    this.statusBar.setVisible(loadConfig().enableStatusBar);
    await this.reloadLexicons();
    this.registerListeners();
    this.registerWatchers();
    for (const doc of vscode.workspace.textDocuments) {
      this.onDocumentOpened(doc);
    }
    this.updateStatusBar();
    this.logger.info('敏感词检测服务已启动');
  }

  /** 全部目录被加入黑名单后挂起；移除后恢复 */
  async suspend(): Promise<void> {
    if (this.suspended) return;
    this.suspended = true;
    this.scheduler.cancelAll();
    this.clearAllCachesAndDiagnostics();
    this.disposeWatchers();
    this.disposeListeners();
    this.clearPending();
    this.updateStatusBar();
    this.logger.info('检测服务已挂起（全部工作区在黑名单中）');
  }

  async resume(): Promise<void> {
    if (!this.suspended) return;
    this.logger.info('黑名单变化，尝试恢复检测服务');
    await this.initialize();
  }

  dispose(): void {
    this.disposed = true;
    this.scheduler.dispose();
    this.disposeWatchers();
    this.disposeListeners();
    this.clearPending();
    for (const t of this.lexiconTimers.values()) clearTimeout(t);
    this.lexiconTimers.clear();
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.caches.clear();
    this.diagnosticCollection.dispose();
  }

  // ==================== 启用条件 ====================

  getFolderForDocument(doc: vscode.TextDocument): vscode.WorkspaceFolder | undefined {
    return vscode.workspace.getWorkspaceFolder(doc.uri);
  }

  isDocumentEnabled(doc: vscode.TextDocument): boolean {
    if (this.suspended) return false;
    if (!this.windowEnabled) return false;
    if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') return false;
    // 不强制要求文档属于某个工作区目录（未命名/外部文件也可检测）；
    // 唯一的目录级禁用条件是黑名单
    const folder = this.getFolderForDocument(doc);
    if (folder && this.blacklist.isBlacklisted(folder.uri.fsPath)) return false;
    const cfg = loadConfig(folder?.uri);
    if (!cfg.languageModes.includes(doc.languageId)) return false;
    const lex = this.getLexiconForDocument(doc);
    if (!lex || lex.status !== 'ready' || lex.matcher === null || lex.wordCount === 0) {
      return false;
    }
    return true;
  }

  getLexiconForDocument(doc: vscode.TextDocument): FolderLexicon | null {
    const folder = this.getFolderForDocument(doc);
    if (folder) {
      return this.lexicons.get(normalizeDir(folder.uri.fsPath)) ?? null;
    }
    // 文档不属于任何工作区目录（未命名/外部文件）：
    // 回退到第一个未禁用且词库就绪的目录
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const f of folders) {
      if (this.blacklist.isBlacklisted(f.uri.fsPath)) continue;
      const lex = this.lexicons.get(normalizeDir(f.uri.fsPath));
      if (lex && lex.status === 'ready') return lex;
    }
    return null;
  }

  /** 按活动文档聚合状态（无活动文档时返回整体状态） */
  isSuspended(): boolean {
    return this.suspended;
  }

  /** 当前窗口检测开关状态 */
  isWindowEnabled(): boolean {
    return this.windowEnabled;
  }

  /** 切换当前窗口检测开关（不持久化，仅本窗口有效） */
  async setWindowEnabled(enabled: boolean): Promise<void> {
    if (this.windowEnabled === enabled) return;
    this.windowEnabled = enabled;
    if (!enabled) {
      // 关闭：取消进行中的扫描，清理诊断与行缓存
      this.scheduler.cancelAll();
      this.clearAllCachesAndDiagnostics();
    } else {
      // 开启：重新扫描已打开的文档
      for (const doc of vscode.workspace.textDocuments) {
        if (this.isDocumentEnabled(doc)) {
          this.scheduleFullScan(doc);
        }
      }
    }
    this.updateStatusBar();
    this.logger.info(`当前窗口检测已${enabled ? '开启' : '关闭'}`);
  }

  toggleWindowEnabled(): boolean {
    const next = !this.windowEnabled;
    void this.setWindowEnabled(next);
    return next;
  }

  get lexiconStates(): FolderLexicon[] {
    return [...this.lexicons.values()];
  }

  isScanning(uri: vscode.Uri): boolean {
    return this.scanningUris.has(uri.toString());
  }

  getCacheFor(uri: vscode.Uri): DocumentLineCache | null {
    return this.caches.get(uri.toString()) ?? null;
  }

  // ==================== 词库 ====================

  /** 重新加载全部目录的词库（黑名单目录也加载，仅标记 disabled 供展示）；成功后失效缓存并节流重扫 */
  async reloadLexicons(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const next = new Map<string, FolderLexicon>();
    for (const folder of folders) {
      const cfg = loadConfig(folder.uri);
      const lex = await this.lexiconLoader.loadFolder(folder.uri, cfg);
      lex.disabled = this.blacklist.isBlacklisted(folder.uri.fsPath);
      next.set(lex.folderKey, lex);
      if (lex.status === 'ready') {
        this.logger.info(
          `词库就绪：${folder.name}，${lex.wordCount} 词条，${
            lex.replacementMap.size > 0 ? `${lex.replacementMap.size} 条替换规则` : '无替换词库'
          }${lex.disabled ? '（目录已禁用，仅保留词库信息）' : ''}`
        );
      } else if (lex.status === 'error') {
        this.logger.error(`词库错误：${lex.errorMessage ?? '未知错误'}`);
      }
    }
    const changed =
      next.size !== this.lexicons.size ||
      [...next].some(([key, lex]) => {
        const old = this.lexicons.get(key);
        return !old || old.matcher !== lex.matcher || old.wordCount !== lex.wordCount;
      });
    this.lexicons = next;
    this.refreshWatchers();
    if (changed || this.caches.size > 0) {
      // 词库重载：清空所有文档缓存并触发节流全量重扫
      this.clearAllCachesAndDiagnostics();
      this.throttledRescanAll();
    }
    this.updateStatusBar();
  }

  // ==================== 事件处理 ====================

  private registerListeners(): void {
    if (this.listeners.length > 0) return;
    this.listeners = [
      vscode.workspace.onDidOpenTextDocument((doc) => this.onDocumentOpened(doc)),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocumentChanged(e)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.onDocumentClosed(doc)),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateStatusBar()),
      vscode.workspace.onDidChangeConfiguration((e) => this.onConfigurationChanged(e)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.onWorkspaceFoldersChanged()),
    ];
    for (const d of this.listeners) this.context.subscriptions.push(d);
  }

  private disposeListeners(): void {
    for (const d of this.listeners) d.dispose();
    this.listeners = [];
  }

  onDocumentOpened(doc: vscode.TextDocument): void {
    if (!this.isDocumentEnabled(doc)) {
      // 保持干净：该文档可能曾被启用，清理残留诊断
      this.diagnosticCollection.delete(doc.uri);
      return;
    }
    this.logger.info(`文档打开，开始全量扫描：${doc.uri.toString()}`);
    this.scheduleFullScan(doc);
  }

  onDocumentChanged(e: vscode.TextDocumentChangeEvent): void {
    const doc = e.document;
    const key = doc.uri.toString();
    if (!this.isDocumentEnabled(doc)) {
      this.clearDocument(doc.uri);
      return;
    }
    const events = this.pendingEvents.get(key) ?? [];
    events.push({
      version: doc.version,
      changes: e.contentChanges.map((c) => ({
        startLine: c.range.start.line,
        endLine: c.range.end.line,
        newLineCount: newLineCountOf(c.text),
        isEmpty: c.range.isEmpty,
      })),
    });
    this.pendingEvents.set(key, events);
    const folder = this.getFolderForDocument(doc);
    const cfg = loadConfig(folder?.uri);
    const timer = this.debounceTimers.get(key);
    if (timer) clearTimeout(timer);
    this.debounceTimers.set(
      key,
      setTimeout(() => {
        this.debounceTimers.delete(key);
        void this.flushPending(doc.uri);
      }, cfg.debounceMs)
    );
  }

  onDocumentClosed(doc: vscode.TextDocument): void {
    this.clearDocument(doc.uri);
  }

  /**
   * 防抖结束后处理积累的变更：
   * - 缓存版本连续且变更规模有限 → 行级增量；
   * - 否则回退全量扫描（分片 + 取消）。
   */
  private async flushPending(uri: vscode.Uri): Promise<void> {
    if (this.disposed) return;
    const key = uri.toString();
    const events = this.pendingEvents.get(key) ?? [];
    this.pendingEvents.delete(key);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (!doc) {
      this.clearDocument(uri);
      return;
    }
    if (!this.isDocumentEnabled(doc)) {
      this.clearDocument(uri);
      return;
    }
    const cache = this.caches.get(key);
    if (!cache || events.length === 0) {
      this.scheduleFullScan(doc);
      return;
    }
    // 缓存版本连续性校验：事件版本必须恰好衔接缓存版本与当前版本
    if (events[0].version !== cache.version + 1 || events[events.length - 1].version !== doc.version) {
      this.scheduleFullScan(doc);
      return;
    }
    const allChanges = events.flatMap((e) => e.changes);
    if (!canApplyIncremental(allChanges, doc.lineCount, MAX_INCREMENTAL_CHANGES)) {
      this.scheduleFullScan(doc);
      return;
    }
    const lex = this.getLexiconForDocument(doc);
    const cfg = loadConfig(this.getFolderForDocument(doc)?.uri);
    if (!lex || !lex.matcher) {
      this.scheduleFullScan(doc);
      return;
    }
    const t0 = Date.now();
    // contentChanges 为顺序坐标（每个 change 相对前序 change 应用后的文档），
    // 事件按时间顺序排列，直接逐个应用即可
    applyIncremental(
      cache,
      allChanges,
      (line) => (line >= 0 && line < doc.lineCount ? doc.lineAt(line).text : null),
      (text) => this.matchLine(lex, text, cfg)
    );
    cache.version = doc.version;
    cache.truncated = false;
    this.touchCache(key, cache);
    this.buildAndSetDiagnostics(doc, cache, lex, cfg);
    this.logger.info(`增量检测完成（${events.length} 次变更）：${Date.now() - t0}ms`);
  }

  // ==================== 全量扫描 ====================

  /** 强制全量重扫当前文档（rescanCurrentDocument 命令） */
  rescanCurrentDocument(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      void vscode.window.showInformationMessage('没有活动编辑器');
      return;
    }
    this.scheduleFullScan(editor.document, true);
  }

  /** 节流的全量重扫（词库重载/配置变更触发） */
  throttledRescanAll(): void {
    const throttle = loadConfig().fullScanThrottleMs;
    const invoke = () => {
      this.lastGlobalRescanAt = Date.now();
      this.rescanTimer = null;
      let count = 0;
      for (const doc of vscode.workspace.textDocuments) {
        if (this.isDocumentEnabled(doc)) {
          this.scheduleFullScan(doc);
          count++;
        }
      }
      this.logger.info(`配置/词库变更触发的全量扫描：${count} 个文档`);
    };
    if (throttle <= 0) {
      invoke();
      return;
    }
    const elapsed = Date.now() - this.lastGlobalRescanAt;
    if (elapsed >= throttle) {
      invoke();
      return;
    }
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(invoke, throttle - elapsed);
  }

  private scheduleFullScan(doc: vscode.TextDocument, force = false): void {
    if (this.disposed) return;
    if (!force && !this.isDocumentEnabled(doc)) return;
    const key = doc.uri.toString();
    this.scheduler.submit(key, async (token: ScanToken) => {
      const lex = this.getLexiconForDocument(doc);
      if (!lex || !lex.matcher || lex.wordCount === 0) return;
      const cfg = loadConfig(this.getFolderForDocument(doc)?.uri);
      this.scanningUris.add(key);
      this.updateStatusBar();
      const t0 = Date.now();
      const tempCache = new DocumentLineCache(doc.version);
      let chunkCount = 0;
      let cancelled = false;
      for (let start = 0; start < doc.lineCount; start += cfg.scanChunkLines) {
        if (token.isCancelled) {
          cancelled = true;
          break;
        }
        const end = Math.min(doc.lineCount, start + cfg.scanChunkLines);
        const chunkStart = Date.now();
        for (let line = start; line < end; line++) {
          tempCache.setLine(line, this.matchLine(lex, doc.lineAt(line).text, cfg));
        }
        chunkCount++;
        if (Date.now() - chunkStart > cfg.scanSliceBudgetMs) {
          // 时间片让出，避免阻塞扩展宿主
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      if (cancelled || token.isCancelled) {
        // 取消后不写入半成品缓存，保留旧缓存与旧诊断
        this.scanningUris.delete(key);
        this.updateStatusBar();
        this.logger.info(`全量扫描被取消：${key}`);
        return;
      }
      this.caches.set(key, tempCache);
      this.touchCache(key, tempCache);
      this.buildAndSetDiagnostics(doc, tempCache, lex, cfg);
      this.scanningUris.delete(key);
      this.updateStatusBar();
      this.logger.timing(`全量扫描完成（${chunkCount} 片，${doc.lineCount} 行）`, Date.now() - t0);
    });
  }

  // ==================== 诊断与替换 ====================

  private matchLine(
    lex: FolderLexicon,
    text: string,
    cfg: ExtensionConfig
  ): LineMatch[] {
    if (!lex.matcher || lex.wordCount === 0) return [];
    // TextMatch.start/end → LineMatch.startCol/endCol
    return lex.matcher
      .searchLine(text, cfg.maxLongLineSegment)
      .map((m) => ({ startCol: m.start, endCol: m.end, word: m.word }));
  }

  private buildAndSetDiagnostics(
    doc: vscode.TextDocument,
    cache: DocumentLineCache,
    lex: FolderLexicon,
    cfg: ExtensionConfig
  ): void {
    const result = collectHits(cache, cfg.maxDiagnosticsPerDocument);
    cache.truncated = result.truncated;
    const diagnostics: vscode.Diagnostic[] = [];
    for (const hit of result.hits) {
      diagnostics.push(this.makeDiagnostic(hit, lex));
    }
    this.diagnosticCollection.set(doc.uri, diagnostics);
    if (result.truncated) {
      this.logger.info(`诊断已截断：${result.total} 项命中，仅显示前 ${cfg.maxDiagnosticsPerDocument}`);
    }
    this.updateStatusBar();
  }

  private makeDiagnostic(hit: HitItem, lex: FolderLexicon): vscode.Diagnostic {
    const cfg = loadConfig();
    const display = lex.displayWords.get(hit.word) ?? hit.word;
    const diagnostic = new vscode.Diagnostic(
      new vscode.Range(hit.line, hit.startCol, hit.line, hit.endCol),
      `检测到敏感词：${display}`,
      cfg.severity
    );
    diagnostic.source = '敏感词检测';
    diagnostic.code = 'sensitive-word';
    const replacement = lex.replacementMap.get(hit.word);
    // Diagnostic.data 在部分 @types/vscode 版本中未声明，用扩展类型写入
    (diagnostic as vscode.Diagnostic & { data?: unknown }).data = { word: display, replacement };
    return diagnostic;
  }

  /** 按替换词库批量替换当前文档（基于原始匹配位置倒序应用） */
  async replaceInDocument(editor: vscode.TextEditor): Promise<number> {
    const doc = editor.document;
    const lex = this.getLexiconForDocument(doc);
    if (!lex || lex.status !== 'ready' || !lex.matcher) {
      void vscode.window.showInformationMessage('当前文档不可检测：词库未就绪或工作区被禁用');
      return 0;
    }
    const cfg = loadConfig(this.getFolderForDocument(doc)?.uri);
    interface ReplacementEdit {
      range: vscode.Range;
      text: string;
    }
    const edits: ReplacementEdit[] = [];
    for (let line = 0; line < doc.lineCount; line++) {
      const matches = this.matchLine(lex, doc.lineAt(line).text, cfg);
      // 同行按起始列升序，跳过被更长匹配包含的重叠命中
      matches.sort((a, b) => a.startCol - b.startCol || b.endCol - a.endCol);
      let lastEnd = -1;
      for (const m of matches) {
        if (m.startCol < lastEnd) continue;
        lastEnd = m.endCol;
        const replacement = lex.replacementMap.get(m.word);
        if (replacement === undefined) continue;
        edits.push({
          range: new vscode.Range(line, m.startCol, line, m.endCol),
          text: replacement,
        });
      }
    }
    if (edits.length === 0) {
      void vscode.window.showInformationMessage('当前文档没有可替换的敏感词');
      return 0;
    }
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of edits) {
      workspaceEdit.replace(doc.uri, edit.range, edit.text);
    }
    const applied = await vscode.workspace.applyEdit(workspaceEdit);
    if (applied) {
      this.logger.info(`批量替换完成：${edits.length} 项`);
      void vscode.window.showInformationMessage(`已替换 ${edits.length} 项敏感词`);
    }
    return applied ? edits.length : 0;
  }

  // ==================== 黑名单联动 ====================

  /** 目录加入黑名单：取消进行中的扫描、清理该目录的缓存与诊断；词库信息保留并标记禁用 */
  handleFolderBlacklisted(fsPath: string): void {
    const folderKey = normalizeDir(fsPath);
    const lex = this.lexicons.get(folderKey);
    if (lex) {
      lex.disabled = true;
    }
    for (const [uri, cache] of [...this.caches]) {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
      if (!doc) continue;
      const folder = this.getFolderForDocument(doc);
      if (folder && normalizeDir(folder.uri.fsPath) === folderKey) {
        this.scheduler.cancel(uri);
        this.scanningUris.delete(uri);
        this.caches.delete(uri);
        this.diagnosticCollection.delete(vscode.Uri.parse(uri));
      }
    }
    this.refreshWatchers();
    this.updateStatusBar();
  }

  /** 黑名单移除后：重建词库映射并全量重扫该目录文档 */
  async handleFolderUnblacklisted(): Promise<void> {
    await this.reloadLexicons();
    for (const doc of vscode.workspace.textDocuments) {
      if (this.isDocumentEnabled(doc)) {
        this.scheduleFullScan(doc);
      }
    }
    this.updateStatusBar();
  }

  /** 全部目录都在黑名单中时挂起检测服务 */
  async suspendIfAllBlacklisted(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0 && folders.every((f) => this.blacklist.isBlacklisted(f.uri.fsPath))) {
      await this.suspend();
    }
  }

  async onWorkspaceFoldersChanged(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0 && folders.every((f) => this.blacklist.isBlacklisted(f.uri.fsPath))) {
      await this.suspend();
      return;
    }
    if (this.suspended) {
      await this.resume();
      return;
    }
    await this.reloadLexicons();
    this.updateStatusBar();
  }

  onConfigurationChanged(e: vscode.ConfigurationChangeEvent): void {
    if (!e.affectsConfiguration('sensitiveWords')) return;
    const cfg = loadConfig();
    this.scheduler.setMaxConcurrent(cfg.maxConcurrentScans);
    this.statusBar.setVisible(cfg.enableStatusBar);
    this.logger.info('配置变更：重载词库并节流重新扫描');
    void this.reloadLexicons().then(() => {
      for (const doc of vscode.workspace.textDocuments) {
        if (!this.isDocumentEnabled(doc)) {
          this.clearDocument(doc.uri);
        }
      }
      this.updateStatusBar();
    });
  }

  // ==================== 词库文件监听 ====================

  private registerWatchers(): void {
    // 由 refreshWatchers 完成
    this.refreshWatchers();
  }

  /** 按"目录 + 配置的词库路径"重建 FileSystemWatcher */
  refreshWatchers(): void {
    this.disposeWatchers();
    if (!loadConfig().watchLexicon) return;
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      const cfg = loadConfig(folder.uri);
      for (const configured of [cfg.wordsFile, cfg.replacementsFile]) {
        const uri = this.lexiconLoader.resolveFileUri(folder.uri, configured);
        if (!uri) continue;
        const rel = path.relative(folder.uri.fsPath, uri.fsPath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          // 词库在工作区外，无法用 RelativePattern 监听
          this.logger.info(`词库在工作区外，跳过监听：${uri.fsPath}`);
          continue;
        }
        const watcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(folder, rel)
        );
        const handler = (changed: vscode.Uri) => {
          if (changed.fsPath !== uri.fsPath) return;
          const tkey = uri.fsPath;
          const prev = this.lexiconTimers.get(tkey);
          if (prev) clearTimeout(prev);
          this.lexiconTimers.set(
            tkey,
            setTimeout(() => {
              this.lexiconTimers.delete(tkey);
              this.logger.info(`词库文件变化，防抖重载：${changed.fsPath}`);
              void this.reloadLexicons();
            }, LEXICON_WATCH_DEBOUNCE_MS)
          );
        };
        watcher.onDidChange(handler);
        watcher.onDidCreate(handler);
        watcher.onDidDelete(handler);
        this.watchers.push(watcher);
        this.context.subscriptions.push(watcher);
      }
    }
  }

  private disposeWatchers(): void {
    for (const w of this.watchers) w.dispose();
    this.watchers = [];
  }

  // ==================== 缓存管理 ====================

  private touchCache(key: string, cache: DocumentLineCache): void {
    // Map 迭代顺序即插入顺序：删除重插实现 LRU touch
    this.caches.delete(key);
    this.caches.set(key, cache);
    const max = loadConfig().maxCachedDocuments;
    while (this.caches.size > max) {
      const oldest = this.caches.keys().next();
      if (oldest.done) break;
      const oldKey = oldest.value;
      this.caches.delete(oldKey);
      this.diagnosticCollection.delete(vscode.Uri.parse(oldKey));
      this.scanningUris.delete(oldKey);
      this.logger.info(`行缓存超过上限，LRU 淘汰：${oldKey}`);
    }
  }

  private clearDocument(uri: vscode.Uri): void {
    const key = uri.toString();
    const timer = this.debounceTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(key);
    }
    this.pendingEvents.delete(key);
    this.caches.delete(key);
    this.scanningUris.delete(key);
    this.diagnosticCollection.delete(uri);
    this.updateStatusBar();
  }

  private clearAllCachesAndDiagnostics(): void {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    this.pendingEvents.clear();
    this.caches.clear();
    this.scanningUris.clear();
    this.diagnosticCollection.clear();
  }

  private clearPending(): void {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    this.pendingEvents.clear();
  }

  // ==================== 状态栏 ====================

  updateStatusBar(): void {
    const state = this.computeStatusBarState();
    this.statusBar.update(state);
  }

  private computeStatusBarState() {
    if (this.suspended) {
      return { kind: 'disabled' as const };
    }
    if (!this.windowEnabled) {
      return {
        kind: 'disabled' as const,
        textOverride: '$(circle-slash) 敏感词: 已关闭',
        tooltipOverride: '当前窗口检测已关闭',
      };
    }
    const editor = vscode.window.activeTextEditor;
    const cfg = loadConfig();
    const lexDetail = this.lexiconDetailText();
    if (!editor) {
      // 无活动文档：聚合状态
      const anyReady = this.lexiconStates.some((l) => l.status === 'ready');
      if (!anyReady) {
        const hasError = this.lexiconStates.some((l) => l.status === 'error');
        return hasError
          ? { kind: 'lexiconError' as const, detail: lexDetail }
          : { kind: 'unconfigured' as const, detail: lexDetail };
      }
      return { kind: 'clean' as const, detail: lexDetail };
    }
    const doc = editor.document;
    const folder = this.getFolderForDocument(doc);
    // 不属于任何工作区目录的文档不再视为"不适用"，仅黑名单目录禁用
    if (folder && this.blacklist.isBlacklisted(folder.uri.fsPath)) {
      return {
        kind: 'disabled' as const,
        tooltipOverride: `工作区目录「${folder.name}」在黑名单中，检测已禁用`,
      };
    }
    if (!cfg.languageModes.includes(doc.languageId)) {
      return { kind: 'notApplicable' as const, detail: lexDetail };
    }
    const lex = this.getLexiconForDocument(doc);
    if (lex && lex.status === 'error') {
      return { kind: 'lexiconError' as const, detail: lex.errorMessage ?? lexDetail };
    }
    if (!lex || lex.status !== 'ready') {
      return { kind: 'unconfigured' as const, detail: lexDetail };
    }
    if (this.scanningUris.has(doc.uri.toString())) {
      return { kind: 'scanning' as const, detail: lexDetail };
    }
    const cache = this.caches.get(doc.uri.toString());
    const total = cache ? cache.totalHits() : 0;
    if (cache && cache.truncated) {
      return {
        kind: 'truncated' as const,
        hitCount: cfg.maxDiagnosticsPerDocument,
        detail: lexDetail,
      };
    }
    if (total > 0) {
      return { kind: 'hits' as const, hitCount: total, detail: lexDetail };
    }
    return { kind: 'clean' as const, detail: lexDetail };
  }

  private lexiconDetailText(): string {
    const cfg = loadConfig();
    const parts: string[] = [`语言模式：${cfg.languageModes.join(', ')}`];
    for (const lex of this.lexiconStates) {
      if (lex.status === 'ready') {
        parts.push(
          `词库：${lex.wordsFileLabel}（${lex.wordCount} 词条）${lex.disabled ? '【目录已禁用】' : ''}`
        );
      } else if (lex.status === 'error' && lex.errorMessage) {
        parts.push(`错误：${lex.errorMessage}`);
      }
    }
    return parts.join('\n');
  }
}
