import * as vscode from 'vscode';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { matcherFromSerialized } from './core/matcher.ts';
import type { LexiconMatcher } from './core/matcher.ts';
import type { SerializedAutomaton } from './core/ahoCorasick.ts';
import type { AhoCorasick } from './core/ahoCorasick.ts';
import type { Logger } from './logger.ts';

/**
 * Aho-Corasick 自动机持久化缓存：
 * - 存储位置：globalStorage/automaton-cache/，条目文件名 = 词库路径 sha256 前缀；
 * - 缓存键 = {词库路径, mtime, caseSensitive} + 序列化格式版本，任一变化即失效；
 * - 读盘命中时反序列化恢复自动机，避免重建；写回异步执行，失败仅记日志；
 * - 条目上限 8 个，超出按文件 mtime（最近使用）淘汰最旧条目。
 */

const CACHE_DIR = 'automaton-cache';
const CACHE_VERSION = 1;
const MAX_ENTRIES = 8;

export interface MatcherCacheKey {
  fsPath: string;
  mtimeMs: number;
  caseSensitive: boolean;
}

interface CacheEntryFile {
  version: number;
  key: MatcherCacheKey;
  automaton: SerializedAutomaton;
}

function cacheKeyString(key: MatcherCacheKey): string {
  return `${key.fsPath}|${key.mtimeMs}|${key.caseSensitive ? 1 : 0}`;
}

export class MatcherCacheStore {
  constructor(
    private readonly globalStorageUri: vscode.Uri,
    private readonly logger: Logger
  ) {}

  private cacheDirUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.globalStorageUri, CACHE_DIR);
  }

  private entryFileUri(key: MatcherCacheKey): vscode.Uri {
    const digest = crypto
      .createHash('sha256')
      .update(cacheKeyString(key))
      .digest('hex')
      .slice(0, 24);
    return vscode.Uri.joinPath(this.cacheDirUri(), `${digest}.json`);
  }

  /** 查找持久化缓存；命中返回反序列化后的 matcher，未命中返回 null */
  async get(key: MatcherCacheKey): Promise<LexiconMatcher | null> {
    const fileUri = this.entryFileUri(key);
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(fileUri);
    } catch {
      return null; // 不存在或不可读，视为未命中
    }
    try {
      const entry = JSON.parse(Buffer.from(bytes).toString('utf-8')) as CacheEntryFile;
      if (
        entry.version !== CACHE_VERSION ||
        entry.key.fsPath !== key.fsPath ||
        entry.key.mtimeMs !== key.mtimeMs ||
        entry.key.caseSensitive !== key.caseSensitive
      ) {
        return null; // 键不匹配：词库已变化或配置变更
      }
      const matcher = matcherFromSerialized(entry.automaton, key.caseSensitive);
      this.logger.info(
        `命中自动机持久化缓存（${matcher.wordCount} 词条），跳过重建：${key.fsPath}`
      );
      // 更新条目 mtime 作为"最近使用"标记，供 LRU 淘汰参考
      this.touchEntry(fileUri);
      return matcher;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn(`自动机持久化缓存损坏，忽略（${detail}）：${key.fsPath}`);
      return null;
    }
  }

  /** 异步写回持久化缓存（fire-and-forget，失败仅记日志不影响功能） */
  put(key: MatcherCacheKey, automaton: AhoCorasick): void {
    void this.writeEntry(key, automaton).catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn(`自动机持久化缓存写入失败（${detail}）：${key.fsPath}`);
    });
  }

  private async writeEntry(key: MatcherCacheKey, automaton: AhoCorasick): Promise<void> {
    const entry: CacheEntryFile = {
      version: CACHE_VERSION,
      key,
      automaton: automaton.serialize(),
    };
    const fileUri = this.entryFileUri(key);
    await vscode.workspace.fs.createDirectory(this.cacheDirUri());
    await vscode.workspace.fs.writeFile(
      fileUri,
      Buffer.from(JSON.stringify(entry), 'utf-8')
    );
    await this.evict();
  }

  /** 异步更新条目文件 mtime（fire-and-forget，失败不影响功能） */
  private touchEntry(uri: vscode.Uri): void {
    const now = new Date();
    fs.promises.utimes(uri.fsPath, now, now).catch(() => {});
  }

  /** 条目超过上限时按文件 mtime 淘汰最旧的（最近写入或命中 touch 的时间） */
  private async evict(): Promise<void> {
    const dir = this.cacheDirUri();
    let entries: Array<[string, vscode.FileType]>;
    try {
      entries = await vscode.workspace.fs.readDirectory(dir);
    } catch {
      return;
    }
    const files = entries.filter(([name]) => name.endsWith('.json'));
    if (files.length <= MAX_ENTRIES) return;
    const withMtime: Array<{ uri: vscode.Uri; mtime: number }> = [];
    for (const [name] of files) {
      const uri = vscode.Uri.joinPath(dir, name);
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        withMtime.push({ uri, mtime: stat.mtime });
      } catch {
        // 文件可能刚被删除，跳过
      }
    }
    withMtime.sort((a, b) => a.mtime - b.mtime);
    const excess = withMtime.length - MAX_ENTRIES;
    for (let i = 0; i < excess; i++) {
      try {
        await vscode.workspace.fs.delete(withMtime[i].uri);
        this.logger.info(`自动机持久化缓存超出上限，淘汰：${withMtime[i].uri.fsPath}`);
      } catch {
        // 忽略删除失败
      }
    }
  }
}
