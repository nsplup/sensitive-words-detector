import * as vscode from 'vscode';

/**
 * OutputChannel 日志。
 * 隐私约定：只记录词条数量、耗时、状态等元信息，不输出敏感词内容。
 */
export class Logger implements vscode.Disposable {
  private readonly channel: vscode.OutputChannel;

  constructor() {
    this.channel = vscode.window.createOutputChannel('敏感词检测');
  }

  info(message: string): void {
    this.append('INFO', message);
  }

  warn(message: string): void {
    this.append('WARN', message);
  }

  error(message: string, err?: unknown): void {
    if (err instanceof Error) {
      this.append('ERROR', `${message}：${err.message}`);
    } else {
      this.append('ERROR', message);
    }
  }

  /** 记录耗时指标 */
  timing(label: string, ms: number): void {
    this.append('INFO', `${label} 耗时 ${ms.toFixed(1)}ms`);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }

  private append(level: string, message: string): void {
    const now = new Date();
    const ts = `${now.getHours().toString().padStart(2, '0')}:${now
      .getMinutes()
      .toString()
      .padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}.${now
      .getMilliseconds()
      .toString()
      .padStart(3, '0')}`;
    this.channel.appendLine(`[${ts}] [${level}] ${message}`);
  }
}
