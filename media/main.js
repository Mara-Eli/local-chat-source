(function () {
  const vscode = acquireVsCodeApi();
  const $ = s => document.querySelector(s);
  const logArea = $('#log-area'), input = $('#input'), sendBtn = $('#send'), modelSel = $('#model'), providerSel = $('#provider');
  const chips = $('#chips'), banner = $('#banner'), hint = $('#hint');
  const mcpPanel = $('#mcpPanel'), historyPanel = $('#historyPanel'), convList = $('#convList'), search = $('#search');
  const mcpBtn = $('#mcp'), historyBtn = $('#history'), keyBtn = $('#key');

  let busy = false, cur = null, showReasoning = true, currentId = null;
  let convs = [], lastServers = [], providers = [], selectedProvider = '';
  const toolEls = new Map();
  const ctx = new Map();

  // Report script errors to the extension so they reach the log.
  window.addEventListener('error', e => vscode.postMessage({ type: 'webviewError', message: String(e.message), source: String(e.filename) + ':' + e.lineno }));
  window.addEventListener('unhandledrejection', e => vscode.postMessage({ type: 'webviewError', message: 'Unhandled: ' + String(e.reason) }));

  // ---------- helpers ----------
  const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  const nearBottom = () => logArea.scrollHeight - logArea.scrollTop - logArea.clientHeight < 80;
  const scroll = force => { if (force || nearBottom()) logArea.scrollTop = logArea.scrollHeight; };
  function fmtDate(ts) {
    const d = new Date(ts), now = new Date();
    return d.toDateString() === now.toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  // ---------- markdown ----------
  function inline(s) {
    return esc(s).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  }
  function block(text) {
    const out = [];
    for (const para of text.split(/\n{2,}/)) {
      const lines = para.split('\n').filter(l => l.trim() !== '');
      if (!lines.length) continue;
      if (lines.every(l => /^\s*[-*]\s+/.test(l))) out.push('<ul>' + lines.map(l => '<li>' + inline(l.replace(/^\s*[-*]\s+/, '')) + '</li>').join('') + '</ul>');
      else if (lines.every(l => /^\s*\d+[.)]\s+/.test(l))) out.push('<ol>' + lines.map(l => '<li>' + inline(l.replace(/^\s*\d+[.)]\s+/, '')) + '</li>').join('') + '</ol>');
      else if (/^#{1,6}\s/.test(lines[0])) {
        out.push('<p><strong>' + inline(lines[0].replace(/^#{1,6}\s+/, '')) + '</strong></p>');
        if (lines.length > 1) out.push('<p>' + lines.slice(1).map(inline).join('<br>') + '</p>');
      } else out.push('<p>' + lines.map(inline).join('<br>') + '</p>');
    }
    return out.join('');
  }
  function renderMd(src) {
    return src.split(/(```[\s\S]*?(?:```|$))/g).map(part => {
      if (!part.startsWith('```')) return block(part);
      const m = part.match(/^```([^\n]*)\n?([\s\S]*?)(?:```)?$/);
      const lang = m ? m[1].trim() : '', code = m ? m[2].replace(/\n$/, '') : '';
      return '<div class="code"><div class="code-bar"><span>' + esc(lang) + '</span><span class="code-actions"><button data-act="copy">Copy</button><button data-act="insert">Insert at cursor</button></span></div><pre><code>' + esc(code) + '</code></pre></div>';
    }).join('');
  }

  // ---------- messages ----------
  function addUser(text, labels) {
    const m = el('div', 'msg user');
    if (labels && labels.length) {
      const row = el('div', 'user-ctx');
      labels.forEach(l => row.appendChild(el('span', 'chip static', l)));
      m.appendChild(row);
    }
    m.appendChild(el('div', 'body', text));
    logArea.appendChild(m);
  }
  function createAssistant() {
    const msg = el('div', 'msg assistant');
    const think = document.createElement('details');
    think.className = 'think'; think.hidden = true;
    const sum = el('summary', '', 'Thinking');
    think.appendChild(sum);
    const tb = el('div', 'think-body');
    think.appendChild(tb);
    const body = el('div', 'body');
    msg.appendChild(think); msg.appendChild(body);
    logArea.appendChild(msg);
    return { msg, think, sum, tb, body, text: '', reasoning: '' };
  }
  function paint(a) {
    let text = a.text, reasoning = a.reasoning || '', open = false;
    const m = text.match(/^\s*<think>([\s\S]*?)(<\/think>|$)/);
    if (m) { reasoning = (reasoning ? reasoning + '\n' : '') + m[1].trim(); open = m[2] === ''; text = text.slice(m[0].length); }
    const has = showReasoning && reasoning.trim() !== '';
    a.think.hidden = !has;
    if (has) { a.tb.textContent = reasoning.trim(); a.sum.textContent = open ? 'Thinking…' : 'Thought process'; }
    a.body.innerHTML = renderMd(text.replace(/^\s+/, ''));
  }
  function isEmptyAssistant(a) {
    return a.text.replace(/<think>[\s\S]*?(<\/think>|$)/, '').trim() === '' && !(a.reasoning || '').trim() && !/<think>/.test(a.text);
  }

  function toolCard(t) {
    const d = document.createElement('details');
    d.className = 'tool ' + t.state;
    const sum = document.createElement('summary');
    sum.appendChild(el('span', 'tool-name', t.name));
    const label = { pending: 'Needs your approval', running: 'Running', done: 'Done', failed: 'Failed', denied: 'Declined' };
    const state = el('span', 'tool-state', label[t.state] || t.state);
    sum.appendChild(state);
    d.appendChild(sum);
    if (t.via) d.appendChild(el('div', 'label', 'Run by ' + t.via));
    d.appendChild(el('div', 'label', 'Arguments'));
    d.appendChild(el('pre', 'args', JSON.stringify(t.args, null, 2)));
    const rec = { d, state, label };
    if (t.state === 'pending') {
      d.open = true;
      const bar = el('div', 'approve');
      const mk = (txt, cls, ok, always) => {
        const b = el('button', cls, txt);
        b.onclick = () => {
          bar.remove();
          d.classList.remove('pending'); d.classList.add(ok ? 'running' : 'denied');
          state.textContent = ok ? 'Running' : 'Declined';
          if (!ok) d.open = false;
          vscode.postMessage({ type: 'approve', id: t.id, ok, always });
        };
        return b;
      };
      bar.appendChild(mk('Allow', 'primary', true, false));
      bar.appendChild(mk('Always allow this tool', '', true, true));
      bar.appendChild(mk('Decline', '', false, false));
      d.appendChild(bar);
    }
    if (t.result !== undefined) addResult(d, t.result);
    toolEls.set(t.id, rec);
    logArea.appendChild(d);
    return rec;
  }
  function addResult(d, text) {
    d.appendChild(el('div', 'label', 'Result'));
    d.appendChild(el('pre', 'result', text.length > 6000 ? text.slice(0, 6000) + '\n…' : text));
  }

  function renderItems(items) {
    logArea.textContent = ''; toolEls.clear(); cur = null;
    items.forEach(it => {
      if (it.k === 'user') addUser(it.text, it.labels);
      else if (it.k === 'assistant') { const a = createAssistant(); a.text = it.text; a.reasoning = it.reasoning || ''; paint(a); }
      else if (it.k === 'tool') toolCard(it);
      else if (it.k === 'error') { const e = el('div', 'msg error'); e.appendChild(el('div', 'body', it.text)); logArea.appendChild(e); }
    });
    setEmpty();
    scroll(true);
  }
  function setEmpty() {
    if (logArea.children.length) return;
    const e = el('div', 'empty');
    e.appendChild(el('p', '', 'Ask about your code, or have your local model work with your tools.'));
    e.appendChild(el('p', 'sub', 'Add the selection with Ctrl+Alt+L (Cmd+Alt+L on Mac). Saved chats are under History.'));
    logArea.appendChild(e);
  }
  const clearEmpty = () => { const e = logArea.querySelector('.empty'); if (e) e.remove(); };

  // ---------- chips and sending ----------
  function addChip(id, label) {
    if (ctx.has(id)) return;
    ctx.set(id, label);
    const c = el('span', 'chip');
    c.appendChild(el('span', '', label));
    const x = el('button', 'chip-x', '×');
    x.setAttribute('aria-label', 'Remove ' + label);
    x.onclick = () => { ctx.delete(id); c.remove(); vscode.postMessage({ type: 'removeContext', id }); };
    c.appendChild(x);
    chips.appendChild(c);
  }
  function send() {
    if (busy) { vscode.postMessage({ type: 'stop' }); return; }
    const text = input.value.trim();
    if (!text) return;
    clearEmpty();
    addUser(text, [...ctx.values()]);
    scroll(true);
    vscode.postMessage({ type: 'send', text, ctx: [...ctx.keys()] });
    ctx.clear(); chips.textContent = '';
    input.value = ''; autosize();
  }
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 160) + 'px'; }
  function setBusy(b) {
    busy = b;
    sendBtn.textContent = b ? 'Stop' : 'Send';
    sendBtn.classList.toggle('stop', b);
    hint.textContent = b ? 'Working…' : '';
  }

  // ---------- panels ----------
  function showPanel(name) {
    const hist = name === 'history' && historyPanel.hidden, tools = name === 'mcp' && mcpPanel.hidden;
    historyPanel.hidden = !hist; mcpPanel.hidden = !tools;
    historyBtn.setAttribute('aria-expanded', String(hist)); mcpBtn.setAttribute('aria-expanded', String(tools));
    if (hist) { renderHistory(); search.focus(); }
  }
  function renderHistory() {
    const q = search.value.trim().toLowerCase();
    convList.textContent = '';
    const items = convs.filter(c => !q || (c.title || '').toLowerCase().includes(q));
    if (!items.length) convList.appendChild(el('p', 'muted', convs.length ? 'No chats match.' : 'No saved chats yet.'));
    items.forEach(c => {
      const row = el('div', 'conv' + (c.id === currentId ? ' current' : ''));
      const open = el('button', 'conv-open');
      open.appendChild(el('span', 'conv-title', c.title || 'Untitled'));
      open.appendChild(el('span', 'conv-meta', fmtDate(c.updatedAt) + (c.model ? ' · ' + c.model : '')));
      open.onclick = () => { vscode.postMessage({ type: 'openConv', id: c.id }); showPanel(null); };
      const ren = el('button', 'mini', 'Rename'); ren.onclick = () => vscode.postMessage({ type: 'renameConv', id: c.id });
      const del = el('button', 'mini', 'Delete'); del.onclick = () => vscode.postMessage({ type: 'deleteConv', id: c.id });
      row.appendChild(open); row.appendChild(ren); row.appendChild(del);
      convList.appendChild(row);
    });
  }
  function renderMcp() {
    mcpPanel.textContent = '';
    const servers = lastServers;
    const ready = servers.filter(s => s.state === 'ready');
    mcpBtn.textContent = servers.length ? 'Tools ' + ready.reduce((n, s) => n + s.toolCount, 0) : 'Tools';
    if (!servers.length) mcpPanel.appendChild(el('p', 'muted', 'No MCP servers configured. Add some in settings, or import them from LM Studio.'));
    servers.forEach(s => {
      const wrap = el('div', 'srv ' + s.state);
      const head = el('div', 'srv-head');
      head.appendChild(el('span', 'dot'));
      head.appendChild(el('span', 'srv-name', s.name));
      const labels = { ready: s.toolCount + ' tools', connecting: 'Connecting…', disabled: 'Disabled', error: 'Failed', closed: 'Stopped' };
      head.appendChild(el('span', 'srv-state', labels[s.state] || s.state));
      if (s.state !== 'disabled') { const b = el('button', 'mini', 'Restart'); b.onclick = () => vscode.postMessage({ type: 'reconnect', name: s.name }); head.appendChild(b); }
      wrap.appendChild(head);
      if (s.error) wrap.appendChild(el('pre', 'srv-err', s.error));
      else if (s.state === 'ready' && s.tools.length) {
        const det = document.createElement('details');
        det.appendChild(el('summary', 'muted', 'Show tools'));
        s.tools.forEach(t => {
          const row = el('label', 'tool-row');
          const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !t.disabled;
          cb.onchange = () => vscode.postMessage({ type: 'toggleTool', qualified: t.qualified, enabled: cb.checked });
          row.appendChild(cb);
          const txt = el('span', 'tool-row-text');
          txt.appendChild(el('span', 'tool-row-name', t.name));
          if (t.description) txt.appendChild(el('span', 'tool-row-desc', t.description));
          row.appendChild(txt);
          det.appendChild(row);
        });
        wrap.appendChild(det);
      }
      mcpPanel.appendChild(wrap);
    });
    const acts = el('div', 'panel-actions');
    [['Restart all', () => vscode.postMessage({ type: 'reconnect' })], ['Import from LM Studio', () => vscode.postMessage({ type: 'importMcp' })], ['Settings', () => vscode.postMessage({ type: 'openSettings' })], ['Log', () => vscode.postMessage({ type: 'showLog' })]]
      .forEach(([t, fn]) => { const b = el('button', '', t); b.onclick = fn; acts.appendChild(b); });
    mcpPanel.appendChild(acts);
  }
  function showBanner(text, auth) {
    banner.hidden = false; banner.textContent = '';
    banner.appendChild(el('p', '', text));
    const row = el('div', 'banner-actions');
    const r = el('button', '', 'Try again'); r.onclick = () => vscode.postMessage({ type: 'refresh' });
    const l = el('button', '', 'View log'); l.onclick = () => vscode.postMessage({ type: 'showLog' });
    const s = el('button', '', 'Open settings'); s.onclick = () => vscode.postMessage({ type: 'openSettings' });
    row.appendChild(r);
    if (auth) { const k = el('button', 'primary', 'Set API key'); k.onclick = () => vscode.postMessage({ type: 'setKey' }); row.appendChild(k); }
    row.appendChild(l); row.appendChild(s); banner.appendChild(row);
  }

  // ---------- wiring ----------
  sendBtn.onclick = send;
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  $('#new').onclick = () => { vscode.postMessage({ type: 'newChat' }); hint.textContent = 'New chat started'; setTimeout(() => { if (!busy) hint.textContent = ''; }, 1500); input.focus(); };
  historyBtn.onclick = () => showPanel('history');
  mcpBtn.onclick = () => showPanel('mcp');
  keyBtn.onclick = () => vscode.postMessage({ type: 'setKey' });
  $('#refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
  $('#log').onclick = () => vscode.postMessage({ type: 'showLog' });
  $('#export').onclick = () => vscode.postMessage({ type: 'export' });
  $('#clearAll').onclick = () => vscode.postMessage({ type: 'clearHistory' });
  search.addEventListener('input', renderHistory);
  modelSel.onchange = () => vscode.postMessage({ type: 'model', model: modelSel.value });
  providerSel.onchange = () => vscode.postMessage({ type: 'provider', id: providerSel.value });
  logArea.addEventListener('click', e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const code = b.closest('.code').querySelector('code').textContent;
    if (b.dataset.act === 'copy') navigator.clipboard.writeText(code).then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200); }, () => {});
    else vscode.postMessage({ type: 'insert', code });
  });

  window.addEventListener('message', ({ data: m }) => {
    switch (m.type) {
      case 'config': showReasoning = m.showReasoning; document.body.classList.toggle('no-reasoning', !showReasoning); break;
      case 'providers': {
        providers = m.list; selectedProvider = m.selected;
        providerSel.textContent = '';
        m.list.forEach(p => { const o = el('option', '', p.name + (p.type === 'lmstudio-native' ? ' (native)' : '')); o.value = p.id; o.selected = p.id === m.selected; providerSel.appendChild(o); });
        providerSel.hidden = m.list.length < 2;
        const cp = m.list.find(p => p.id === m.selected);
        keyBtn.classList.toggle('on', !!(cp && cp.hasKey));
        keyBtn.title = cp && cp.hasKey ? 'An API key is set for ' + cp.name + '. Click to replace it.' : 'Set an API key for ' + (cp ? cp.name : 'this provider');
        break;
      }
      case 'models': {
        modelSel.textContent = '';
        m.models.forEach(id => { const o = el('option', '', id); o.value = id; o.selected = id === m.selected; modelSel.appendChild(o); });
        if (!m.models.length) { const o = el('option', '', 'No models'); o.value = ''; modelSel.appendChild(o); }
        if (m.error) showBanner(m.error, m.auth); else banner.hidden = true;
        break;
      }
      case 'mcp': lastServers = m.servers; renderMcp(); break;
      case 'contexts': chips.textContent = ''; ctx.clear(); m.items.forEach(i => addChip(i.id, i.label)); break;
      case 'context': addChip(m.item.id, m.item.label); input.focus(); break;
      case 'conversations': convs = m.items; currentId = m.currentId; if (!historyPanel.hidden) renderHistory(); break;
      case 'panel': if (m.name === 'history' && historyPanel.hidden) showPanel('history'); break;
      case 'load': currentId = m.id; renderItems(m.items); if (!historyPanel.hidden) renderHistory(); break;
      case 'busy': setBusy(m.busy); break;
      case 'assistantStart': clearEmpty(); cur = createAssistant(); break;
      case 'delta': if (cur) { cur.text += m.text; paint(cur); scroll(false); } break;
      case 'reasoning': if (cur) { cur.reasoning += m.text; paint(cur); scroll(false); } break;
      case 'assistantEnd':
        if (cur) {
          if (m.text !== undefined && m.text !== null) cur.text = m.text;
          paint(cur);
          if (isEmptyAssistant(cur)) cur.msg.remove();
        }
        cur = null;
        break;
      case 'toolRequest': clearEmpty(); toolCard({ id: m.id, name: m.name, args: m.args, via: m.via, state: m.auto ? 'running' : 'pending' }); scroll(false); break;
      case 'toolResult': {
        const t = toolEls.get(m.id); if (!t) break;
        const st = m.isError ? (t.d.classList.contains('denied') ? 'denied' : 'failed') : 'done';
        t.d.classList.remove('pending', 'running'); t.d.classList.add(st);
        t.state.textContent = t.label[st];
        addResult(t.d, m.text);
        scroll(false);
        break;
      }
      case 'error': {
        clearEmpty();
        const e = el('div', 'msg error'); e.appendChild(el('div', 'body', m.text));
        const row = el('div', 'banner-actions');
        if (m.auth) { const k = el('button', 'primary', 'Set API key'); k.onclick = () => vscode.postMessage({ type: 'setKey' }); row.appendChild(k); }
        const l = el('button', '', 'View log'); l.onclick = () => vscode.postMessage({ type: 'showLog' }); row.appendChild(l);
        e.appendChild(row);
        logArea.appendChild(e); scroll(true);
        break;
      }
    }
  });

  setEmpty();
  vscode.postMessage({ type: 'ready' });
})();
