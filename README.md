# 敏感词检测（sensitive-words-detector）

基于 Aho-Corasick 自动机的 VSCode 工作区敏感词检测插件。默认只做诊断高亮，不自动替换；支持行级增量检测、词库热重载、替换建议与工作区黑名单管理。

## 功能特性

- **诊断高亮**：在启用的语言模式下，为敏感词命中生成诊断（默认 warning，可配置级别）。
- **行级增量检测**：敏感词限定不跨行，编辑后只重算受影响行，未变更行直接复用缓存。
- **Aho-Corasick 匹配**：单次扫描复杂度 O(文本长度 + 命中数)，万级词库无压力；支持重叠/嵌套词条。
- **词库热重载**：监听词库文件变化自动防抖重载；自动机按 `{路径, mtime, caseSensitive}` 缓存，词库未变不重建。
- **替换建议**：CodeAction 单项替换 + 命令批量替换当前文档（基于原始匹配位置倒序应用，不自动保存）。
- **黑名单管理**：按 workspace folder 粒度禁用检测，跨工作区持久化（globalState），多根工作区互不影响。
- **性能保护**：防抖、全量重扫节流、分片 + 时间片让出、并发队列、取消令牌、诊断截断、稀疏行缓存、LRU 淘汰——共同替代文档大小限制。

## 安装

```bash
# 从源码构建并打包（见下文"开发"），然后：
code --install-extension sensitive-words-detector-0.1.0.vsix
```

## 快速开始

1. 准备词库文件（可参考 `samples/` 目录）：
   - `敏感词.txt`：每行一个敏感词；
   - `替换词.txt`：每行 `敏感词<TAB>替换词`（替换词允许为空，表示替换为删除）。
2. 在工作区 `.vscode/settings.json` 中配置（相对路径按工作区根目录解析）：

```json
{
  "sensitiveWords.wordsFile": "敏感词.txt",
  "sensitiveWords.replacementsFile": "替换词.txt",
  "sensitiveWords.languageModes": ["markdown", "plaintext"]
}
```

3. 打开一个 markdown 或纯文本文件，命中的敏感词会出现诊断波浪线；点击状态栏 `$(shield) 敏感词` 可打开操作菜单。

## 设置项

| 设置项 | 默认值 | 说明 |
|---|---|---|
| `sensitiveWords.languageModes` | `["markdown","plaintext"]` | 仅在指定语言模式下启用检测 |
| `sensitiveWords.wordsFile` | `""` | 敏感词词库路径（resource 作用域，支持相对路径） |
| `sensitiveWords.replacementsFile` | `""` | 替换词词库路径，每行 `敏感词<TAB>替换词` |
| `sensitiveWords.severity` | `"warning"` | 诊断严重级别（error/warning/information/hint） |
| `sensitiveWords.caseSensitive` | `false` | 匹配是否区分大小写 |
| `sensitiveWords.debounceMs` | `200` | 文档变更后的检测防抖时间 |
| `sensitiveWords.fullScanThrottleMs` | `1500` | 全量重扫（词库重载/配置变更）最小间隔 |
| `sensitiveWords.scanChunkLines` | `200` | 全量扫描每时间片处理的行数 |
| `sensitiveWords.scanSliceBudgetMs` | `8` | 时间片超时让出事件循环（毫秒） |
| `sensitiveWords.maxConcurrentScans` | `2` | 同时扫描的文档数上限 |
| `sensitiveWords.maxDiagnosticsPerDocument` | `1000` | 单文档诊断数量上限（超出截断并在状态栏提示） |
| `sensitiveWords.maxLongLineSegment` | `10000` | 超长行分段扫描阈值（字符数） |
| `sensitiveWords.maxCachedDocuments` | `32` | 行缓存保留文档数上限（LRU） |
| `sensitiveWords.enableStatusBar` | `true` | 是否显示状态栏指示器 |
| `sensitiveWords.watchLexicon` | `true` | 监听词库文件变化并自动重载 |

## 命令

| 命令 ID | 作用 |
|---|---|
| `sensitiveWords.showMenu` | 状态栏点击菜单（QuickPick） |
| `sensitiveWords.reloadLexicons` | 重新加载词库 |
| `sensitiveWords.toggleWindowDetection` | 切换当前窗口检测开关（仅内存态，不持久化，每个窗口独立） |
| `sensitiveWords.addCurrentWorkspaceToBlacklist` | 当前工作区目录加入黑名单 |
| `sensitiveWords.removeWorkspaceFromBlacklist` | 从黑名单移除目录 |
| `sensitiveWords.showBlacklist` | 查看黑名单 |
| `sensitiveWords.clearBlacklist` | 清空黑名单 |
| `sensitiveWords.replaceInCurrentDocument` | 按替换词库批量替换当前文档 |
| `sensitiveWords.rescanCurrentDocument` | 强制全量重扫当前文档 |
| `sensitiveWords.showOutput` | 打开日志输出通道 |

