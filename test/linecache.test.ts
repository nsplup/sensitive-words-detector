import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DocumentLineCache,
  LruTracker,
  applyIncremental,
  canApplyIncremental,
  collectHits,
  newLineCountOf,
} from '../src/core/lineCache.ts';
import type { ChangeSpec, LineMatch } from '../src/core/lineCache.ts';

const WORDS = ['敏感词', 'badword'];

function matchWords(text: string): LineMatch[] {
  const out: LineMatch[] = [];
  for (const w of WORDS) {
    let idx = text.indexOf(w);
    while (idx >= 0) {
      out.push({ startCol: idx, endCol: idx + w.length, word: w });
      idx = text.indexOf(w, idx + w.length);
    }
  }
  out.sort((a, b) => a.startCol - b.startCol);
  return out;
}

function fullScan(lines: string[]): DocumentLineCache {
  const cache = new DocumentLineCache(0);
  lines.forEach((text, i) => cache.setLine(i, matchWords(text)));
  return cache;
}

interface EditSpec {
  startLine: number;
  endLine: number;
  text: string;
  /** 纯插入（VSCode 空 range），不消耗旧行 */
  insertion?: boolean;
}

/**
 * 模拟一次编辑：返回新行数组与 ChangeSpec（对齐 VSCode contentChanges 语义）。
 *
 * - 替换行内容（保留该行）：raw range 为 (start,0)-(end,行尾)，spec.endLine = end；
 * - 整行删除（含换行符）：raw range 为 (start,0)-(end+1,0)，spec.endLine = end+1；
 * - 纯插入：文本最后一段与原行内容合并（VSCode 在行首插入时原行下移）。
 */
function editDoc(
  lines: string[],
  edit: EditSpec
): { lines: string[]; spec: ChangeSpec } {
  const insertedLines = edit.text.length === 0 ? [] : edit.text.split('\n');
  let newLines: string[];
  let spec: ChangeSpec;
  if (edit.insertion) {
    const segments = edit.text.split('\n');
    newLines = [
      ...segments.slice(0, -1),
      segments[segments.length - 1] + lines[edit.startLine],
      ...lines.slice(edit.startLine + 1),
    ];
    spec = {
      startLine: edit.startLine,
      endLine: edit.endLine,
      newLineCount: newLineCountOf(edit.text),
      isEmpty: true,
    };
  } else if (edit.text.length === 0) {
    // 整行删除：range 延伸到下一行行首
    newLines = [...lines.slice(0, edit.startLine), ...lines.slice(edit.endLine + 1)];
    spec = {
      startLine: edit.startLine,
      endLine: edit.endLine + 1,
      newLineCount: 0,
      isEmpty: false,
    };
  } else {
    newLines = [
      ...lines.slice(0, edit.startLine),
      ...insertedLines,
      ...lines.slice(edit.endLine + 1),
    ];
    spec = {
      startLine: edit.startLine,
      endLine: edit.endLine,
      newLineCount: newLineCountOf(edit.text),
      isEmpty: false,
    };
  }
  return { lines: newLines, spec };
}

function getLines(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `第${i}行普通内容`);
}

test('newLineCountOf：返回文本中的换行符数量', () => {
  assert.equal(newLineCountOf(''), 0);
  assert.equal(newLineCountOf('ab'), 0);
  assert.equal(newLineCountOf('a\nb'), 1);
  assert.equal(newLineCountOf('a\nb\nc'), 2);
});

test('全量扫描建立稀疏缓存：只保存有命中的行', () => {
  const lines = ['命中敏感词的行', ...getLines(9), '含badword的行'];
  const cache = fullScan(lines);
  assert.deepEqual([...cache.lines.keys()].sort((a, b) => a - b), [0, 10]);
  assert.equal(cache.totalHits(), 2);
});

