import * as vscode from 'vscode';
import { statusBarText, StatusSnapshot } from './StatusModel';

export class StatusBarManager implements vscode.Disposable {
  private item: vscode.StatusBarItem;
  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.item.command = 'localAI.openChat';
    this.item.text = '$(sparkle) Local AI';
    this.item.show();
  }
  update(s: StatusSnapshot): void {
    const { text, tooltip } = statusBarText(s);
    this.item.text = text;
    this.item.tooltip = tooltip;
  }
  dispose(): void { this.item.dispose(); }
}
