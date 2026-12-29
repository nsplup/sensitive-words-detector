import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AhoCorasick } from '../src/core/ahoCorasick.ts';
import { createMatcher } from '../src/core/matcher.ts';

test('分段扫描：完全落在重叠区的词条只报一次', () => {
  // 'verylongword' 拉高 maxLen，使窗口重叠区（11 字符）足以容纳 'bar'（3 字符）
  const m = createMatcher(['bar', 'verylongword'], false);
  const text = 'x'.repeat(10) + 'bar' + 'y'.repeat(30);
  // 'bar' 位于 [10,13)，同时在窗口 [0,21) 与 [10,31) 内，去重后只报一次
  const segmentHits = m.searchLine(text, 10);
  assert.equal(segmentHits.length, 1);
  assert.deepEqual(segmentHits[0], { start: 10, end: 13, word: 'bar' });
});

test('含代理对的词条可正常匹配（emoji / CJK 扩展区）', () => {
  const ac = new AhoCorasick(['😀', '𠀀𠀁']);
  assert.deepEqual(hits(ac, 'hi 😀 ok'), [{ start: 3, end: 5, word: '😀' }]);
  assert.deepEqual(hits(ac, '前𠀀𠀁后'), [{ start: 1, end: 5, word: '𠀀𠀁' }]);
  assert.equal(hits(ac, '没有目标词').length, 0);
});

/** 按搜索返回顺序（end 升序）整理期望值 */
function hits(ac: AhoCorasick, text: string): Array<{ start: number; end: number; word: string }> {
  return ac.search(text);
}

test('基本匹配：命中全部词条', () => {
  const ac = new AhoCorasick(['hello', 'world']);
  assert.deepEqual(hits(ac, 'hello world'), [
    { start: 0, end: 5, word: 'hello' },
    { start: 6, end: 11, word: 'world' },
  ]);
});

test('无命中返回空数组', () => {
  const ac = new AhoCorasick(['foo']);
  assert.equal(ac.search('bar baz').length, 0);
  assert.equal(ac.search('').length, 0);
});

test('空词库返回空结果', () => {
  const ac = new AhoCorasick([]);
  assert.equal(ac.search('anything').length, 0);
});

test('嵌套词条同时报告（hell 与 hello）', () => {
  const ac = new AhoCorasick(['hell', 'hello']);
  assert.deepEqual(hits(ac, 'hello'), [
    { start: 0, end: 4, word: 'hell' },
    { start: 0, end: 5, word: 'hello' },
  ]);
});

test('重叠词条：同一位置不同长度', () => {
  const ac = new AhoCorasick(['abc', 'bcd']);
  assert.deepEqual(hits(ac, 'abcd'), [
    { start: 0, end: 3, word: 'abc' },
    { start: 1, end: 4, word: 'bcd' },
  ]);
});

test('同词条多次出现各报一次', () => {
  const ac = new AhoCorasick(['ab']);
  const hits = ac.search('ababab');
  assert.equal(hits.length, 3);
  assert.deepEqual(
    hits.map((h) => h.start),
    [0, 2, 4]
  );
});

test('fail 链正确回退：aaba 与 ab（含嵌套命中）', () => {
  const ac = new AhoCorasick(['aaba', 'ab']);
  // 'aabab' 中 'ab' 出现两次（1..3、3..5），'aaba' 一次（0..4）
  assert.deepEqual(hits(ac, 'aabab'), [
    { start: 1, end: 3, word: 'ab' },
    { start: 0, end: 4, word: 'aaba' },
    { start: 3, end: 5, word: 'ab' },
  ]);
});

test('中文词条匹配（含嵌套：词 与 词汇 共享词字）', () => {
  const ac = new AhoCorasick(['敏感词', '词汇']);
  assert.deepEqual(hits(ac, '这是一个敏感词汇总测试'), [
    { start: 4, end: 7, word: '敏感词' },
    { start: 6, end: 8, word: '词汇' },
  ]);
});

test('fail 链深回退：模式共享前后缀', () => {
  const ac = new AhoCorasick(['aaab', 'aaa']);
  assert.deepEqual(hits(ac, 'aaaab'), [
    { start: 0, end: 3, word: 'aaa' },
    { start: 1, end: 4, word: 'aaa' },
    { start: 1, end: 5, word: 'aaab' },
  ]);
});

test('长文本线性扫描性能（1 万词条 × 10 万字符）', () => {
  const dict: string[] = [];
  for (let i = 0; i < 10_000; i++) {
    dict.push(`词条${i}号`);
  }
  const ac = new AhoCorasick(dict);
  const parts: string[] = [];
  for (let i = 0; i < 10_000; i++) {
    parts.push(`这是普通文本内容${i}，不含敏感内容。`);
  }
  const text = parts.join('');
  assert.equal(text.length >= 100_000, true);
  const t0 = Date.now();
  const hits = ac.search(text);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `扫描耗时过长：${elapsed}ms`);
  assert.equal(hits.length, 0);
});
