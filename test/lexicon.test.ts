import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWords, parseReplacements, normalizeReplacementMap, replacementMapEquals } from '../src/core/lexicon.ts';

test('replacementMapEquals：逐键比较内容一致', () => {
  const a = new Map([['词a', '替换1'], ['词b', '替换2']]);
  assert.equal(replacementMapEquals(a, new Map([['词a', '替换1'], ['词b', '替换2']])), true);
  assert.equal(replacementMapEquals(a, new Map([['词a', '替换1'], ['词b', '替换3']])), false);
  assert.equal(replacementMapEquals(a, new Map([['词a', '替换1']])), false);
  assert.equal(replacementMapEquals(a, new Map([['词a', '替换1'], ['词b', '替换2'], ['词c', 'x']])), false);
  assert.equal(replacementMapEquals(new Map(), new Map()), true);
});

test('敏感词解析：空行忽略、trim、去重', () => {
  const r = parseWords('  词A  \n\n词B\n词A\n   \n词C');
  assert.deepEqual(r.words, ['词A', '词B', '词C']);
  assert.equal(r.warnings.length, 0);
});

test('敏感词解析：含换行残留的词条按行拆分并告警', () => {
  const r = parseWords('词A\r词B\n词C');
  // 第一行 "词A\r词B" 含残留 \r → 拆分为 词A、词B
  assert.deepEqual(r.words, ['词A', '词B', '词C']);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /换行符/);
});

test('敏感词解析：空内容返回空列表', () => {
  const r = parseWords('\n\n  \n');
  assert.deepEqual(r.words, []);
  assert.equal(r.warnings.length, 0);
});

test('替换词解析：制表符分割、右侧允许为空', () => {
  const r = parseReplacements('词A\t替换A\n词B\t');
  assert.equal(r.entries.length, 2);
  assert.equal(r.map.get('词A'), '替换A');
  assert.equal(r.map.get('词B'), '');
  assert.equal(r.warnings.length, 0);
});

test('替换词解析：无制表符的行告警跳过', () => {
  const r = parseReplacements('没有分隔符的行\n词A\t替换A');
  assert.equal(r.entries.length, 1);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /缺少制表符/);
});

test('替换词解析：重复敏感词以最后一条为准并告警', () => {
  const r = parseReplacements('词A\t第一\n词A\t第二');
  assert.equal(r.map.get('词A'), '第二');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /重复/);
});

test('替换词解析：空行忽略、敏感词为空告警跳过', () => {
  const r = parseReplacements('\n\t替换词\n词A\t替换A');
  assert.equal(r.entries.length, 1);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /敏感词为空/);
});

test('替换词映射按大小写策略归一化', () => {
  const raw = new Map<string, string>([
    ['BadWord', '***'],
    ['OTHER', 'x'],
  ]);
  const insens = normalizeReplacementMap(raw, false);
  assert.equal(insens.get('badword'), '***');
  assert.equal(insens.get('other'), 'x');
  const sens = normalizeReplacementMap(raw, true);
  assert.equal(sens.get('BadWord'), '***');
  assert.equal(sens.has('badword'), false);
});
