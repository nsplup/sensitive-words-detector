import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDir, isBlacklisted } from '../src/core/blacklist.ts';

test('normalizeDir：去尾部斜杠（Linux）', () => {
  assert.equal(normalizeDir('/home/user/project/', false), '/home/user/project');
  assert.equal(normalizeDir('/home/user/project', false), '/home/user/project');
});

test('normalizeDir：isWindows 时转小写', () => {
  // 实际 Windows 上 path.resolve/normalize 会统一分隔符；单测环境为 Linux，
  // 只验证小写归一化与尾部斜杠去除逻辑
  assert.equal(normalizeDir('/HOME/User/Proj/', true), '/home/user/proj');
  assert.equal(normalizeDir('/home/user/proj', true), '/home/user/proj');
});

test('isBlacklisted：精确匹配命中', () => {
  const list = ['/home/user/project-a'];
  assert.equal(isBlacklisted(list, '/home/user/project-a', false), true);
  assert.equal(isBlacklisted(list, '/home/user/project-a/', false), true);
});

test('isBlacklisted：子目录与同级目录不误伤', () => {
  const list = ['/home/user/project-a'];
  assert.equal(isBlacklisted(list, '/home/user/project-a/sub', false), false);
  assert.equal(isBlacklisted(list, '/home/user/project-aa', false), false);
});
