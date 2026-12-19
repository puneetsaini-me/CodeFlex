/** HTML shell of the chat webview. Scripts are local files loaded under a strict nonce-based CSP. */
export function buildChatHtml(o: { cspSource: string; nonce: string; uri: (file: string) => string }): string {
  const { cspSource, nonce, uri } = o;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'; img-src ${cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('chat.css')}">
<title>Local AI Assistant</title>
</head>
<body>
  <div id="status"></div>
  <div id="index"></div>
  <div id="messages"><div class="empty">Ask about this repository, or request a change.<br>Everything runs locally when Ollama is selected.</div></div>
  <div id="changes"></div>
  <div id="composer">
    <textarea id="input" rows="3" placeholder="Ask a question or describe a change…  (Enter to send, Shift+Enter for a new line)"></textarea>
    <div id="actions">
      <span><button id="send">Send</button> <button id="stop" class="secondary" style="display:none">Stop</button></span>
      <button id="clear" class="secondary" title="Clear conversation">Clear</button>
    </div>
  </div>
  <script nonce="${nonce}" src="${uri('markdown.js')}"></script>
  <script nonce="${nonce}" src="${uri('chat.js')}"></script>
</body>
</html>`;
}

export function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}
