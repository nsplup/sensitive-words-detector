import * as vscode from 'vscode';

export type DetectorStatusKind =
  /** 当前窗口检测已关闭（原 disabled 语义让位给"已关闭"） */
  | 'disabled'
  /** 当前工作区目录在黑名单中（独立状态，不再借用 disabled） */
  | 'blacklisted'
  /** 当前文档语言不适用：不显示状态指示器 */
  | 'notApplicable'
  /** 无活动文档：不显示状态指示器 */
  | 'hidden'
  | 'unconfigured'
  | 'lexiconError'
  | 'scanning'
  | 'clean'
  | 'hits'
  | 'truncated';

export interface StatusBarState {
  kind: DetectorStatusKind;
  hitCount?: number;
  /** 词库数量等附加信息，用于 tooltip */
  detail?: string;
  /** 覆盖默认文本（可选） */
  textOverride?: string;
  /** 覆盖默认 tooltip（可选） */
  tooltipOverride?: string;
}

const TEXT_BY_KIND: Record<DetectorStatusKind, string> = {
  disabled: '$(eye-closed) 已关闭',
  blacklisted: '$(eye-closed) 已禁用',
  notApplicable: '',
  hidden: '',
  unconfigured: '$(wrench) 无可用配置',
  lexiconError: '$(wrench) 初始化失败',
  scanning: '$(sync~spin) 正在检测敏感词',
  clean: '$(eye) 无匹配项',
  hits: '$(lightbulb) 已命中',
  truncated: '$(lightbulb-autofix) 已命中',
};

export class StatusBarManager implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private visible = true;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.name = '敏感词检测';
    this.item.command = 'sensitiveWords.showMenu';
  }

  update(state: StatusBarState): void {
    // 语言不适用 / 无活动文档：不再显示状态指示器
    if (state.kind === 'notApplicable' || state.kind === 'hidden') {
      this.item.hide();
      return;
    }
    let text = state.textOverride ?? TEXT_BY_KIND[state.kind];
    if (
      !state.textOverride &&
      (state.kind === 'hits' || state.kind === 'truncated') &&
      state.hitCount !== undefined
    ) {
      text =
        state.kind === 'truncated'
          ? `${TEXT_BY_KIND.truncated} ${state.hitCount}+ 项`
          : `${TEXT_BY_KIND.hits} ${state.hitCount} 项`;
    }
    this.item.text = text;
    this.item.tooltip = this.buildTooltip(state);
    if (this.visible) {
      this.item.show();
    } else {
      this.item.hide();
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) {
      this.item.show();
    } else {
      this.item.hide();
    }
  }

  dispose(): void {
    this.item.dispose();
  }

  private buildTooltip(state: StatusBarState): string {
    if (state.tooltipOverride) return state.tooltipOverride;
    switch (state.kind) {
      case 'disabled':
        return '当前窗口检测已关闭';
      case 'blacklisted':
        return '当前工作区目录在黑名单中，敏感词检测已禁用';
      case 'notApplicable':
        return '当前语言不在启用列表中';
      case 'hidden':
        return '无活动文档';
      case 'unconfigured':
        return '未设置词库或词库为空';
      case 'lexiconError':
        return '词库加载失败';
      case 'scanning':
        return '正在扫描当前文档';
      case 'clean':
        return '敏感词检测已启用，当前文档无命中';
      case 'hits':
        return `当前文档命中 ${state.hitCount ?? 0} 项`;
      case 'truncated':
        return `命中 ${state.hitCount ?? 0} 项，超过单文档诊断上限，已截断显示`;
    }
  }
}
