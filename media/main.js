(function () {
  const vscode = acquireVsCodeApi();
  const $ = s => document.querySelector(s);
  const log = $('#log'), input = $('#input'), sendBtn = $('#send'), modelSel = $('#model');
  const chips = $('#chips'), banner = $('#banner'), mcpPanel = $('#mcpPanel'), mcpBtn = $('#mcp'), hint = $('#hint');

  let busy = false;
  let curBody = null, curMsg = null, curText = '';
  const toolEls = new Map();
  const ctx = new Map(); // id -> label

  // ---------- rendering ----------
  const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  function inline(s) {
    return esc(s)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  }

  function block(text) {
    const out = [];
    for (const para of text.split(/\n{2,}/)) {
      const lines = para.split('\n').filter(l => l.trim() !== '');
      if (!lines.length) continue;
      if (lines.every(l => /^\s*[-*]\s+/.test(l))) {
        out.push('<ul>' + lines.map(l => '<li>' + inline(l.replace(/^\s*[-*]\s+/, '')) + '</li>').join('') + '</ul>');
      } else if (lines.every(l => /^\s*\d+[.)]\s+/.test(l))) {
        out.push('<ol>' + lines.map(l => '<li>' + inline(l.replace(/^\s*\d+[.)]\s+/, '')) + '</li>').join('') + '</ol>');
      } else if (/^#{1,6}\s/.test(lines[0])) {
        out.push('<p><strong>' + inline(lines[0].replace(/^#{1,6}\s+/, '')) + '</strong></p>');
        if (lines.length > 1) out.push('<p>' + lines.slice(1).map(inline).join('<br>') + '</p>');
      } else {
        out.push('<p>' + lines.map(inline).join('<br>') + '</p>');
      }
    }
    return out.join('');
  }

  function renderMd(src) {
    return src.split(/(```[\s\S]*?(?:```|$))/g).map(part => {
      if (!part.startsWith('```')) return block(part);
      const m = part.match(/^```([^\n]*)\n?([\s\S]*?)(?:```)?$/);
      const lang = m ? m[1].trim() : '';
      const code = m ? m[2].replace(/\n$/, '') : '';
      return '<div class="code"><div class="code-bar"><span>' + esc(lang) +
        '</span><span class="code-actions"><button data-act="copy">Copy</button>' +
        '<button data-act="insert">Insert at cursor</button></span></div><pre><code>' +
        esc(code) + '</code></pre></div>';
    }).join('');
  }

  function nearBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  }
  function scroll(force) {
    if (force || nearBottom()) log.scrollTop = log.scrollHeight;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function addUser(text, labels) {
    const m = el('div', 'msg user');
    if (labels.length) {
      const row = el('div', 'user-ctx');
      labels.forEach(l => row.appendChild(el('span', 'chip static', l)));
      m.appendChild(row);
    }
    m.appendChild(el('div', 'body', text));
    log.appendChild(m);
    scroll(true);
  }

  function setEmpty() {
    if (log.children.length) return;
    const e = el('div', 'empty');
    e.appendChild(el('p', '', 'Ask about your code, or have your local model work with your tools.'));
    e.appendChild(el('p', 'sub', 'Add the current selection with Ctrl+Alt+L (Cmd+Alt+L on Mac). Set up tools under Tools.'));
    log.appendChild(e);
  }
  function clearEmpty() {
    const e = log.querySelector('.empty');
    if (e) e.remove();
  }

  // ---------- chips ----------
  function addChip(id, label) {
    if (ctx.has(id)) return;
    ctx.set(id, label);
    const c = el('span', 'chip');
    c.dataset.id = id;
    c.appendChild(el('span', '', label));
    const x = el('button', 'chip-x', '×');
    x.setAttribute('aria-label', 'Remove ' + label);
    x.onclick = () => { ctx.delete(id); c.remove(); vscode.postMessage({ type: 'removeContext', id }); };
    c.appendChild(x);
    chips.appendChild(c);
  }

  // ---------- send ----------
  function send() {
    if (busy) { vscode.postMessage({ type: 'stop' }); return; }
    const text = input.value.trim();
    if (!text) return;
    clearEmpty();
    addUser(text, [...ctx.values()]);
    vscode.postMessage({ type: 'send', text, ctx: [...ctx.keys()] });
    ctx.clear(); chips.textContent = '';
    input.value = ''; autosize();
  }
  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  }
  function setBusy(b) {
    busy = b;
    sendBtn.textContent = b ? 'Stop' : 'Send';
    sendBtn.classList.toggle('stop', b);
    hint.textContent = b ? 'Working…' : '';
  }

  sendBtn.onclick = send;
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  $('#new').onclick = () => vscode.postMessage({ type: 'newChat' });
  $('#refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
  modelSel.onchange = () => vscode.postMessage({ type: 'model', model: modelSel.value });
  mcpBtn.onclick = () => {
    mcpPanel.hidden = !mcpPanel.hidden;
    mcpBtn.setAttribute('aria-expanded', String(!mcpPanel.hidden));
  };

  log.addEventListener('click', e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const code = b.closest('.code').querySelector('code').textContent;
    if (b.dataset.act === 'copy') {
      navigator.clipboard.writeText(code).then(() => {
        b.textContent = 'Copied';
        setTimeout(() => (b.textContent = 'Copy'), 1200);
      }, () => {});
    } else {
      vscode.postMessage({ type: 'insert', code });
    }
  });

  // ---------- tool cards ----------
  function toolCard(id, name, args, auto) {
    const d = document.createElement('details');
    d.className = 'tool ' + (auto ? 'running' : 'pending');
    const sum = document.createElement('summary');
    sum.appendChild(el('span', 'tool-name', name));
    const state = el('span', 'tool-state', auto ? 'Running' : 'Needs your approval');
    sum.appendChild(state);
    d.appendChild(sum);
    d.appendChild(el('div', 'label', 'Arguments'));
    d.appendChild(el('pre', 'args', JSON.stringify(args, null, 2)));
    if (!auto) {
      d.open = true;
      const bar = el('div', 'approve');
      const mk = (txt, cls, ok, always) => {
        const b = el('button', cls, txt);
        b.onclick = () => {
          bar.remove();
          d.classList.remove('pending'); d.classList.add(ok ? 'running' : 'denied');
          state.textContent = ok ? 'Running' : 'Declined';
          if (!ok) d.open = false;
          vscode.postMessage({ type: 'approve', id, ok, always });
        };
        return b;
      };
      bar.appendChild(mk('Allow', 'primary', true, false));
      bar.appendChild(mk('Always allow this tool', '', true, true));
      bar.appendChild(mk('Decline', '', false, false));
      d.appendChild(bar);
    }
    d.dataset.state = '';
    toolEls.set(id, { d, state });
    log.appendChild(d);
    scroll(false);
  }

  // ---------- incoming ----------
  window.addEventListener('message', ({ data: m }) => {
    switch (m.type) {
      case 'models': {
        modelSel.textContent = '';
        m.models.forEach(id => {
          const o = el('option', '', id); o.value = id; o.selected = id === m.selected;
          modelSel.appendChild(o);
        });
        if (!m.models.length) {
          const o = el('option', '', 'No models'); o.value = ''; modelSel.appendChild(o);
        }
        if (m.error) {
          banner.hidden = false; banner.textContent = '';
          banner.appendChild(el('p', '', m.error));
          const row = el('div', 'banner-actions');
          const r = el('button', '', 'Try again'); r.onclick = () => vscode.postMessage({ type: 'refresh' });
          const s = el('button', '', 'Open settings'); s.onclick = () => vscode.postMessage({ type: 'openSettings' });
          row.appendChild(r); row.appendChild(s); banner.appendChild(row);
        } else banner.hidden = true;
        setEmpty();
        break;
      }
      case 'mcp': {
        const ready = m.servers.filter(s => s.state === 'ready');
        const tools = ready.reduce((n, s) => n + s.toolCount, 0);
        mcpBtn.textContent = m.servers.length ? 'Tools ' + tools : 'Tools';
        mcpPanel.textContent = '';
        if (!m.servers.length) {
          mcpPanel.appendChild(el('p', '', 'No MCP servers configured. Add some in settings to give your model tools.'));
        }
        m.servers.forEach(s => {
          const row = el('div', 'srv ' + s.state);
          row.appendChild(el('span', 'dot'));
          row.appendChild(el('span', 'srv-name', s.name));
          const label = s.state === 'ready' ? s.toolCount + ' tools' : s.state === 'connecting' ? 'Connecting…' : s.state === 'disabled' ? 'Disabled' : 'Failed';
          row.appendChild(el('span', 'srv-state', label));
          mcpPanel.appendChild(row);
          if (s.error) mcpPanel.appendChild(el('p', 'srv-err', s.error));
        });
        const acts = el('div', 'banner-actions');
        const rc = el('button', '', 'Reconnect'); rc.onclick = () => vscode.postMessage({ type: 'reconnect' });
        const st = el('button', '', 'Edit settings'); st.onclick = () => vscode.postMessage({ type: 'openSettings' });
        acts.appendChild(rc); acts.appendChild(st); mcpPanel.appendChild(acts);
        break;
      }
      case 'contexts': m.items.forEach(i => addChip(i.id, i.label)); break;
      case 'context': addChip(m.item.id, m.item.label); input.focus(); break;
      case 'busy': setBusy(m.busy); break;
      case 'assistantStart':
        clearEmpty();
        curMsg = el('div', 'msg assistant');
        curBody = el('div', 'body'); curText = '';
        curMsg.appendChild(curBody); log.appendChild(curMsg);
        break;
      case 'delta':
        if (!curBody) break;
        curText += m.text; curBody.innerHTML = renderMd(curText); scroll(false);
        break;
      case 'assistantEnd':
        if (curMsg && !curText.trim()) curMsg.remove();
        curMsg = curBody = null;
        break;
      case 'toolRequest': toolCard(m.id, m.name, m.args, m.auto); break;
      case 'toolResult': {
        const t = toolEls.get(m.id); if (!t) break;
        t.d.classList.remove('pending', 'running');
        t.d.classList.add(m.isError ? 'failed' : 'done');
        t.state.textContent = m.isError ? 'Failed' : 'Done';
        t.d.appendChild(el('div', 'label', 'Result'));
        t.d.appendChild(el('pre', 'result', m.text.length > 6000 ? m.text.slice(0, 6000) + '\n…' : m.text));
        scroll(false);
        break;
      }
      case 'error': {
        clearEmpty();
        const e = el('div', 'msg error'); e.appendChild(el('div', 'body', m.text));
        log.appendChild(e); scroll(true);
        break;
      }
      case 'cleared':
        log.textContent = ''; toolEls.clear(); ctx.clear(); chips.textContent = '';
        curBody = curMsg = null; setEmpty();
        break;
    }
  });

  setEmpty();
  vscode.postMessage({ type: 'ready' });
})();
