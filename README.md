# 敏感词检测（sensitive-words-detector）

基于 Aho-Corasick 自动机的 VSCode 敏感词检测插件：诊断高亮、行级增量检测、词库热重载、替换建议与工作区黑名单管理。词库只从全局配置加载，与工作区解耦——有无工作区均可检测。

## 功能特性

- **诊断高亮**：在启用的语言模式下为敏感词命中生成诊断（默认 warning，可配置级别）。
- **行级增量检测**：敏感词限定不跨行，编辑后只重算受影响行，未变更行直接复用稀疏行缓存。
- **Aho-Corasick 匹配**：单次扫描复杂度 O(文本长度 + 命中数)，万级词库无压力；支持重叠/嵌套词条；词条按 UTF-16 代码单元构建，含代理对（emoji、CJK 扩展区）的词条可正常匹配。
- **自动机持久化缓存**：自动机按 `{词库路径, mtime, caseSensitive}` 持久化到 `globalStorage`，跨窗口重启复用，词库未变不重建。
- **词库热重载（与工作区解耦）**：按词库文件所在目录监听（词库在工作区外亦可），文件变化后防抖重载。
- **替换建议**：CodeAction 单项替换 + 命令批量替换当前文档（不自动保存）。
- **黑名单管理**：按 workspace folder 粒度禁用检测，跨工作区持久化（globalState），事件驱动联动。
- **性能保护**：防抖、全量重扫节流、分片 + 时间片让出、并发队列与取消令牌、诊断截断、LRU 缓存淘汰。

## 安装

```bash
# 从源码构建并打包（见下文"开发"），然后：
code --install-extension sensitive-words-detector-0.1.0.vsix
```

## 快速开始

1. 准备词库文件（可参考 `samples/` 目录）：
   - 敏感词库：每行一个词条（trim、忽略空行、去重）；
   - 替换词库（可选）：每行 `敏感词<TAB>替换词`，替换词允许为空（表示替换为删除）。
2. 在**用户设置**（或任意 `.vscode/settings.json`）中配置词库路径：

```json
{
  "sensitiveWords.wordsFile": "/absolute/path/to/敏感词.txt",
  "sensitiveWords.replacementsFile": "/absolute/path/to/替换词.txt",
  "sensitiveWords.languageModes": ["markdown", "plaintext"]
}
```

> **重要**：词库路径**仅支持绝对路径，相对路径将被直接跳过**（记入日志）。词库只从全局配置读取，与工作区无关，因此无工作区的窗口同样可以检测。词库与替换词库支持热重载。

3. 打开一个启用语言模式的文件，命中的敏感词出现诊断波浪线；点击状态栏指示器可打开操作菜单。

## 工作原理

- **匹配**：词库归一化（大小写可选）去重后构建 Aho-Corasick 自动机；超长行按 `maxLongLineSegment` 分段扫描，窗口间重叠 `最长词条长度 - 1` 个字符，跨窗口边界与落在重叠区的命中按 `(起始列, 结束列, 词条)` 去重，每处命中只报一次。
- **增量**：诊断基于稀疏行缓存（只存有命中的行）。文档变更经防抖后，版本连续且变更规模有限时按行级增量重算，否则回退全量扫描（分片 + 时间片让出 + 同文档旧任务自动取消）。
- **一致性保护**：全量扫描完成时会校验文档版本，扫描期间被编辑的混合状态结果将被丢弃，交由变更事件路径重新处理。
- **缓存**：文档行缓存按 LRU 管理（`maxCachedDocuments`），淘汰时优先选择已关闭文档，保证打开文档的缓存、诊断与状态栏一致。

### 自动机持久化缓存

- 位置：`context.globalStorageUri/automaton-cache/`，条目文件名为词库路径哈希；
- 缓存键：`{词库路径, mtime, 大小写开关}` + 序列化格式版本，任一变化自动失效；
- 策略：命中时直接反序列化恢复自动机（并异步 touch 更新 LRU 时间），未命中构建后异步写回；条目上限 8 个，按最近使用时间淘汰；读写失败仅记日志，不影响检测功能。

### 词库监听

- 监听粒度为"词库所在目录 + 文件名"（`RelativePattern`），**不要求词库在工作区内**，无工作区时同样生效（需 VS Code ≥ 1.58）；
- 文件变化经 300ms 防抖后重载；监听目标集合未变化时跳过 watcher 重建；
- 重载后按内容比对词库与替换词库是否真正变化，变化才清空缓存并节流重扫。

## 设置项

| 设置项 | 默认值 | 说明 |
|---|---|---|
| `sensitiveWords.languageModes` | `["markdown","plaintext"]` | 仅在指定语言模式下启用检测 |
| `sensitiveWords.wordsFile` | `""` | 敏感词词库路径（全局配置，仅支持绝对路径；相对路径将被跳过） |
| `sensitiveWords.replacementsFile` | `""` | 替换词词库路径（全局配置，仅支持绝对路径），每行 `敏感词<TAB>替换词` |
| `sensitiveWords.severity` | `"warning"` | 诊断严重级别（error/warning/information/hint） |
| `sensitiveWords.caseSensitive` | `false` | 匹配是否区分大小写 |
| `sensitiveWords.debounceMs` | `200` | 文档变更后的检测防抖时间 |
| `sensitiveWords.fullScanThrottleMs` | `1500` | 全量重扫（词库重载/配置变更）最小间隔 |
| `sensitiveWords.scanChunkLines` | `200` | 全量扫描每时间片处理的行数 |
| `sensitiveWords.scanSliceBudgetMs` | `8` | 时间片超时让出事件循环（毫秒） |
| `sensitiveWords.maxConcurrentScans` | `2` | 同时扫描的文档数上限 |
| `sensitiveWords.maxDiagnosticsPerDocument` | `1000` | 单文档诊断数量上限（超出截断并在状态栏提示） |
| `sensitiveWords.maxLongLineSegment` | `10000` | 超长行分段扫描阈值（字符数） |
| `sensitiveWords.maxCachedDocuments` | `32` | 行缓存保留文档数上限（LRU，优先淘汰已关闭文档） |
| `sensitiveWords.enableStatusBar` | `true` | 是否显示状态栏指示器 |
| `sensitiveWords.watchLexicon` | `true` | 监听词库文件变化并自动重载 |

