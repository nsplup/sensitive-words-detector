import * as vscode from 'vscode';
import { isBlacklisted, normalizeDir } from './core/blacklist.ts';

/**
 * 黑名单持久化：context.globalState，跨工作区的内部安全配置。
 * key：sensitiveWords.blacklist.v1，值：规范化后的绝对目录路径列表。
 */
const STORAGE_KEY = 'sensitiveWords.blacklist.v1';

export class BlacklistStore implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();

  /** 黑名单变化事件（增/删/清空后触发） */
  readonly onDidChange = this.emitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  list(): string[] {
    return this.context.globalState.get<string[]>(STORAGE_KEY, []);
  }

  /** 加入黑名单；已存在返回 false */
  add(fsPath: string): boolean {
    const normalized = normalizeDir(fsPath);
    const list = this.list();
    if (list.includes(normalized)) return false;
    list.push(normalized);
    void this.context.globalState.update(STORAGE_KEY, list);
    this.emitter.fire();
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
    this.emitter.fire();
    return true;
  }

  clear(): void {
    if (this.list().length === 0) return;
    void this.context.globalState.update(STORAGE_KEY, []);
    this.emitter.fire();
  }

  isBlacklisted(fsPath: string): boolean {
    return isBlacklisted(this.list(), fsPath);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
