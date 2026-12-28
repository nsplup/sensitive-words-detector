/**
 * 词库匹配器（纯逻辑）。
 *
 * - 内部持有 Aho-Corasick 自动机，词条按 caseSensitive 决定是否大小写归一化。
 * - 超长行按 maxSegment 分段扫描：窗口间重叠 maxWordLen-1 个字符，
 *   保证跨越分段边界的词条恰好被计入一次（归前一个窗口），不产生重复匹配。
 */

import { AhoCorasick } from './ahoCorasick.ts';
import type { TextMatch } from './ahoCorasick.ts';

export interface LexiconMatcher {
  /** 词条数（归一化去重后） */
  readonly wordCount: number;
  /** 最长词条长度 */
  readonly longestWord: number;
  /** 在单行文本上搜索全部匹配（列偏移与原始文本一致） */
  searchLine(text: string, maxSegment: number): TextMatch[];
}

export function createMatcher(rawWords: string[], caseSensitive: boolean): LexiconMatcher {
  // 归一化 + 去重，保持首次出现顺序
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawWords) {
    const w = caseSensitive ? raw : raw.toLowerCase();
    if (w.length > 0 && !seen.has(w)) {
      seen.add(w);
      normalized.push(w);
    }
  }
  const automaton = new AhoCorasick(normalized);
  const normalizeText = (t: string): string => (caseSensitive ? t : t.toLowerCase());

  return {
    wordCount: automaton.patternCount,
    longestWord: automaton.longestPattern,

    searchLine(text: string, maxSegment: number): TextMatch[] {
      if (normalized.length === 0 || text.length === 0) return [];
      const segment = Math.max(1, maxSegment);
      if (text.length <= segment) {
        return automaton.search(normalizeText(text));
      }
      const overlap = Math.max(0, automaton.longestPattern - 1);
      const step = segment;
      const out: TextMatch[] = [];
      for (let offset = 0; offset < text.length; offset += step) {
        const end = Math.min(text.length, offset + step + overlap);
        const piece = normalizeText(text.substring(offset, end));
        for (const m of automaton.search(piece)) {
          out.push({ start: m.start + offset, end: m.end + offset, word: m.word });
        }
        if (end >= text.length) break;
      }
      return out;
    },
  };
}
