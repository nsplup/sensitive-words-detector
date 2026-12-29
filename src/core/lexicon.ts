/**
 * 词库文件解析（纯逻辑）。
 *
 * 敏感词库：每行一个词条；trim 后忽略空行、去重；强制"不跨行"校验，
 * 含换行符残留的词条按行拆分并告警。
 *
 * 替换词库：每行"敏感词\t替换词"，按第一个制表符分割；无制表符的行视为
 * 无效行并告警跳过；右侧允许为空（替换为删除）；同一敏感词重复时以最后
 * 一条为准并告警。
 */

export interface WordsParseResult {
  words: string[];
  warnings: string[];
}

export interface ReplacementEntry {
  word: string;
  replacement: string;
}

export interface ReplacementsParseResult {
  entries: ReplacementEntry[];
  /** 归一化键 → 替换词 的映射（由调用方按大小写策略归一化 key） */
  map: Map<string, string>;
  warnings: string[];
}

const LINE_SPLIT = /\r?\n/;

function splitResidualNewlines(line: string): string[] {
  return line.split(/\r|\n/);
}

export function parseWords(content: string): WordsParseResult {
  const warnings: string[] = [];
  const seen = new Set<string>();
  const words: string[] = [];
  const rawLines = content.split(LINE_SPLIT);
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i];
    if (/[\r\n]/.test(line)) {
      const parts = splitResidualNewlines(line);
      warnings.push(`第 ${i + 1} 行包含换行符，已按行拆分为 ${parts.length} 个词条`);
      for (const part of parts) {
        addWord(part);
      }
      continue;
    }
    addWord(line);
  }

  function addWord(raw: string): void {
    const w = raw.trim();
    if (w.length === 0) return;
    if (seen.has(w)) return;
    seen.add(w);
    words.push(w);
  }

  return { words, warnings };
}

export function parseReplacements(content: string): ReplacementsParseResult {
  const warnings: string[] = [];
  const entries: ReplacementEntry[] = [];
  const map = new Map<string, string>();
  const lines = content.split(LINE_SPLIT);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) {
      warnings.push(`替换词库第 ${i + 1} 行缺少制表符分隔，已跳过`);
      continue;
    }
    let word = line.substring(0, tab).trim();
    if (/[\r\n]/.test(word)) {
      warnings.push(`替换词库第 ${i + 1} 行敏感词包含换行符，已跳过`);
      continue;
    }
    const replacement = line.substring(tab + 1).trim();
    if (word.length === 0) {
      warnings.push(`替换词库第 ${i + 1} 行敏感词为空，已跳过`);
      continue;
    }
    if (map.has(word)) {
      warnings.push(`替换词库第 ${i + 1} 行敏感词重复，以最后一条为准`);
    }
    map.set(word, replacement);
    entries.push({ word, replacement });
  }
  return { entries, map, warnings };
}

/**
 * 将替换映射归一化为匹配时的键空间（与 matcher 的大小写归一化策略一致）。
 */
export function normalizeReplacementMap(
  map: Map<string, string>,
  caseSensitive: boolean
): Map<string, string> {
  if (caseSensitive) return map;
  const out = new Map<string, string>();
  for (const [k, v] of map) {
    out.set(k.toLowerCase(), v);
  }
  return out;
}

/** 逐键比较两个替换映射内容是否一致（词库重载后判断是否需要重扫） */
export function replacementMapEquals(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}
