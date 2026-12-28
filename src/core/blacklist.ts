/**
 * 黑名单路径规范化与匹配（纯逻辑）。
 *
 * - 规范化：resolve → normalize → 去尾部斜杠；Windows 下转小写。
 * - 匹配规则：默认精确匹配工作区根目录。
 */

import * as path from 'path';

export function normalizeDir(p: string, isWindows: boolean = process.platform === 'win32'): string {
  let s = path.resolve(p);
  s = path.normalize(s);
  s = s.replace(/[\\/]+$/, '');
  if (isWindows) s = s.toLowerCase();
  return s;
}

export function isBlacklisted(
  list: string[],
  dir: string,
  isWindows: boolean = process.platform === 'win32'
): boolean {
  const target = normalizeDir(dir, isWindows);
  return list.some((item) => normalizeDir(item, isWindows) === target);
}
