import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMatcher } from '../src/core/matcher.ts';

test('区分大小写关闭时归一化匹配', () => {
  const m = createMatcher(['BadWord'], false);
  const hits = m.searchLine('this is a badword here', 10000);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].start, 10);
  assert.equal(hits[0].end, 17);
});

test('区分大小写开启时不匹配小写文本', () => {
  const m = createMatcher(['BadWord'], true);
  assert.equal(m.searchLine('badword', 10000).length, 0);
  assert.equal(m.searchLine('BadWord', 10000).length, 1);
});

test('词条去重（大小写归一化后重复）', () => {
  const m = createMatcher(['abc', 'ABC'], false);
  assert.equal(m.wordCount, 1);
});

test('超长行分段：跨越分段边界的词条恰好匹配一次', () => {
  const m = createMatcher(['badword'], false);
  // maxSegment = 10，窗口重叠 = longestWord - 1 = 6
  const left = 'x'.repeat(8);
  const right = 'y'.repeat(20);
  const text = left + 'badword' + right; // badword 位于 8..15，跨越 10 边界
  const hits = m.searchLine(text, 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].start, 8);
  assert.equal(hits[0].end, 15);
});

test('超长行分段：多个词条分布在不同窗口', () => {
  const m = createMatcher(['foo', 'bar'], false);
  const text = 'aaafoobbb' + 'z'.repeat(30) + 'aaabarbbb';
  const hits = m.searchLine(text, 10);
  assert.equal(hits.length, 2);
  assert.deepEqual(
    hits.map((h) => h.word),
    ['foo', 'bar']
  );
});

test('列偏移与原始文本一致（中文）', () => {
  const m = createMatcher(['敏感词'], false);
  const text = '前缀内容这是敏感词后缀';
  const hits = m.searchLine(text, 10000);
  assert.equal(hits.length, 1);
  assert.equal(text.substring(hits[0].start, hits[0].end), '敏感词');
});