test('单行编辑：只重算受影响行，其他行条目保持复用', () => {
  const lines = ['命中敏感词的行', ...getLines(9), '含badword的行'];
  const cache = fullScan(lines);
  const preserved = cache.lines.get(10);
  const { lines: newLines, spec } = editDoc(lines, {
    startLine: 0,
    endLine: 0,
    text: '已清理干净',
  });
  applyIncremental(cache, [spec], (l) => newLines[l] ?? null, matchWords);
  assert.equal(cache.lines.has(0), false);
  assert.equal(cache.lines.get(10), preserved); // 未受影响的行直接复用
  assert.equal(cache.totalHits(), 1);
});

test('单行编辑产生新命中', () => {
  const lines = [...getLines(5)];
  const cache = fullScan(lines);
  const { lines: newLines, spec } = editDoc(lines, {
    startLine: 2,
    endLine: 2,
    text: '出现敏感词了',
  });
  applyIncremental(cache, [spec], (l) => newLines[l] ?? null, matchWords);
  const m = cache.lines.get(2);
  assert.ok(m);
  assert.equal(m![0].word, '敏感词');
  assert.equal(newLines[2].substring(m![0].startCol, m![0].endCol), '敏感词');
});

test('行首纯插入两行：下方命中行号平移 +2', () => {
  const lines = ['含badword的行', ...getLines(9)];
  const cache = fullScan(lines);
  assert.deepEqual([...cache.lines.keys()], [0]);
  const { lines: newLines, spec } = editDoc(lines, {
    startLine: 0,
    endLine: 0,
    text: '新行1\n新行2\n',
    insertion: true,
  });
  applyIncremental(cache, [spec], (l) => newLines[l] ?? null, matchWords);
  assert.deepEqual([...cache.lines.keys()], [2]);
  assert.equal(cache.lines.get(2)![0].word, 'badword');
  assert.equal(newLines[2], '含badword的行');
});

test('删除含命中的行：条目移除且下方行号上移', () => {
  const lines = [...getLines(3), '命中敏感词的行', ...getLines(3), '含badword的行'];
  const cache = fullScan(lines);
  assert.equal(cache.totalHits(), 2);
  const { lines: newLines, spec } = editDoc(lines, {
    startLine: 3,
    endLine: 3,
    text: '',
  });
  applyIncremental(cache, [spec], (l) => newLines[l] ?? null, matchWords);
  assert.deepEqual([...cache.lines.keys()].sort((a, b) => a - b), [6]);
  assert.equal(cache.lines.get(6)![0].word, 'badword');
});

test('多行替换为多行（3 行换 2 行）：delta = -1 正确平移', () => {
  const lines = [...getLines(2), '命中敏感词的行', '普通', '含badword的行'];
  const cache = fullScan(lines);
  const { lines: newLines, spec } = editDoc(lines, {
    startLine: 2,
    endLine: 4,
    text: '新a\n新b',
  });
  applyIncremental(cache, [spec], (l) => newLines[l] ?? null, matchWords);
  assert.deepEqual([...cache.lines.keys()], []);
  assert.equal(cache.totalHits(), 0);
});

test('顺序多变更逐个应用结果与全量一致', () => {
  let lines = [
    '命中敏感词的行',
    ...getLines(2),
    '含badword的行',
    ...getLines(2),
    '再来一个敏感词',
  ];
  const cache = fullScan(lines);
  cache.version = 0;

  // 两个 change，坐标为 VSCode 顺序坐标系（后者相对前者应用后的文档）
  const changes: ChangeSpec[] = [];
  const e1 = editDoc(lines, { startLine: 0, endLine: 0, text: '新首行\n含badword的行' });
  lines = e1.lines;
  changes.push(e1.spec);
  const e2 = editDoc(lines, { startLine: 3, endLine: 3, text: '改写后的敏感词行' });
  lines = e2.lines;
  changes.push(e2.spec);

  // 按文档顺序逐个应用（每次应用后缓存对应最新文档状态）
  applyIncremental(cache, changes, (l) => lines[l] ?? null, matchWords);
  cache.version = 2;

  const full = fullScan(lines);
  assert.deepEqual(
    [...cache.lines.keys()].sort((a, b) => a - b),
    [...full.lines.keys()].sort((a, b) => a - b)
  );
  for (const [line, matches] of full.lines) {
    assert.deepEqual(cache.lines.get(line), matches);
  }
});

