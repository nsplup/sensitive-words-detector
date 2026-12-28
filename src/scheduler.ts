import type { Logger } from './logger.ts';

/**
 * 扫描调度器：
 * - 每文档维护取消令牌，重复提交自动取消上一次；
 * - 并发队列限制同时扫描的文档数；
 * - 任务完成后自动驱动队列。
 */
export interface ScanToken {
  readonly isCancelled: boolean;
  cancel(): void;
}

class SimpleToken implements ScanToken {
  private cancelled = false;

  get isCancelled(): boolean {
    return this.cancelled;
  }

  cancel(): void {
    this.cancelled = true;
  }
}

interface QueueItem {
  key: string;
  token: SimpleToken;
  run: (token: ScanToken) => Promise<void>;
}

export class ScanScheduler {
  private queue: QueueItem[] = [];
  private running = new Map<string, QueueItem>();
  private runningCount = 0;
  private disposed = false;
  private maxConcurrent: number;
  private readonly logger: Logger | undefined;

  constructor(maxConcurrent: number, logger?: Logger) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.logger = logger;
  }

  setMaxConcurrent(n: number): void {
    this.maxConcurrent = Math.max(1, n);
    this.pump();
  }

  /** 提交任务；同 key 的进行中/排队任务先取消 */
  submit(key: string, run: (token: ScanToken) => Promise<void>): void {
    if (this.disposed) return;
    this.cancel(key);
    this.queue.push({ key, token: new SimpleToken(), run });
    this.pump();
  }

  cancel(key: string): void {
    const active = this.running.get(key);
    if (active) {
      active.token.cancel();
      this.running.delete(key);
    }
    if (this.queue.some((i) => i.key === key)) {
      this.queue = this.queue.filter((i) => {
        if (i.key === key) {
          i.token.cancel();
          return false;
        }
        return true;
      });
    }
  }

  cancelAll(): void {
    for (const item of this.running.values()) item.token.cancel();
    for (const item of this.queue) item.token.cancel();
    this.running.clear();
    this.queue = [];
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get runningCountValue(): number {
    return this.runningCount;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAll();
  }

  private pump(): void {
    while (!this.disposed && this.runningCount < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) break;
      this.runningCount++;
      this.running.set(item.key, item);
      void item
        .run(item.token)
        .catch((err: unknown) => {
          this.logger?.error(`扫描任务失败（${item.key}）`, err);
        })
        .finally(() => {
          if (this.running.get(item.key) === item) this.running.delete(item.key);
          this.runningCount--;
          this.pump();
        });
    }
  }
}
