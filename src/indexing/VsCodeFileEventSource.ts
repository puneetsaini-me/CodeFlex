import * as vscode from 'vscode';
import type { Disposable } from '../types';
import type { FileEventSource } from './FileWatcher';

/** Bridges VS Code file-system watchers (one per workspace folder) to the editor-independent FileWatcher. */
export class VsCodeFileEventSource implements FileEventSource {
  onDidChange(cb: (root: string, file: string) => void): Disposable {
    let disposables: vscode.Disposable[] = [];
    const rebuild = () => {
      disposables.forEach((d) => d.dispose());
      disposables = [];
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
        const root = folder.uri.fsPath;
        disposables.push(w, w.onDidChange((u) => cb(root, u.fsPath)), w.onDidCreate((u) => cb(root, u.fsPath)), w.onDidDelete((u) => cb(root, u.fsPath)));
      }
    };
    rebuild();
    const folderSub = vscode.workspace.onDidChangeWorkspaceFolders(rebuild);
    return { dispose: () => { folderSub.dispose(); disposables.forEach((d) => d.dispose()); } };
  }
}
