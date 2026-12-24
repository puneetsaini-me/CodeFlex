/** Errors the editor's language services report for files the agent just changed: precise, free verification. */
import * as vscode from 'vscode';
import type { DiagnosticItem } from '../agent/guided/GuidedImplementer';

export async function editorDiagnostics(paths: string[], timeoutMs = 6000): Promise<DiagnosticItem[]> {
  const uris = paths.map((p) => vscode.Uri.file(p));
  const wanted = new Set(uris.map((u) => u.toString()));
  // Language servers publish asynchronously: wait for an update to these files and then for it to settle.
  const settled = new Promise<void>((resolve) => {
    let quiet: NodeJS.Timeout | undefined;
    const done = () => { listener.dispose(); clearTimeout(limit); if (quiet) clearTimeout(quiet); resolve(); };
    const limit = setTimeout(done, timeoutMs);
    const listener = vscode.languages.onDidChangeDiagnostics((e) => {
      if (!e.uris.some((u) => wanted.has(u.toString()))) return;
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(done, 1200);
    });
  });
  for (const uri of uris) await vscode.workspace.openTextDocument(uri);
  await settled;
  return uris.flatMap((uri) => vscode.languages.getDiagnostics(uri)
    .filter((d) => d.severity === vscode.DiagnosticSeverity.Error)
    .map((d) => ({ file: uri.fsPath, line: d.range.start.line + 1, message: `${d.source ? `${d.source}: ` : ''}${d.message}` })));
}
