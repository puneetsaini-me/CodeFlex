import * as vscode from 'vscode';
import type { AgentEvent, AgentExecutor } from '../agent/AgentExecutor';
import type { ConversationManager } from '../agent/ConversationManager';
import type { ApprovalRequest } from '../security/CommandApprovalManager';
import { toUserMessage } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import { buildChatHtml, makeNonce } from './ChatView';
import type { StatusSnapshot } from './StatusModel';

export interface ChatDeps {
  extensionUri: vscode.Uri;
  agent: AgentExecutor;
  conversation: ConversationManager;
  log: ScopedLogger;
  getStatus: () => Promise<StatusSnapshot>;
  runCommand: (id: string) => void;
  openFile: (file: string, line: number) => void;
}

/** Sidebar webview: chat, streaming output, tool/approval cards, status chips. */
export class ChatProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'localAI.chat';
  private view: vscode.WebviewView | undefined;
  private pending = new Map<string, (ok: boolean) => void>();
  private seq = 0;
  private visible = false;
  private onVisible = new Set<(v: boolean) => void>();

  constructor(private readonly d: ChatDeps) {}

  get isVisible(): boolean { return this.visible; }
  onDidChangeVisibility(l: (v: boolean) => void): vscode.Disposable { this.onVisible.add(l); return { dispose: () => this.onVisible.delete(l) }; }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.d.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = buildChatHtml({ cspSource: view.webview.cspSource, nonce: makeNonce(), uri: (f) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString() });
    this.visible = view.visible;
    view.onDidChangeVisibility(() => { this.visible = view.visible; this.onVisible.forEach((l) => l(this.visible)); });
    view.onDidDispose(() => { this.view = undefined; this.visible = false; this.rejectAll(); });
    view.webview.onDidReceiveMessage((m) => void this.onMessage(m));
  }

  private post(msg: unknown): void { void this.view?.webview.postMessage(msg); }
  postStatus(status: StatusSnapshot): void { this.post({ type: 'status', status }); }

  private rejectAll(): void { for (const r of this.pending.values()) r(false); this.pending.clear(); }
  /** Called when the agent is stopped so pending approval cards cannot dangle. */
  cancelPendingApprovals(): void { this.rejectAll(); }

  /** Approval UI hook: inline card in the chat; modal dialog when the chat view is not open. */
  async requestApproval(req: ApprovalRequest): Promise<boolean> {
    if (!this.view) {
      const choice = await vscode.window.showWarningMessage(`${req.title}\n\n${req.detail.slice(0, 600)}`, { modal: true }, 'Approve');
      return choice === 'Approve';
    }
    const id = `ap${++this.seq}`;
    return new Promise<boolean>((resolve) => {
      this.pending.set(id, resolve);
      this.post({ type: 'approval', id, request: req });
    });
  }

  private async onMessage(m: any): Promise<void> {
    switch (m?.type) {
      case 'ready':
        this.post({ type: 'restore', turns: this.d.conversation.all().map((t) => ({ user: t.user, assistant: t.assistant })) });
        this.post({ type: 'busy', busy: this.d.agent.running });
        this.postStatus(await this.d.getStatus());
        break;
      case 'send': await this.handleSend(String(m.text ?? '')); break;
      case 'stop': this.d.agent.stop(); this.rejectAll(); break;
      case 'clear': this.d.conversation.clear(); break;
      case 'approval': { const r = this.pending.get(m.id); if (r) { this.pending.delete(m.id); r(!!m.approved); } break; }
      case 'openFile': this.d.openFile(String(m.file), Number(m.line) || 1); break;
      case 'command': this.d.runCommand(String(m.id)); break;
    }
  }

  private async handleSend(text: string): Promise<void> {
    if (!text.trim() || this.d.agent.running) return;
    const onEvent = (e: AgentEvent) => this.post({ type: 'agentEvent', event: e });
    try {
      await this.d.agent.run(text, onEvent);
    } catch (e) {
      this.d.log.error('Agent run rejected', e);
      onEvent({ type: 'error', message: toUserMessage(e) });
    } finally {
      this.post({ type: 'busy', busy: false });
      this.postStatus(await this.d.getStatus());
    }
  }

  dispose(): void { this.rejectAll(); this.onVisible.clear(); }
}
