import * as vscode from 'vscode';
import path from 'node:path';
import type { ChangeTracker } from '../tools/ChangeTracker';
import type { WorkspaceFiles } from '../tools/WorkspaceFiles';

export const ORIGINAL_SCHEME = 'localai-original';

/** Serves the pre-change content of files touched by the agent so VS Code's diff editor can show what changed. */
export class ChangeReview implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private reg: vscode.Disposable;
  constructor(private readonly changes: ChangeTracker, private readonly files: WorkspaceFiles) {
    this.reg = vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, this);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.changes.get(uri.path.replace(/^\/(?=[A-Za-z]:)/, ''))?.original ?? '';
  }

  async review(): Promise<void> {
    const list = this.changes.list();
    if (!list.length) { void vscode.window.showInformationMessage('The agent has not changed any files.'); return; }
    const pick = await vscode.window.showQuickPick(list.map((c) => ({ label: `$(${c.kind === 'created' ? 'new-file' : c.kind === 'deleted' ? 'trash' : 'diff'}) ${this.files.display(c.abs)}`, description: c.kind, abs: c.abs })), { placeHolder: 'Select a file to review (original ↔ changed)' });
    if (!pick) return;
    const c = this.changes.get(pick.abs)!;
    const left = vscode.Uri.from({ scheme: ORIGINAL_SCHEME, path: path.posix.join('/', pick.abs.split(path.sep).join('/')) });
    if (c.kind === 'deleted') { await vscode.window.showTextDocument(left); return; }
    await vscode.commands.executeCommand('vscode.diff', left, vscode.Uri.file(pick.abs), `${this.files.display(pick.abs)} (Local AI changes)`);
  }

  async revertAll(): Promise<void> {
    const n = this.changes.size;
    if (!n) { void vscode.window.showInformationMessage('Nothing to revert.'); return; }
    const ok = await vscode.window.showWarningMessage(`Revert all ${n} file change(s) made by the agent? Files will be restored to their previous content (created files are deleted).`, { modal: true }, 'Revert');
    if (ok !== 'Revert') return;
    const reverted = this.changes.revertAll();
    void vscode.window.showInformationMessage(`Reverted ${reverted.length} file(s).`);
  }

  dispose(): void { this.reg.dispose(); }
}
