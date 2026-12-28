/**
 * 稀疏行缓存与增量更新（纯逻辑）。
 *
 * 前提：敏感词不跨行，因此每行匹配结果彼此独立，可按行缓存并局部重算。
 * 缓存只保存"有命中"的行（稀疏 Map），行号平移只遍历有命中的条目。
 */

export interface LineMatch {
  startCol: number;
  endCol: number;
  word: string;
}

export class DocumentLineCache {
  /** 行号 → 该行的命中列表（仅保存有命中的行） */
  readonly lines: Map<number, LineMatch[]> = new Map<number, LineMatch[]>();
  /** 缓存对应的文档版本 */
  version: number;
  /** 诊断截断标记 */
  truncated = false;

  constructor(version: number) {
    this.version = version;
  }

  setLine(line: number, matches: LineMatch[]): void {
    if (matches.length > 0) {
      this.lines.set(line, matches);
    } else {
      this.lines.delete(line);
    }
  }

  clear(): void {
    this.lines.clear();
    this.truncated = false;
  }

  /** 命中总数 */
  totalHits(): number {
    let n = 0;
    for (const matches of this.lines.values()) {
      n += matches.length;
    }
    return n;
  }
}

/**
 * 一次变更的描述（行坐标系，对齐 VSCode contentChanges 语义）。
 *
 * - 非空 range：替换旧文档 [startLine, endLine] 行（闭区间）；
 * - 空 range（纯插入）：在 startLine 行内某列插入，不消耗旧行；
 * - newLineCount：替换/插入文本中的换行符数量（k），文本占据 k+1 行，
 *   最后一行与原有内容合并。
 */
export interface ChangeSpec {
  startLine: number;
  endLine: number;
  /** 文本中的换行符数量 */
  newLineCount: number;
  /** 是否为纯插入（range 为空） */
  isEmpty: boolean;
}

/** 计算替换/插入文本中的换行符数量 */
export function newLineCountOf(text: string): number {
  if (text.length === 0) return 0;
  return text.split('\n').length - 1;
}

/** 单个变更导致的行号偏移量 */
export function deltaOf(c: ChangeSpec): number {
  return c.isEmpty ? c.newLineCount : c.newLineCount - (c.endLine - c.startLine);
}

/** 单个变更在旧文档中覆盖的行数 */
function oldSpanOf(c: ChangeSpec): number {
  return c.isEmpty ? 0 : c.endLine - c.startLine + 1;
}

/**
 * 判断是否满足增量条件：
 * - 变更数量有限（≤ maxChanges）；
 * - 单个变更不得覆盖文档的大部分区域（行跨度 > 文档一半则回退全量）。
 */
export function canApplyIncremental(
  changes: ChangeSpec[],
  oldLineCount: number,
  maxChanges: number
): boolean {
  if (changes.length === 0) return true;
  if (changes.length > maxChanges) return false;
  if (oldLineCount <= 0) return true;
  for (const c of changes) {
    const span = oldSpanOf(c);
    if (span > oldLineCount / 2 && oldLineCount > 4) return false;
  }
  return true;
}

/**
 * 按时间顺序应用一批增量变更（两阶段算法）。
 *
 * VSCode 的 contentChanges 为"顺序坐标"：每个 change 的 range 相对其前序
 * change 应用后的文档。变更按发生顺序传入（事件内按文档顺序、事件间按时间序）。
 *
 * 阶段一（结构更新）：逐个 change 删除受影响行条目并平移后续条目，
 *   缓存始终处于"当前已应用变更"的文档状态坐标系。
 * 阶段二（重算）：把每个 change 的新受影响行号加上"后续上方变更"的累计
 *   平移量，映射到最终文档坐标后统一重算，保证读取的文本正确。
 */