## 词库格式与解析规则

### 敏感词词库

- UTF-8，每行一个词条；`trim()` 后忽略空行，去重；
- **不跨行强制校验**：词条内部不允许换行，出现换行残留（如 `\r`）时按行拆分并记录警告；
- 词条数量为 0 或文件缺失时视为"未配置/错误"状态，不阻塞扩展运行。

### 替换词词库

- 每行按**第一个制表符**分割，左侧敏感词、右侧替换词；
- 无制表符的行视为无效行，记录日志并跳过；
- 右侧允许为空（替换为删除）；同一敏感词重复时以最后一条为准并告警。

## 架构

```text
src/
  extension.ts            // activate/deactivate、生命周期编排
  config.ts               // 读取/解析设置项
  blacklistStore.ts       // 工作区目录黑名单，基于 globalState 持久化
  lexiconLoader.ts        // 加载敏感词库、替换词库（含"不跨行"校验）、自动机缓存
  matcher.ts              // 匹配器封装 + 超长行分段
  ahoCorasick.ts          // Aho-Corasick 自动机（src/core，纯逻辑）
  lineCache.ts            // 稀疏行缓存、增量更新、命中收集、LRU（src/core，纯逻辑）
  lexicon.ts              // 词库文件解析（src/core，纯逻辑）
  blacklist.ts            // 路径规范化与黑名单匹配（src/core，纯逻辑）
  detector.ts             // 全量/增量扫描、诊断、替换、取消与队列
  scheduler.ts            // 并发队列、取消令牌
  statusBar.ts            // StatusBar 状态指示器
  commands.ts             // 命令注册、QuickPick 菜单、CodeAction
  logger.ts               // OutputChannel 日志
test/                     // 单元测试（node:test，纯逻辑模块）
```

`src/core` 下的模块不依赖 VSCode API，可在 Node.js 中直接运行与测试。

## 与设计方案的实现差异说明

1. **增量算法**：设计方案采用"多 change 转统一旧坐标后逆序处理"。实现中发现 VSCode `contentChanges` 为**顺序坐标**（每个 change 相对前序 change 应用后的文档），统一坐标后重算行读取最终文本会错位。最终采用**两阶段算法**：阶段一按时间序逐个 change 做结构更新（删行、平移），阶段二将各变更的重算行号映射到最终文档坐标后统一重算。语义与设计意图（避免行号互相干扰、只重算受影响行）一致，正确性由单元测试保证（含"跨事件位置交叉变更"用例）。
2. **黑名单"不启动"语义**：激活时全部目录命中黑名单则不加载词库、不注册文档监听；部分命中时监听器保留但按文档所属目录过滤，行为等价。运行中将目录加入黑名单时，词库信息保留并标记【目录已禁用】（路径与词条数仍可在菜单与状态栏 tooltip 查看），仅停止该目录的检测；全部目录均被禁用时挂起检测服务。
3. **工作区归属**：不强制要求文档属于某个工作区目录。未命名文档与工作区外文件也可检测，词库回退到第一个未禁用且就绪的目录；黑名单是唯一的目录级禁用条件。状态栏"不适用"仅在语言模式不匹配时出现。

## 开发

```bash
npm install          # 安装依赖（typescript / esbuild / @types/vscode / @vscode/vsce）

npm run typecheck    # tsc --noEmit 类型检查
npm run compile      # esbuild 打包到 out/extension.js
npm run test         # 运行单元测试（需要 Node >= 22.6，原生类型剥离运行 TS）
npm run package      # vsce package --no-dependencies 生成 .vsix
```

单元测试覆盖：路径规范化与黑名单匹配、词库解析（空行/无效行/制表符/重复词条/换行校验）、Aho-Corasick 匹配（大小写/嵌套/重叠/fail 链回退/超长行分段）、行缓存增量更新（单行编辑/插入/删除/行号平移/顺序多变更/混合变更/回退条件）、诊断截断与排序、LRU 淘汰。

## 隐私与安全

- 词库只在本地读取，不发起任何网络请求；
- 日志只记录词条数量、耗时、状态等元信息，不输出敏感词内容；
- 默认只诊断不替换，批量替换需显式执行命令且不自动保存。

## License

MIT
