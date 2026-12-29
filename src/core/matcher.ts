/**
 * 词库匹配器（纯逻辑）。
 *
 * - 内部持有 Aho-Corasick 自动机，词条按 caseSensitive 决定是否大小写归一化。
 * - 超长行按 maxSegment 分段扫描：窗口间重叠 maxWordLen-1 个字符，
 *   跨越分段边界的词条归前一个窗口；完全落在重叠区的词条由
 *   (start, end, word) 去重，每处命中只报一次。
 */

import { AhoCorasick } from './ahoCorasick.ts';
import type { SerializedAutomaton, TextMatch } from './ahoCorasick.ts';

export interface LexiconMatcher {
  /** 词条数（归一化去重后） */
  readonly wordCount: number;
  /** 最长词条长度 */
  readonly longestWord: number;
  /** 在单行文本上搜索全部匹配（列偏移与原始文本一致） */
  searchLine(text: string, maxSegment: number): TextMatch[];
}

/** 由已构建（或已反序列化）的自动机包装出 LexiconMatcher */
export function matcherFromAutomaton(
  automaton: AhoCorasick,
  caseSensitive: boolean
): LexiconMatcher {
  const normalizeText = (t: string): string => (caseSensitive ? t : t.toLowerCase());

  return {
    wordCount: automaton.patternCount,
    longestWord: automaton.longestPattern,

    searchLine(text: string, maxSegment: number): TextMatch[] {
      if (automaton.patternCount === 0 || text.length === 0) return [];
      const segment = Math.max(1, maxSegment);
      if (text.length <= segment) {
        return automaton.search(normalizeText(text));
      }
      const overlap = Math.max(0, automaton.longestPattern - 1);
      const step = segment;
      const out: TextMatch[] = [];
      // 分段窗口间存在重叠区：完全落在重叠区内的词条会被相邻两个窗口
      // 各报一次，此处按 (start, end, word) 去重，保证每处命中只报一次
      const seen = new Set<string>();
      for (let offset = 0; offset < text.length; offset += step) {
        const end = Math.min(text.length, offset + step + overlap);
        const piece = normalizeText(text.substring(offset, end));
        for (const m of automaton.search(piece)) {
          const gStart = m.start + offset;
          const gEnd = m.end + offset;
          const key = `${gStart}:${gEnd}:${m.word}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ start: gStart, end: gEnd, word: m.word });
        }
        if (end >= text.length) break;
      }
      return out;
    },
  };
}

export function createMatcher(rawWords: string[], caseSensitive: boolean): LexiconMatcher {
  const automaton = new AhoCorasick(normalizeWords(rawWords, caseSensitive));
  return matcherFromAutomaton(automaton, caseSensitive);
}

/** 词条归一化 + 去重（保持首次出现顺序），供构建与持久化写回共用 */
export function normalizeWords(rawWords: string[], caseSensitive: boolean): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawWords) {
    const w = caseSensitive ? raw : raw.toLowerCase();
    if (w.length > 0 && !seen.has(w)) {
      seen.add(w);
      normalized.push(w);
    }
  }
  return normalized;
}

/** 从序列化数据恢复 LexiconMatcher（持久化缓存命中时使用，避免重建自动机） */
export function matcherFromSerialized(
  data: SerializedAutomaton,
  caseSensitive: boolean
): LexiconMatcher {
  return matcherFromAutomaton(AhoCorasick.deserialize(data), caseSensitive);
}
