import * as vscode from 'vscode';
import type { DetectorService } from './detector.ts';
import type { BlacklistStore } from './blacklistStore.ts';
import type { Logger } from './logger.ts';

export interface CommandDeps {
  detector: DetectorService;
  blacklist: BlacklistStore;
  logger: Logger;
}

/** 诊断上的"替换为「xxx」"快速修复（仅当替换词库提供对照词时） */
class ReplaceCodeActionProvider implements vscode.CodeActionProvider {
  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== '敏感词检测') continue;
      // Diagnostic.data 在部分 @types/vscode 版本中未声明，用扩展类型读取
      const data = (diagnostic as vscode.Diagnostic & { data?: unknown }).data as
        | { word?: string; replacement?: string }
        | undefined;
      if (!data || typeof data.replacement !== 'string') continue;
      const action = new vscode.CodeAction(
        `替换为「${data.replacement}」`,
        vscode.CodeActionKind.QuickFix
      );
      const edit = new vscode.WorkspaceEdit();
      edit.replace(document.uri, diagnostic.range, data.replacement);
      action.edit = edit;
      action.isPreferred = true;
      actions.push(action);
    }
    return actions;
  }
}

function currentFolder(deps: CommandDeps): vscode.WorkspaceFolder | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const folder = deps.detector.getFolderForDocument(editor.document);
    if (folder) return folder;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders[0];
}