## 命令

| 命令 | 说明 |
|---|---|
| `敏感词检测：打开菜单` | 状态栏点击菜单（QuickPick，也可命令面板调用） |
| `重新加载词库` | 立即重载全局词库 |
| `切换当前窗口检测开关` | 关闭后清理诊断与缓存，重新开启后全量重扫（仅本窗口有效，不持久化） |
| `将当前工作区加入黑名单` | 禁用该目录的检测 |
| `从黑名单移除目录` | 恢复该目录的检测并重扫 |
| `查看黑名单` | 列表查看，点击移除 |
| `清空黑名单` | 清空并恢复全部检测 |
| `按替换词库替换当前文档` | 批量替换（无替换词的命中不动） |
| `强制全量扫描当前文档` | 忽略缓存强制重扫（仅对已启用检测的文档生效） |
| `打开日志输出` | 查看 OutputChannel 日志 |

## 状态栏指示

| 显示 | 含义 |
|---|---|
| `$(eye) 无匹配项` | 当前文档已检测，无命中 |
| `$(lightbulb) 已命中 N 项` | 当前文档有命中 |
| `$(lightbulb-autofix) 已命中 N+ 项` | 命中超过单文档上限，已截断显示 |
| `$(sync~spin) 正在检测敏感词` | 全量扫描进行中 |
| `$(wrench) 无可用配置` | 未配置词库 / 词库为空 / 相对路径被跳过 |
| `$(wrench) 初始化失败` | 词库不存在或无法读取 |
| `$(eye-closed) 已关闭` | 当前窗口检测开关已关闭 |
| `$(eye-closed) 已禁用` | 当前文档所属工作区目录在黑名单中 |
| （不显示） | 当前文档语言不适用，或无活动文档时指示器保持隐藏 |

## 黑名单

- 黑名单按**目录精确匹配**（Windows 下大小写不敏感），持久化于 `globalState`，跨窗口共享；
- 黑名单**不挂起整个检测服务**：词库照常加载与监听，仅在启用判断中按文档所属目录过滤——被拉黑目录的文档不检测、不产生诊断，其他目录与未命名/外部文件不受影响；
- 增删联动由事件驱动：加入后清理该目录的缓存与诊断；移除/清空后自动重载词库并全量重扫已打开文档。

## 目录结构

```
src/
  extension.ts            // 激活入口，组装各服务
  detector.ts             // 检测服务：扫描调度、诊断、增量、黑名单联动、状态聚合
  lexiconLoader.ts        // 全局词库加载（仅绝对路径），内存 + 持久化两级自动机缓存
  matcherCacheStore.ts    // 自动机持久化缓存（globalStorage，LRU 上限 8）
  blacklistStore.ts       // 黑名单持久化与变化事件
  commands.ts             // 命令注册与菜单
  statusBar.ts            // 状态栏指示器
  scheduler.ts            // 扫描调度器（并发队列 + 取消令牌）
  config.ts               // 设置项读取
  logger.ts               // OutputChannel 日志（不输出词条内容）
  core/
    ahoCorasick.ts        // 自动机（含序列化/反序列化，纯逻辑）
    matcher.ts            // 匹配器封装（分段 + 去重，纯逻辑）
    lineCache.ts          // 稀疏行缓存与两阶段增量算法（纯逻辑）
    lexicon.ts            // 词库/替换词库解析（纯逻辑）
    blacklist.ts          // 路径规范化与匹配（纯逻辑）
test/                     // 单元测试（node:test，纯逻辑模块）
```

`src/core` 下的模块不依赖 VSCode API，可在 Node.js 中直接运行与测试。

## 开发

```bash
npm install          # 安装依赖（typescript / esbuild / @types/vscode / @vscode/vsce）

npm run typecheck    # tsc --noEmit 类型检查（覆盖 src 与 test）
npm test             # node --test 运行单元测试
npm run compile      # esbuild 打包到 out/extension.js
npm run watch        # 监听模式
npm run package      # 生产模式构建 + vsce 打包 vsix
```

## 已知限制与设计取舍

1. **词库路径仅支持绝对路径**：相对路径不解析（无工作区时没有可靠的基准目录），会在日志中提示并按未配置处理。
2. **大小写归一化的列漂移**：极个别字符 `toLowerCase()` 后长度会变化（如土耳其语 İ），不区分大小写模式下此类位置的列偏移可能漂移。影响面极小，未做列映射回溯。
3. **嵌套命中的替换**：批量替换时同行按起始列升序、跳过被更长命中包含的重叠命中；无替换词的命中同样占据区间——这保证了同一文本不会被多次替换，但也意味着"外层词无替换词时，其内部的嵌套词不会被单独替换"。
4. **诊断截断**：单文档命中数超过 `maxDiagnosticsPerDocument` 时截断显示（状态栏提示 N+），缓存中仍保留全量计数。

## 日志隐私

日志只记录词条数量、耗时、路径与状态等元信息，不输出任何敏感词内容。