test('混合变更（替换 + 纯插入）逐个应用结果与全量一致', () => {
  let lines = [...getLines(2), '命中敏感词的行', ...getLines(3), '含badword的行'];
  const cache = fullScan(lines);

  const changes: ChangeSpec[] = [];
  const e1 = editDoc(lines, { startLine: 2, endLine: 2, text: '改写后出现敏感词' });
  lines = e1.lines;
  changes.push(e1.spec);
  const e2 = editDoc(lines, { startLine: 0, endLine: 0, text: '顶部插入\n', insertion: true });
  lines = e2.lines;
  changes.push(e2.spec);

  applyIncremental(cache, changes, (l) => lines[l] ?? null, matchWords);

  const full = fullScan(lines);
  assert.deepEqual(
    [...cache.lines.keys()].sort((a, b) => a - b),
    [...full.lines.keys()].sort((a, b) => a - b)
  );
  for (const [line, matches] of full.lines) {
    assert.deepEqual(cache.lines.get(line), matches);
  }
});

test('canApplyIncremental：变更数超限回退全量', () => {
  const changes: ChangeSpec[] = Array.from({ length: 21 }, (_, i) => ({
    startLine: i,
    endLine: i,
    newLineCount: 0,
    isEmpty: false,
  }));
  assert.equal(canApplyIncremental(changes, 100, 20), false);
  assert.equal(canApplyIncremental(changes.slice(0, 20), 100, 20), true);
});

test('canApplyIncremental：单个变更覆盖文档大部分区域回退全量', () => {
  const big: ChangeSpec[] = [{ startLine: 0, endLine: 99, newLineCount: 0, isEmpty: false }];
  assert.equal(canApplyIncremental(big, 100, 20), false);
  const small: ChangeSpec[] = [{ startLine: 0, endLine: 1, newLineCount: 2, isEmpty: false }];
  assert.equal(canApplyIncremental(small, 100, 20), true);
});

test('collectHits：按行号、列排序', () => {
  const cache = new DocumentLineCache(1);
  cache.setLine(2, [
    { startCol: 5, endCol: 8, word: 'b' },
    { startCol: 1, endCol: 2, word: 'a' },
  ]);
  cache.setLine(1, [{ startCol: 0, endCol: 3, word: 'c' }]);
  const r = collectHits(cache, 1000);
  assert.equal(r.total, 3);
  assert.equal(r.truncated, false);
  assert.deepEqual(
    r.hits.map((h) => [h.line, h.startCol]),
    [
      [1, 0],
      [2, 1],
      [2, 5],
    ]
  );
});

test('collectHits：超过上限截断并标记', () => {
  const cache = new DocumentLineCache(1);
  cache.setLine(
    0,
    Array.from({ length: 1200 }, (_, i) => ({
      startCol: i,
      endCol: i + 1,
      word: 'x',
    }))
  );
  const r = collectHits(cache, 1000);
  assert.equal(r.hits.length, 1000);
  assert.equal(r.total, 1200);
  assert.equal(r.truncated, true);
});

test('LruTracker：容量超限淘汰最久未访问的 key', () => {
  const evicted: string[] = [];
  const lru = new LruTracker<string>(2, (k) => evicted.push(k));
  lru.touch('a');
  lru.touch('b');
  lru.touch('a'); // a 变为最近使用
  lru.touch('c'); // 应淘汰 b
  assert.deepEqual(evicted, ['b']);
  lru.touch('d'); // 应淘汰 a
  assert.deepEqual(evicted, ['b', 'a']);
  lru.delete('d');
  lru.touch('c');
  assert.equal(lru.size, 1);
});