export function applyIncremental(
  cache: DocumentLineCache,
  changes: ChangeSpec[],
  getLine: (line: number) => string | null,
  matchLine: (text: string) => LineMatch[]
): void {
  // ---- 阶段一：结构更新 ----
  const deltas: number[] = [];
  const newRanges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    deltas.push(deltaOf(c));
    if (c.startLine < 0) {
      newRanges.push({ start: -1, end: -1 });
      continue;
    }
    const delta = deltaOf(c);
    if (cache.lines.size > 0) {
      const shifted = new Map<number, LineMatch[]>();
      for (const [line, matches] of cache.lines) {
        if (c.isEmpty) {
          // 纯插入：该行及之后的所有行整体下移 delta
          if (line >= c.startLine) {
            shifted.set(line + delta, matches);
          } else {
            shifted.set(line, matches);
          }
        } else if (line < c.startLine) {
          shifted.set(line, matches);
        } else if (line > c.endLine) {
          shifted.set(line + delta, matches);
        }
        // 非空 range：startLine..endLine 之间的条目被删除
      }
      cache.lines.clear();
      for (const [line, matches] of shifted) {
        cache.lines.set(line, matches);
      }
    }
    newRanges.push({ start: c.startLine, end: c.startLine + c.newLineCount });
  }

  // ---- 阶段二：映射到最终坐标并重算 ----
  const affected = new Set<number>();
  for (let i = 0; i < changes.length; i++) {
    const { start, end } = newRanges[i];
    if (start < 0) continue;
    for (let line = start; line <= end; line++) {
      let finalLine = line;
      // 后续变更若位于该行上方，则该行在最终文档中的行号需叠加其平移量
      for (let j = i + 1; j < changes.length; j++) {
        const later = changes[j];
        if (later.startLine < 0) continue;
        const above = later.isEmpty ? line >= later.startLine : line > later.endLine;
        if (above) finalLine += deltas[j];
      }
      affected.add(finalLine);
    }
  }
  for (const line of affected) {
    const text = getLine(line);
    if (text === null) {
      cache.lines.delete(line);
      continue;
    }
    cache.setLine(line, matchLine(text));
  }
}

export interface HitItem {
  line: number;
  startCol: number;
  endCol: number;
  word: string;
}

export interface CollectResult {
  hits: HitItem[];
  /** 截断前的命中总数 */
  total: number;
  truncated: boolean;
}

/**
 * 从缓存收集全部命中，按行号升序、行内按起始列升序排列；
 * 超过 max 时截断并标记 truncated。
 */
export function collectHits(cache: DocumentLineCache, max: number): CollectResult {
  const items: HitItem[] = [];
  for (const [line, matches] of cache.lines) {
    for (const m of matches) {
      items.push({ line, startCol: m.startCol, endCol: m.endCol, word: m.word });
    }
  }
  items.sort((a, b) => (a.line - b.line) || (a.startCol - b.startCol));
  const total = items.length;
  const limit = Math.max(1, max);
  if (total > limit) {
    return { hits: items.slice(0, limit), total, truncated: true };
  }
  return { hits: items, total, truncated: false };
}

/**
 * 简单 LRU 跟踪器：容量超限时淘汰最久未访问的 key。
 */
export class LruTracker<K> {
  private order = new Map<K, true>();
  private capacity: number;
  private onEvict: (key: K) => void;

  constructor(capacity: number, onEvict: (key: K) => void) {
    this.capacity = Math.max(1, capacity);
    this.onEvict = onEvict;
  }

  touch(key: K): void {
    if (this.order.has(key)) {
      this.order.delete(key);
    }
    this.order.set(key, true);
    this.evictOverflow();
  }

  delete(key: K): void {
    this.order.delete(key);
  }

  clear(): void {
    this.order.clear();
  }

  get size(): number {
    return this.order.size;
  }

  private evictOverflow(): void {
    while (this.order.size > this.capacity) {
      const oldest = this.order.keys().next();
      if (oldest.done) break;
      this.order.delete(oldest.value);
      this.onEvict(oldest.value);
    }
  }
}
