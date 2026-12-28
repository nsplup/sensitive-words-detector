import * as vscode from 'vscode';
import * as path from 'path';
import { createMatcher } from './core/matcher.ts';
import type { LexiconMatcher } from './core/matcher.ts';
import { parseReplacements, parseWords, normalizeReplacementMap } from './core/lexicon.ts';
import type { Logger } from './logger.ts';

export type LexiconStatus = 'unconfigured' | 'ready' | 'error';

export interface FolderLexicon {
  /** 规范化后的文件夹路径 */
  folderKey: string;
  wordsUri: vscode.Uri | null;
  replacementsUri: vscode.Uri | null;
  /** 词条数 */
  wordCount: number;
  /** 规范化词条 → 原始词条（用于诊断消息展示） */
  displayWords: Map<string, string>;
  /** 规范化词条 → 替换词 */
  replacementMap: Map<string, string>;
  matcher: LexiconMatcher | null;
  status: LexiconStatus;
  errorMessage: string | null;
  /** 供 StatusBar 展示的词库路径描述 */
  wordsFileLabel: string;
  /** 目录是否在黑名单中（仅影响展示与启用判断，词库信息仍保留） */
  disabled: boolean;
}

interface MatcherCacheEntry {
  key: string;
  matcher: LexiconMatcher;
}

/**
 * 词库加载器：
 * - 每个 workspace folder 独立加载；
 * - 自动机按 {路径, mtime, caseSensitive} 缓存，词库未变不重建；
 * - 加载失败不抛异常，返回 error 状态，保留旧词库由调用方决定。
 */
export class LexiconLoader {
  /** 自动机构建缓存，容量很小（多根工作区场景） */
  private readonly matcherCache = new Map<string, MatcherCacheEntry>();

  constructor(private readonly logger: Logger) {}

  /** 解析配置路径；相对路径按 folder 解析，无 folder 的相对路径返回 null */
  resolveFileUri(folder: vscode.Uri | undefined, configured: string): vscode.Uri | null {
    const trimmed = configured.trim();
    if (trimmed.length === 0) return null;
    if (path.isAbsolute(trimmed)) {
      return vscode.Uri.file(trimmed);
    }
    if (!folder) {
      this.logger.warn('词库路径为相对路径且当前无工作区，跳过加载');
      return null;
    }
    return vscode.Uri.joinPath(folder, trimmed);
  }

  /** 加载单个工作区目录的词库。失败时返回 error 状态（含错误信息） */
  async loadFolder(
    folder: vscode.Uri,
    config: { wordsFile: string; replacementsFile: string; caseSensitive: boolean }
  ): Promise<FolderLexicon> {
    const folderKey = path.resolve(folder.fsPath);
    const base: FolderLexicon = {
      folderKey,
      wordsUri: null,
      replacementsUri: null,
      wordCount: 0,
      displayWords: new Map<string, string>(),
      replacementMap: new Map<string, string>(),
      matcher: null,
      status: 'unconfigured',
      errorMessage: null,
      wordsFileLabel: '',
      disabled: false,
    };

    const wordsUri = this.resolveFileUri(folder, config.wordsFile);
    if (!wordsUri) {
      return base; // 未配置：unconfigured
    }
    base.wordsUri = wordsUri;
    base.wordsFileLabel = wordsUri.fsPath;

    let wordsContent: string;
    try {
      const bytes = await vscode.workspace.fs.readFile(wordsUri);
      wordsContent = Buffer.from(bytes).toString('utf-8');
    } catch (err) {
      base.status = 'error';
      base.errorMessage = `敏感词词库不存在或无法读取：${wordsUri.fsPath}`;
      this.logger.error(base.errorMessage, err);
      return base;
    }

    const t0 = performance.now();
    const parsed = parseWords(wordsContent);
    const loadMs = performance.now() - t0;
    for (const w of parsed.warnings) {
      this.logger.warn(`词库解析警告（${wordsUri.fsPath}）：${w}`);
    }
    if (parsed.words.length === 0) {
      base.wordsFileLabel = wordsUri.fsPath;
      base.errorMessage = '敏感词词库为空';
      this.logger.warn(`词库为空：${wordsUri.fsPath}`);
      return base;
    }
    base.wordCount = parsed.words.length;

    // 构建自动机（带缓存）
    let mtimeMs = 0;
    try {
      const stat = await vscode.workspace.fs.stat(wordsUri);
      mtimeMs = stat.mtime;
    } catch {
      mtimeMs = 0;
    }
    const cacheKey = `${wordsUri.fsPath}|${mtimeMs}|${config.caseSensitive ? 1 : 0}`;
    const cached = this.matcherCache.get(wordsUri.fsPath);
    let matcher: LexiconMatcher;
    if (cached && cached.key === cacheKey) {
      matcher = cached.matcher;
      this.logger.info('词库未变化，复用已缓存的匹配自动机');
    } else {
      const tBuild = performance.now();
      matcher = createMatcher(parsed.words, config.caseSensitive);
      this.logger.timing(`自动机构建（${matcher.wordCount} 词条）`, performance.now() - tBuild);
      this.matcherCache.set(wordsUri.fsPath, { key: cacheKey, matcher });
      this.evictMatcherCache();
    }

    // 词条展示映射（规范化 → 原始词条）
    const displayWords = new Map<string, string>();
    for (const w of parsed.words) {
      const key = config.caseSensitive ? w : w.toLowerCase();
      displayWords.set(key, w);
    }

    // 替换词库
    let replacementMap = new Map<string, string>();
    const replacementsUri = this.resolveFileUri(folder, config.replacementsFile);
    if (replacementsUri) {
      base.replacementsUri = replacementsUri;
      try {
        const bytes = await vscode.workspace.fs.readFile(replacementsUri);
        const rp = parseReplacements(Buffer.from(bytes).toString('utf-8'));
        for (const w of rp.warnings) {
          this.logger.warn(`替换词库解析警告（${replacementsUri.fsPath}）：${w}`);
        }
        replacementMap = normalizeReplacementMap(rp.map, config.caseSensitive);
      } catch {
        // 配置了替换词库但不存在：警告但不阻塞
        this.logger.warn(`替换词库不存在，忽略（${replacementsUri.fsPath}）`);
      }
    }

    base.displayWords = displayWords;
    base.replacementMap = replacementMap;
    base.matcher = matcher;
    base.status = 'ready';
    this.logger.timing(`词库加载（${parsed.words.length} 词条）`, loadMs);
    return base;
  }

  private evictMatcherCache(): void {
    // 保留最近使用的 8 个
    while (this.matcherCache.size > 8) {
      const oldest = this.matcherCache.keys().next();
      if (oldest.done) break;
      this.matcherCache.delete(oldest.value);
    }
  }
}
