import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AhoCorasick } from '../src/core/ahoCorasick.ts';
import { createMatcher, matcherFromSerialized } from '../src/core/matcher.ts';

test('自动机序列化/反序列化 round-trip：搜索结果一致', () => {
  const words = ['hello', 'world', '敏感词', '中文词条abc'];
  const ac = new AhoCorasick(words);
  const restored = AhoCorasick.deserialize(JSON.parse(JSON.stringify(ac.serialize())));

  assert.equal(restored.patternCount, ac.patternCount);
  assert.equal(restored.longestPattern, ac.longestPattern);

  const text = 'say hello to the world，敏感词 here，中文词条abc end';
  assert.deepEqual(restored.search(text), ac.search(text));
});

test('自动机序列化/反序列化 round-trip：重叠词条与空输入', () => {
  const words = ['hell', 'hello', 'she'];
  const ac = new AhoCorasick(words);
  const restored = AhoCorasick.deserialize(ac.serialize());
  assert.deepEqual(restored.search('shell hello'), ac.search('shell hello'));
  assert.deepEqual(restored.search(''), ac.search(''));
  // 与新构建的自动机行为一致
  assert.deepEqual(restored.search('shell hello'), new AhoCorasick(words).search('shell hello'));
});

test('matcherFromSerialized：反序列化后的 matcher 与新建 matcher 行为一致', () => {
  const raw = ['Alpha', 'beta', '敏感词'];
  const built = createMatcher(raw, false);
  const ac = new AhoCorasick(['alpha', 'beta', '敏感词']);
  const serialized = JSON.parse(JSON.stringify(ac.serialize()));
  const restored = matcherFromSerialized(serialized, false);

  assert.equal(built.wordCount, restored.wordCount);
  assert.equal(built.longestWord, restored.longestWord);

  const line = 'This is ALPHA and 敏感词 and beta.';
  assert.deepEqual(restored.searchLine(line, 10000), built.searchLine(line, 10000));
  // 超长行分段路径也一致
  const longLine = 'alpha'.repeat(1000) + '敏感词' + 'beta'.repeat(1000);
  assert.deepEqual(restored.searchLine(longLine, 64), built.searchLine(longLine, 64));
});

test('matcherFromSerialized：大小写敏感模式行为一致', () => {
  const built = createMatcher(['Alpha'], true);
  const restored = matcherFromSerialized(
    JSON.parse(JSON.stringify(new AhoCorasick(['Alpha']).serialize())),
    true
  );
  // 精确匹配命中
  assert.deepEqual(restored.searchLine('alpha Alpha', 10000), [
    { start: 6, end: 11, word: 'Alpha' },
  ]);
  assert.deepEqual(
    restored.searchLine('alpha Alpha', 10000),
    built.searchLine('alpha Alpha', 10000)
  );
  // 大小写不匹配时不命中
  assert.deepEqual(restored.searchLine('alpha ALPHA', 10000), []);
});
