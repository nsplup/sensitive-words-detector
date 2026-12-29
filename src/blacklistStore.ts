import * as vscode from 'vscode';
import { normalizeDir } from './core/blacklist.ts';

/**
 * 黑名单持久化：context.globalState，跨工作区的内部安全配置。
 * key：sensitiveWords.blacklist.v1，值：规范化后的绝对目录路径列表。
 */
const STORAGE_KEY = 'sensitiveWords.blacklist.v1';

/** 黑名单变化事件载荷：增/删/清空三类 */
export interface BlacklistChange {
  /** 新加入的目录（已规范化） */
  added?: string;
  /** 被移除的目录（已规范化） */
  removed?: string;
  /** 是否清空了整个黑名单 */
  cleared?: boolean;
}

export class BlacklistStore implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<BlacklistChange>();

  /** 黑名单变化事件（增/删/清空后触发） */
  readonly onDidChange = this.emitter.event;

  /** 规范化后的黑名单缓存（变更时失效），避免每次匹配重复 resolve */
  private normalizedCache: string[] | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {}

  list(): string[] {
    return this.context.globalState.get<string[]>(STORAGE_KEY, []);
  }

  /** 取规范化后的黑名单列表（带缓存） */
  private normalized(): string[] {
    if (this.normalizedCache === null) {
      this.normalizedCache = this.list().map((p) => normalizeDir(p));
    }
    return this.normalizedCache;
  }

  /** 加入黑名单；已存在返回 false */
  add(fsPath: string): boolean {
    const normalized = normalizeDir(fsPath);
    if (this.normalized().includes(normalized)) return false;
    const list = this.list();
    list.push(normalized);
    void this.context.globalState.update(STORAGE_KEY, list);
    this.normalizedCache = null;
    this.emitter.fire({ added: normalized });
    return true;
  }

  /** 从黑名单移除；不存在返回 false */
  remove(fsPath: string): boolean {
    const normalized = normalizeDir(fsPath);
    const list = this.list();
    const idx = list.indexOf(normalized);
    if (idx < 0) return false;
    list.splice(idx, 1);
    void this.context.globalState.update(STORAGE_KEY, list);
    this.normalizedCache = null;
    this.emitter.fire({ removed: normalized });
    return true;
  }

  clear(): void {
    if (this.list().length === 0) return;
    void this.context.globalState.update(STORAGE_KEY, []);
    this.normalizedCache = null;
    this.emitter.fire({ cleared: true });
  }

  isBlacklisted(fsPath: string): boolean {
    return this.normalized().includes(normalizeDir(fsPath));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
