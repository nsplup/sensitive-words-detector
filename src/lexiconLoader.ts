import * as vscode from 'vscode';
import { AhoCorasick } from './core/ahoCorasick.ts';
import { normalizeWords, matcherFromAutomaton } from './core/matcher.ts';
import type { LexiconMatcher } from './core/matcher.ts';
import { parseReplacements, parseWords, normalizeReplacementMap } from './core/lexicon.ts';
import { MatcherCacheStore } from './matcherCacheStore.ts';
import type { MatcherCacheKey } from './matcherCacheStore.ts';
import type { Logger } from './logger.ts';

export type LexiconStatus = 'unconfigured' | 'ready' | 'error';

/** 全局词库条目的固定 key（词库不再按工作区目录加载） */
export const GLOBAL_LEXICON_KEY = '__global__';

export interface FolderLexicon {
  /** 词库条目标识（全局词库固定为 GLOBAL_LEXICON_KEY） */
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
}

interface MatcherCacheEntry {
  key: string;
  matcher: LexiconMatcher;
}

/**
 * 词库加载器：
 * - 词库只从全局配置加载（与工作区无关），仅接受绝对路径，相对路径直接跳出；
 * - 自动机按 {路径, mtime, caseSensitive} 缓存（内存热缓存 + globalStorage 持久化），
 *   词库未变不重建；
 * - 加载失败不抛异常，返回 error 状态，保留旧词库由调用方决定。
 */
export class LexiconLoader {
  /** 自动机构建内存缓存（L1 热缓存，容量很小） */
  private readonly matcherCache = new Map<string, MatcherCacheEntry>();
  /** 自动机持久化缓存（L2，跨窗口重启有效） */
  private readonly persistentCache: MatcherCacheStore | null;

  constructor(
    globalStorageUri: vscode.Uri | undefined,
    private readonly logger: Logger
  ) {
    this.persistentCache = globalStorageUri
      ? new MatcherCacheStore(globalStorageUri, logger)
      : null;
  }

  /**
   * 解析配置路径：仅接受绝对路径；相对路径（无论有无工作区）直接跳出。
   * 返回 null 表示该路径不可用。
   */
  resolveFileUri(configured: string): vscode.Uri | null {
    const trimmed = configured.trim();
    if (trimmed.length === 0) return null;
    if (!/^[a-zA-Z]:[\\/]/.test(trimmed) && trimmed[0] !== '/' && trimmed[0] !== '\\') {
      this.logger.warn(`词库路径为相对路径，已跳过（仅支持绝对路径）：${trimmed}`);
      return null;
    }
    return vscode.Uri.file(trimmed);
  }

  /** 加载全局词库。失败时返回 error 状态（含错误信息） */
  async load(config: {
    wordsFile: string;
    replacementsFile: string;
    caseSensitive: boolean;
  }): Promise<FolderLexicon> {
    const base: FolderLexicon = {
      folderKey: GLOBAL_LEXICON_KEY,
      wordsUri: null,
      replacementsUri: null,
      wordCount: 0,
      displayWords: new Map<string, string>(),
      replacementMap: new Map<string, string>(),
      matcher: null,
      status: 'unconfigured',
      errorMessage: null,
      wordsFileLabel: '',
    };

    const wordsUri = this.resolveFileUri(config.wordsFile);
    if (!wordsUri) {
      return base; // 未配置或相对路径：unconfigured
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

    // 构建自动机（内存热缓存 + 持久化缓存）
    let mtimeMs = 0;
    try {
      const stat = await vscode.workspace.fs.stat(wordsUri);
      mtimeMs = stat.mtime;
    } catch {
      mtimeMs = 0;
    }
    const cacheKey: MatcherCacheKey = {
      fsPath: wordsUri.fsPath,
      mtimeMs,
      caseSensitive: config.caseSensitive,
    };
    const keyString = `${cacheKey.fsPath}|${cacheKey.mtimeMs}|${cacheKey.caseSensitive ? 1 : 0}`;
    const cached = this.matcherCache.get(wordsUri.fsPath);
    let matcher: LexiconMatcher;
    if (cached && cached.key === keyString) {
      matcher = cached.matcher;
      this.logger.info('词库未变化，复用内存中已缓存的匹配自动机');
    } else {
      const persisted = this.persistentCache
        ? await this.persistentCache.get(cacheKey)
        : null;
      if (persisted) {
        matcher = persisted;
      } else {
        const tBuild = performance.now();
        const automaton = new AhoCorasick(normalizeWords(parsed.words, config.caseSensitive));
        matcher = matcherFromAutomaton(automaton, config.caseSensitive);
        this.logger.timing(`自动机构建（${matcher.wordCount} 词条）`, performance.now() - tBuild);
        // 构建完成后异步写回持久化缓存，词库未变时下次启动免重建
        this.persistentCache?.put(cacheKey, automaton);
      }
      this.matcherCache.set(wordsUri.fsPath, { key: keyString, matcher });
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
    const replacementsUri = this.resolveFileUri(config.replacementsFile);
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
