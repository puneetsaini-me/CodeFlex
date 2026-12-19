/* Webview controller for the Local AI Assistant chat. All user/model text goes through LocalAIMarkdown (escapes HTML). */
(function () {
  const vscode = acquireVsCodeApi();
  const md = window.LocalAIMarkdown;
  const $ = (id) => document.getElementById(id);
  const messages = $('messages'), input = $('input'), sendBtn = $('send'), stopBtn = $('stop');
  let busy = false, currentText = null, currentRaw = '', toolCards = new Map();

  function el(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; }
  function scroll() { messages.scrollTop = messages.scrollHeight; }
  function clearEmpty() { const e = messages.querySelector('.empty'); if (e) e.remove(); }
  function setBusy(b) { busy = b; sendBtn.disabled = b; stopBtn.style.display = b ? '' : 'none'; input.disabled = false; }
  function endText() { currentText = null; currentRaw = ''; }

  function addUser(text) { clearEmpty(); const m = el('div', 'msg user'); m.textContent = text; messages.appendChild(m); endText(); scroll(); }
  function appendAssistant(delta) {
    clearEmpty();
    if (!currentText) { currentText = el('div', 'msg assistant'); messages.appendChild(currentText); currentRaw = ''; }
    currentRaw += delta; currentText.innerHTML = md.renderMarkdown(currentRaw); scroll();
  }
  function addNote(text, cls) { const n = el('div', 'note' + (cls ? ' ' + cls : '')); n.textContent = text; messages.appendChild(n); scroll(); }
  function addError(text) { clearEmpty(); const m = el('div', 'msg error'); m.textContent = text; messages.appendChild(m); endText(); scroll(); }

  function chip(text, cls, onclick, title) { const c = el('span', 'chip ' + (cls || '') + (onclick ? ' click' : '')); c.textContent = text; if (title) c.title = title; if (onclick) c.onclick = onclick; return c; }
  const cmd = (id) => () => vscode.postMessage({ type: 'command', id });

  function renderStatus(s) {
    const bar = $('status'); bar.innerHTML = '';
    bar.appendChild(chip(`${s.providerLabel} · ${s.model}`, s.provider.ok ? 'ok' : 'bad', cmd('selectModel'), s.provider.message));
    bar.appendChild(chip('Connect cloud', '', cmd('connectCloud'), 'OpenRouter, Groq, or Google AI Studio — base URL, API key, and model ID'));
    bar.appendChild(chip(s.localMode ? '🔒 Local mode' : '☁ Cloud allowed', s.localMode ? 'ok' : 'warn', cmd('openSettings'), 'localAI.localMode'));
    if (s.provider.provider === 'ollama') {
      const o = s.provider.details || {};
      const label = o.running === false ? 'Ollama: not running' : o.modelInstalled === false ? 'Ollama: model missing' : s.provider.ok ? 'Ollama: connected' : 'Ollama: ' + s.provider.message.slice(0, 40);
      bar.appendChild(chip(label, s.provider.ok ? 'ok' : 'bad', cmd(o.running === false ? 'checkOllama' : 'downloadModel'), s.provider.message));
    }
    bar.appendChild(chip(s.sqry.available ? `Sqry ${s.sqry.version || ''}` : 'Sqry: missing', s.sqry.available ? 'ok' : 'bad', s.sqry.available ? cmd('checkSqry') : cmd('installSqry'), s.sqry.problem || s.sqry.path || ''));
    const idx = $('index'); idx.innerHTML = ''; let show = false;
    for (const r of s.sqry.repos) {
      const row = el('div'); show = true;
      const when = r.lastUpdated ? new Date(r.lastUpdated).toLocaleTimeString() : '—';
      row.textContent = `${r.name}: ${r.phase}${r.fileCount !== undefined ? ` · ${r.fileCount} files` : ''}${r.symbolCount !== undefined ? ` · ${r.symbolCount} symbols` : ''} · updated ${when}${r.message && r.phase !== 'ready' ? ' — ' + r.message : ''}`;
      idx.appendChild(row);
      if (r.phase === 'indexing' || r.phase === 'updating') idx.appendChild(el('div', 'bar'));
    }
    idx.style.display = show ? 'block' : 'none';
    const ch = $('changes');
    if (s.changes.length) {
      ch.style.display = 'flex'; ch.innerHTML = '';
      const t = el('span'); t.textContent = `${s.changes.length} file(s) changed by the agent:`; ch.appendChild(t);
      const review = el('button', 'secondary'); review.textContent = 'Review changes'; review.onclick = () => vscode.postMessage({ type: 'command', id: 'reviewChanges' }); ch.appendChild(review);
      const keep = el('button', 'secondary'); keep.textContent = 'Keep'; keep.onclick = () => vscode.postMessage({ type: 'command', id: 'keepChanges' }); ch.appendChild(keep);
      const rev = el('button', 'secondary'); rev.textContent = 'Revert all'; rev.onclick = () => vscode.postMessage({ type: 'command', id: 'revertChanges' }); ch.appendChild(rev);
    } else ch.style.display = 'none';
  }

  function onAgentEvent(e) {
    switch (e.type) {
      case 'status': addNote(e.message); break;
      case 'context': {
        const d = el('details', 'card');
        d.innerHTML = `<summary>Context: ${e.files.length} snippet(s) · ${e.source} · ~${e.tokens} tokens · ${e.intent}</summary>`;
        const refs = el('div', 'refs');
        for (const f of e.files) { const a = el('a', 'ref'); a.href = '#'; a.textContent = `${f.file}:${f.startLine}-${f.endLine}`; a.title = f.reason; a.dataset.file = f.file; a.dataset.line = f.startLine; refs.appendChild(a); }
        d.appendChild(refs);
        for (const n of e.notes || []) { const x = el('div', 'note'); x.textContent = n; d.appendChild(x); }
        messages.appendChild(d); endText(); scroll(); break;
      }
      case 'text': appendAssistant(e.delta); break;
      case 'plan': { endText(); const m = el('div', 'msg assistant'); m.innerHTML = '<strong>Proposed plan</strong>' + md.renderMarkdown(e.text); messages.appendChild(m); scroll(); break; }
      case 'planDecision': addNote(e.approved ? 'Plan approved.' : 'Plan rejected.'); break;
      case 'toolStart': {
        endText();
        const d = el('details', 'card tool run');
        const s = el('summary'); s.textContent = `${e.name} ${shortArgs(e.args)}`; d.appendChild(s);
        const pre = el('pre'); pre.textContent = JSON.stringify(e.args, null, 2); d.appendChild(pre);
        messages.appendChild(d); toolCards.set(e.id, d); scroll(); break;
      }
      case 'toolEnd': {
        const d = toolCards.get(e.id); if (!d) break;
        d.classList.remove('run'); d.classList.add(e.ok ? 'ok' : 'err');
        d.querySelector('summary').textContent = `${e.summary} · ${e.durationMs}ms${e.truncated ? ' · output truncated' : ''}`; break;
      }
      case 'iteration': break;
      case 'done': {
        setBusy(false); endText();
        if (e.cancelled) addNote('Stopped.');
        if (e.changedFiles && e.changedFiles.length) addNote('Changed: ' + e.changedFiles.join(', '));
        break;
      }
      case 'error': addError(e.message); setBusy(false); break;
    }
  }
  function shortArgs(a) { const v = a && (a.path || a.symbol || a.query || a.pattern || a.command || a.file); return v ? String(v).slice(0, 60) : ''; }

  function showApproval(id, req) {
    endText();
    const box = el('div', 'approval' + (req.destructive ? ' destructive' : ''));
    const t = el('strong'); t.textContent = req.title; box.appendChild(t);
    const pre = el('pre'); pre.textContent = req.detail; box.appendChild(pre);
    const row = el('div'); row.style.display = 'flex'; row.style.gap = '6px';
    const ok = el('button'); ok.textContent = req.kind === 'plan' ? 'Approve plan' : 'Approve';
    const no = el('button', 'secondary'); no.textContent = 'Reject';
    const done = (approved) => { box.classList.add('done'); ok.disabled = no.disabled = true; vscode.postMessage({ type: 'approval', id, approved }); };
    ok.onclick = () => done(true); no.onclick = () => done(false);
    row.appendChild(ok); row.appendChild(no); box.appendChild(row);
    messages.appendChild(box); scroll();
  }

  function send() {
    const text = input.value.trim(); if (!text || busy) return;
    input.value = ''; addUser(text); setBusy(true); vscode.postMessage({ type: 'send', text });
  }
  sendBtn.onclick = send;
  stopBtn.onclick = () => vscode.postMessage({ type: 'stop' });
  $('clear').onclick = () => { messages.innerHTML = '<div class="empty">Conversation cleared.</div>'; toolCards.clear(); endText(); vscode.postMessage({ type: 'clear' }); };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); } });
  messages.addEventListener('click', (ev) => {
    const a = ev.target.closest && ev.target.closest('a.ref');
    if (a) { ev.preventDefault(); vscode.postMessage({ type: 'openFile', file: a.dataset.file, line: Number(a.dataset.line) || 1 }); }
  });

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    switch (m.type) {
      case 'status': renderStatus(m.status); break;
      case 'agentEvent': onAgentEvent(m.event); break;
      case 'approval': showApproval(m.id, m.request); break;
      case 'busy': setBusy(m.busy); break;
      case 'restore': messages.innerHTML = ''; for (const t of m.turns) { addUser(t.user); appendAssistant(t.assistant); endText(); } if (!m.turns.length) messages.innerHTML = '<div class="empty">Ask about this repository, or request a change.<br>Everything runs locally when Ollama is selected.</div>'; break;
    }
  });
  setBusy(false);
  vscode.postMessage({ type: 'ready' });
})();