/** 注册全部命令 */
export function registerCommands(deps: CommandDeps): vscode.Disposable[] {
  const registrations: vscode.Disposable[] = [
    vscode.commands.registerCommand('sensitiveWords.showMenu', async () => {
      const items: vscode.QuickPickItem[] = [];
      const editor = vscode.window.activeTextEditor;
      const folder = currentFolder(deps);
      const folderBlacklisted =
        !folder || deps.blacklist.isBlacklisted(folder.uri.fsPath);
      const choices = new Map<string, () => void>();

      const add = (label: string, fn: () => void) => {
        items.push({ label });
        choices.set(label, fn);
      };

      const windowOn = deps.detector.isWindowEnabled();
      add(
        windowOn ? '$(circle-slash) 关闭当前窗口检测' : '$(check) 开启当前窗口检测',
        () => {
          void vscode.commands.executeCommand('sensitiveWords.toggleWindowDetection');
        }
      );
      add('$(sync) 重新加载词库', () => {
        void vscode.commands.executeCommand('sensitiveWords.reloadLexicons');
      });
      if (editor && !folderBlacklisted) {
        add('$(search) 重新扫描当前文档', () => {
          void vscode.commands.executeCommand('sensitiveWords.rescanCurrentDocument');
        });
        add('$(edit) 替换当前文档', () => {
          void vscode.commands.executeCommand('sensitiveWords.replaceInCurrentDocument');
        });
      }
      if (folder && !folderBlacklisted) {
        add('$(circle-slash) 将当前工作区加入黑名单', () => {
          void vscode.commands.executeCommand(
            'sensitiveWords.addCurrentWorkspaceToBlacklist'
          );
        });
      }
      if (deps.blacklist.list().length > 0) {
        add('$(list-unordered) 查看/移除黑名单', () => {
          void vscode.commands.executeCommand('sensitiveWords.showBlacklist');
        });
        add('$(trash) 清空黑名单', () => {
          void vscode.commands.executeCommand('sensitiveWords.clearBlacklist');
        });
      }
      add('$(output) 打开日志', () => {
        void vscode.commands.executeCommand('sensitiveWords.showOutput');
      });

      const picked = await vscode.window.showQuickPick(items, {
        title: '敏感词检测',
        placeHolder: '选择操作',
      });
      if (picked) {
        choices.get(picked.label)?.();
      }
    }),

    vscode.commands.registerCommand(
      'sensitiveWords.toggleWindowDetection',
      async () => {
        const nowOn = deps.detector.toggleWindowEnabled();
        void vscode.window.showInformationMessage(
          `当前窗口敏感词检测已${nowOn ? '开启' : '关闭'}`
        );
      }
    ),

    vscode.commands.registerCommand('sensitiveWords.reloadLexicons', async () => {
      await deps.detector.reloadLexicons();
      void vscode.window.showInformationMessage('敏感词词库已重新加载');
    }),

    vscode.commands.registerCommand(
      'sensitiveWords.addCurrentWorkspaceToBlacklist',
      async () => {
        const folder = currentFolder(deps);
        if (!folder) {
          void vscode.window.showInformationMessage('当前没有工作区目录');
          return;
        }
        deps.blacklist.add(folder.uri.fsPath);
        deps.detector.handleFolderBlacklisted(folder.uri.fsPath);
        // 全部目录都被禁用时挂起检测服务
        await deps.detector.suspendIfAllBlacklisted();
        void vscode.window.showInformationMessage(
          `已将「${folder.name}」加入黑名单，该目录的检测已禁用`
        );
      }
    ),

    vscode.commands.registerCommand(
      'sensitiveWords.removeWorkspaceFromBlacklist',
      async () => {
        const list = deps.blacklist.list();
        if (list.length === 0) {
          void vscode.window.showInformationMessage('黑名单为空');
          return;
        }
        const picked = await vscode.window.showQuickPick(list, {
          title: '从黑名单移除目录',
          placeHolder: '选择要移除的目录',
        });
        if (!picked) return;
        deps.blacklist.remove(picked);
        if (deps.detector.isSuspended()) {
          await deps.detector.resume();
        } else {
          await deps.detector.handleFolderUnblacklisted();
        }
        void vscode.window.showInformationMessage('已从黑名单移除，检测已恢复');
      }
    ),

    vscode.commands.registerCommand('sensitiveWords.showBlacklist', async () => {
      const list = deps.blacklist.list();
      if (list.length === 0) {
        void vscode.window.showInformationMessage('黑名单为空');
        return;
      }
      const items: vscode.QuickPickItem[] = list.map((p) => ({
        label: '$(circle-slash)',
        description: p,
      }));
      items.push({ label: '$(trash) 清空黑名单' });
      const picked = await vscode.window.showQuickPick(items, {
        title: '黑名单（点击目录可移除）',
      });
      if (!picked) return;
      if (picked.description) {
        deps.blacklist.remove(picked.description);
        if (deps.detector.isSuspended()) {
          await deps.detector.resume();
        } else {
          await deps.detector.handleFolderUnblacklisted();
        }
        void vscode.window.showInformationMessage('已从黑名单移除，检测已恢复');
      } else {
        void vscode.commands.executeCommand('sensitiveWords.clearBlacklist');
      }
    }),

    vscode.commands.registerCommand('sensitiveWords.clearBlacklist', async () => {
      const list = deps.blacklist.list();
      if (list.length === 0) {
        void vscode.window.showInformationMessage('黑名单为空');
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `确定清空黑名单（共 ${list.length} 项）？清空后相关工作区将恢复检测。`,
        { modal: true },
        '清空'
      );
      if (confirm !== '清空') return;
      deps.blacklist.clear();
      if (deps.detector.isSuspended()) {
        await deps.detector.resume();
      } else {
        await deps.detector.handleFolderUnblacklisted();
      }
      void vscode.window.showInformationMessage('黑名单已清空');
    }),

    vscode.commands.registerCommand(
      'sensitiveWords.replaceInCurrentDocument',
      async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          void vscode.window.showInformationMessage('没有活动编辑器');
          return;
        }
        await deps.detector.replaceInDocument(editor);
      }
    ),

    vscode.commands.registerCommand(
      'sensitiveWords.rescanCurrentDocument',
      () => {
        deps.detector.rescanCurrentDocument(vscode.window.activeTextEditor);
      }
    ),

    vscode.commands.registerCommand('sensitiveWords.showOutput', () => {
      deps.logger.show();
    }),

    vscode.languages.registerCodeActionsProvider(
      [
        { scheme: 'file' },
        { scheme: 'untitled' },
      ],
      new ReplaceCodeActionProvider()
    ),
  ];
  return registrations;
}
