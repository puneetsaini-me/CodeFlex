/**
 * Minimal in-memory stand-in for the `vscode` module, aliased in vitest.config.ts.
 * Only the pieces the extension's activation path touches are implemented.
 */
import { EventEmitter } from 'node:events';

export const version = '1.99.0';
export enum ConfigurationTarget { Global = 1, Workspace = 2, WorkspaceFolder = 3 }
export const commandsRegistry = new Map<string, (...a: any[]) => any>();
export const statusBarItems: any[] = [];
export const outputChannels: any[] = [];
export const registeredViewProviders = new Map<string, any>();
export const configValues = new Map<string, any>();
export const mockState = { isTrusted: true, folders: [] as Array<{ uri: { fsPath: string }; name: string; index: number }> };

export class Uri {
  constructor(public fsPath: string, public scheme = 'file') {}
  static file(p: string) { return new Uri(p); }
  static from(c: { scheme: string; path: string }) { return new Uri(c.path, c.scheme); }
  static joinPath(base: Uri, ...parts: string[]) { return new Uri([base.fsPath, ...parts].join('/')); }
  toString() { return `${this.scheme}://${this.fsPath}`; }
  get path() { return this.fsPath; }
}
export class EventEmitterMock<T> {
  private em = new EventEmitter();
  event = (l: (e: T) => any) => { this.em.on('e', l); return { dispose: () => this.em.off('e', l) }; };
  fire(e: T) { this.em.emit('e', e); }
  dispose() { this.em.removeAllListeners(); }
}
export { EventEmitterMock as EventEmitter };
export class RelativePattern { constructor(public base: any, public pattern: string) {} }
export enum StatusBarAlignment { Left = 1, Right = 2 }
export enum ProgressLocation { Notification = 15, Window = 10, SourceControl = 1 }
export enum ViewColumn { One = 1 }
export class ThemeColor { constructor(public id: string) {} }
export class Disposable { constructor(public fn: () => void) {} dispose() { this.fn(); } static from(...d: any[]) { return new Disposable(() => d.forEach((x) => x.dispose())); } }

const cfgChange = new EventEmitterMock<any>();
export const workspace = {
  get workspaceFolders() { return mockState.folders; },
  get isTrusted() { return mockState.isTrusted; },
  getConfiguration: (section?: string) => ({
    get: (key: string, dflt?: any) => { const full = section ? `${section}.${key}` : key; return configValues.has(full) ? configValues.get(full) : dflt; },
    update: async (key: string, value: any) => { configValues.set(section ? `${section}.${key}` : key, value); cfgChange.fire({ affectsConfiguration: () => true }); },
    inspect: () => undefined as any,
  }),
  onDidChangeConfiguration: cfgChange.event,
  onDidChangeWorkspaceFolders: new EventEmitterMock<any>().event,
  onDidGrantWorkspaceTrust: new EventEmitterMock<any>().event,
  createFileSystemWatcher: () => ({ onDidCreate: () => new Disposable(() => {}), onDidChange: () => new Disposable(() => {}), onDidDelete: () => new Disposable(() => {}), dispose() {} }),
  registerTextDocumentContentProvider: () => new Disposable(() => {}),
  openTextDocument: async () => ({}),
  fs: {},
};
export const window = {
  createOutputChannel: (name: string) => { const c = { name, lines: [] as string[], appendLine(l: string) { this.lines.push(l); }, show() {}, dispose() {} }; outputChannels.push(c); return c; },
  createStatusBarItem: () => { const i = { text: '', tooltip: '', command: undefined as any, show() {}, hide() {}, dispose() {} }; statusBarItems.push(i); return i; },
  registerWebviewViewProvider: (id: string, p: any) => { registeredViewProviders.set(id, p); return new Disposable(() => {}); },
  showInformationMessage: async (..._a: any[]) => undefined,
  showWarningMessage: async (..._a: any[]) => undefined,
  showErrorMessage: async (..._a: any[]) => undefined,
  showQuickPick: async () => undefined,
  showInputBox: async () => undefined,
  showSaveDialog: async () => undefined,
  showTextDocument: async () => ({}),
  withProgress: async (_o: any, task: any) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => new Disposable(() => {}) }),
};
export const commands = {
  registerCommand: (id: string, fn: (...a: any[]) => any) => { commandsRegistry.set(id, fn); return new Disposable(() => commandsRegistry.delete(id)); },
  executeCommand: async (id: string, ...a: any[]) => commandsRegistry.get(id)?.(...a),
};
export const env = { openExternal: async () => true, clipboard: { writeText: async () => {} } };
export const extensions = { getExtension: () => undefined };
export default { Uri, workspace, window, commands, env, EventEmitter: EventEmitterMock, StatusBarAlignment, ProgressLocation };
