/**
 * Aho-Corasick 多模式匹配自动机（纯逻辑，无外部依赖）。
 *
 * 单次扫描复杂度 O(text.length + matches)。
 * 支持重叠/嵌套词条：如词库含 "hell" 与 "hello"，文本 "hello" 会同时报告两个匹配。
 */

export interface TextMatch {
  /** 匹配起始列（0 基，字符索引） */
  start: number;
  /** 匹配结束列（不含） */
  end: number;
  /** 命中的词条（自动机构建时使用的规范化形式） */
  word: string;
}

interface AcNode {
  children: Map<string, number>;
  fail: number;
  /** 以该节点结尾的模式索引（含 fail 链合并，保证遍历时一次性收集全部输出） */
  output: number[];
}

/** 自动机的扁平序列化结构（用于持久化缓存） */
export interface SerializedAutomaton {
  patterns: string[];
  /** 节点数组：c 为 [字符, 子节点编号] 列表，f 为 fail 指针，o 为合并后的输出模式索引 */
  nodes: Array<{ c: Array<[string, number]>; f: number; o: number[] }>;
}

export class AhoCorasick {
  private readonly nodes: AcNode[] = [this.newNode()];
  private readonly patterns: string[];
  private readonly maxPatternLength: number;

  constructor(patterns: string[]) {
    this.patterns = patterns;
    let maxLen = 0;
    for (let i = 0; i < patterns.length; i++) {
      const p = patterns[i];
      if (p.length > 0) {
        this.insert(p, i);
        if (p.length > maxLen) maxLen = p.length;
      }
    }
    this.maxPatternLength = maxLen;
    this.buildFailLinks();
  }

  get patternCount(): number {
    return this.patterns.length;
  }

  get longestPattern(): number {
    return this.maxPatternLength;
  }

  private newNode(): AcNode {
    return { children: new Map<string, number>(), fail: 0, output: [] };
  }

  private insert(pattern: string, index: number): void {
    let node = 0;
    // 按 UTF-16 代码单元拆分，与 search 的 text[i] 保持一致，
    // 保证含代理对（emoji / CJK 扩展区）的词条可正常匹配
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i];
      let next = this.nodes[node].children.get(ch);
      if (next === undefined) {
        next = this.nodes.length;
        this.nodes.push(this.newNode());
        this.nodes[node].children.set(ch, next);
      }
      node = next;
    }
    this.nodes[node].output.push(index);
  }

  private buildFailLinks(): void {
    const queue: number[] = [];
    // 深度为 1 的节点 fail 指向根
    for (const child of this.nodes[0].children.values()) {
      this.nodes[child].fail = 0;
      queue.push(child);
    }
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      // fail 存的是节点编号，需先取节点对象
      const failNode = this.nodes[this.nodes[current].fail];
      // 合并 fail 链的输出，search 时无需再沿 fail 链回溯
      const merged = this.nodes[current].output.concat(failNode.output);
      this.nodes[current].output = merged;
      for (const [ch, child] of this.nodes[current].children) {
        let f = this.nodes[current].fail;
        while (f !== 0 && !this.nodes[f].children.has(ch)) {
          f = this.nodes[f].fail;
        }
        const failNext = this.nodes[f].children.get(ch);
        this.nodes[child].fail = failNext !== undefined && failNext !== child ? failNext : 0;
        queue.push(child);
      }
    }
  }

  /** 序列化为可持久化的扁平结构 */
  serialize(): SerializedAutomaton {
    return {
      patterns: [...this.patterns],
      nodes: this.nodes.map((n) => ({
        c: [...n.children],
        f: n.fail,
        o: [...n.output],
      })),
    };
  }

  /** 从 serialize 的产物恢复自动机（不重建结构，直接还原字段） */
  static deserialize(data: SerializedAutomaton): AhoCorasick {
    const ac = Object.create(AhoCorasick.prototype) as AhoCorasick;
    (ac as unknown as { patterns: string[] }).patterns = data.patterns;
    (ac as unknown as { maxPatternLength: number }).maxPatternLength = data.patterns.reduce(
      (m, p) => (p.length > m ? p.length : m),
      0
    );
    const nodes: AcNode[] =
      data.nodes.length > 0
        ? data.nodes.map((n) => ({
            children: new Map(n.c),
            fail: n.f,
            output: [...n.o],
          }))
        : [{ children: new Map<string, number>(), fail: 0, output: [] }];
    (ac as unknown as { nodes: AcNode[] }).nodes = nodes;
    return ac;
  }

  /** 在规范化后的文本上搜索全部匹配（按 end 列升序返回） */
  search(text: string): TextMatch[] {
    const out: TextMatch[] = [];
    if (this.patterns.length === 0 || text.length === 0) return out;
    let node = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      // 沿 fail 链回退直到找到可转移状态或到达根
      while (node !== 0 && !this.nodes[node].children.has(ch)) {
        node = this.nodes[node].fail;
      }
      const next = this.nodes[node].children.get(ch);
      node = next === undefined ? 0 : next;
      const outputs = this.nodes[node].output;
      for (let k = 0; k < outputs.length; k++) {
        const len = this.patterns[outputs[k]].length;
        out.push({ start: i - len + 1, end: i + 1, word: this.patterns[outputs[k]] });
      }
    }
    return out;
  }
}
