import * as vscode from 'vscode';
import { Logger } from './logger.ts';
import { BlacklistStore } from './blacklistStore.ts';
import { LexiconLoader } from './lexiconLoader.ts';
import { StatusBarManager } from './statusBar.ts';
import { DetectorService } from './detector.ts';
import { registerCommands } from './commands.ts';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = new Logger();
  const blacklistStore = new BlacklistStore(context);
  const lexiconLoader = new LexiconLoader(context.globalStorageUri, logger);
  const statusBarManager = new StatusBarManager();
  const detector = new DetectorService(
    context,
    logger,
    statusBarManager,
    blacklistStore,
    lexiconLoader
  );

  context.subscriptions.push(
    logger,
    blacklistStore,
    statusBarManager,
    detector,
    ...registerCommands({ detector, blacklist: blacklistStore, logger })
  );

  logger.info('扩展激活');
  await detector.initialize();
}

export function deactivate(): void {
  // DetectorService.dispose 已通过 context.subscriptions 调用
}
