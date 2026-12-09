  let projects = [];
  let currentProject = null;
  let allSessions = [];
  let currentSession = null;
  let availableEngines = [];
  let defaultEngineId = 'agy';
  let modelsCacheByEngine = {};
  let currentTab = 'chat';
  let chatWs = null;

  // File manager state
  let currentRelDir = '';
  let openedFileRel = null;
  let openedFileMeta = null;
  let fileViewMode = 'edit';
  let editorDirty = false;
  let filesTreeCollapsed = localStorage.getItem('agydesk_files_tree_collapsed') === '1';

  // Font size state
  let currentFontSize = parseInt(localStorage.getItem('agydesk_font_size') || '14', 10);
  if (isNaN(currentFontSize) || currentFontSize < 11 || currentFontSize > 22) currentFontSize = 14;

  // Shell state
  let term = null, fitAddon = null, ptyWs = null, ptySessionId = null;

  function applyFontSize(size) {
    currentFontSize = Math.max(11, Math.min(22, size));
    localStorage.setItem('agydesk_font_size', String(currentFontSize));
    document.documentElement.style.setProperty('--font-size', currentFontSize + 'px');
    document.documentElement.style.setProperty('--code-font-size', Math.max(11, currentFontSize - 1) + 'px');
    const valEl = document.getElementById('fontSizeVal');
    if (valEl) valEl.textContent = currentFontSize + 'px';
    if (term) {
      term.options.fontSize = Math.max(11, currentFontSize - 1);
      if (currentTab === 'shell' && fitAddon) {
        fitAddon.fit();
        if (ptyWs && ptyWs.readyState === 1) {
          ptyWs.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      }
    }
  }
  function changeFontSize(delta) {
    applyFontSize(currentFontSize + delta);
  }

  let currentChatWidth = localStorage.getItem('agydesk_chat_width') || '880';
  function applyChatWidth(val) {
    if (val === 'full') {
      currentChatWidth = 'full';
      localStorage.setItem('agydesk_chat_width', 'full');
      document.documentElement.style.setProperty('--chat-max-width', '100%');
      const el = document.getElementById('chatWidthVal');
      if (el) el.textContent = '全宽';
      return;
    }
    const num = Math.max(640, Math.min(1600, parseInt(val, 10) || 880));
    currentChatWidth = String(num);
    localStorage.setItem('agydesk_chat_width', currentChatWidth);
    document.documentElement.style.setProperty('--chat-max-width', num + 'px');
    const el = document.getElementById('chatWidthVal');
    if (el) el.textContent = num + 'px';
  }
  function changeChatWidth(delta) {
    if (currentChatWidth === 'full') {
      if (delta < 0) applyChatWidth(1600);
      return;
    }
    const next = (parseInt(currentChatWidth, 10) || 880) + delta;
    if (next > 1600) applyChatWidth('full');
    else applyChatWidth(next);
  }
  function cycleChatWidth() {
    const presets = ['880', '1120', 'full', '720'];
    const idx = presets.indexOf(currentChatWidth);
    applyChatWidth(presets[(idx + 1) % presets.length]);
  }
  applyChatWidth(currentChatWidth);

  function toggleFilesTree(force) {
    filesTreeCollapsed = typeof force === 'boolean' ? force : !filesTreeCollapsed;
    localStorage.setItem('agydesk_files_tree_collapsed', filesTreeCollapsed ? '1' : '0');
    const layout = document.getElementById('filesLayout');
    const btn = document.getElementById('toggleTreeBtn');
    if (layout) layout.classList.toggle('tree-collapsed', filesTreeCollapsed);
    if (btn) btn.textContent = filesTreeCollapsed ? '▶ 展开目录' : '◀ 目录';
  }

  function toggleSidebar(open) {
    document.getElementById('sidebar').classList.toggle('open', open);
    document.getElementById('overlay').classList.toggle('open', open || (window.innerWidth <= 768 && fileDrawerOpen));
  }
  function closeAllDrawers() {
    document.getElementById('sidebar').classList.remove('open');
    if (window.innerWidth <= 768 && fileDrawerOpen) toggleFileDrawer(false);
    document.getElementById('overlay').classList.remove('open');
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function formatSize(bytes) {
    if (bytes < 1024) return bytes + 'B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + 'K';
    return (bytes / (1024 * 1024)).toFixed(1) + 'M';
  }
  function renderMarkdown(text) {
    if (window.marked && typeof window.marked.parse === 'function') {
      return window.marked.parse(text || '', { breaks: true, gfm: true });
    }
    return '<pre style="white-space:pre-wrap">' + escapeHtml(text || '') + '</pre>';
  }
  if (window.mermaid) {
    window.mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'loose' });
  }
  async function renderMermaidIn(container) {
    if (!container || !window.mermaid) return;
    const codes = container.querySelectorAll('pre > code.language-mermaid');
    if (!codes.length) return;
    const nodes = [];
    codes.forEach((codeEl) => {
      if (codeEl.closest('.msg[data-running="1"]')) return;
      const pre = codeEl.parentElement;
      const src = codeEl.textContent || '';
      const wrap = document.createElement('div');
      wrap.className = 'mermaid-block';
      const inner = document.createElement('div');
      inner.className = 'mermaid';
      inner.textContent = src;
      wrap.appendChild(inner);
      pre.replaceWith(wrap);
      nodes.push({ inner, wrap, src });
    });
    for (const item of nodes) {
      try {
        await window.mermaid.run({ nodes: [item.inner] });
      } catch (err) {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = item.src;
        pre.appendChild(code);
        item.wrap.replaceWith(pre);
      }
    }
  }

  // ---- WebSocket ----
  function connectChatWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    chatWs = new WebSocket(`${proto}//${location.host}/ws/chat`);
    chatWs.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'projects') {
        projects = msg.projects;
        renderProjectList();
      } else if (msg.type === 'sessions') {
        allSessions = msg.sessions;
        renderSessionList();
        updateTopbar();
      } else if (currentSession && msg.sessionId === currentSession.id) {
        if (msg.type === 'message_added') {
          if (!currentSession.messages.some((m) => m.id === msg.message.id)) {
            currentSession.messages.push(msg.message);
            renderMessages(true, true);
          }
        } else if (msg.type === 'assistant_update') {
          const m = currentSession.messages.find((x) => x.id === msg.messageId);
          if (m) {
            m.steps = msg.steps;
            if (msg.conversationId) currentSession.conversationId = msg.conversationId;
            renderMessages(true);
          }
        } else if (msg.type === 'assistant_done') {
          const m = currentSession.messages.find((x) => x.id === msg.messageId);
          if (m) {
            m.status = msg.status;
            m.durationSeconds = msg.durationSeconds;
            m.usage = msg.usage;
            m.error = msg.error;
            if (msg.questions) m.questions = msg.questions;
            if (msg.conversationId) currentSession.conversationId = msg.conversationId;
            renderMessages(true);
          }
          updateTopbar();
        }
      }
    };
    chatWs.onclose = () => setTimeout(connectChatWs, 1500);
  }

  // ---- Projects ----
  async function initLoad() {
    const [pr, sr] = await Promise.all([fetch('/api/projects'), fetch('/api/sessions')]);
    projects = (await pr.json()).projects || [];
    allSessions = (await sr.json()).sessions || [];
    if (projects.length > 0) await selectProject(projects[0].id);
  }

  async function selectProject(pid) {
    currentProject = projects.find((p) => p.id === pid) || projects[0];
    currentRelDir = '';
    openedFileRel = null;
    resetEditor();
    renderProjectList();
    renderSessionList();

    const projSessions = allSessions.filter((s) => s.projectId === currentProject.id);
    if (projSessions.length > 0) {
      await selectSession(projSessions[0].id);
    } else {
      await createSession();
    }
    if (fileDrawerOpen) loadFiles('');
  }

  function renderProjectList() {
    const el = document.getElementById('projectList');
    el.innerHTML = projects.map((p) => `
      <div class="proj-item ${currentProject && currentProject.id === p.id ? 'active' : ''}" onclick="selectProject('${p.id}')">
        <span class="proj-emoji">${escapeHtml(p.emoji || '📁')}</span>
        <div class="proj-meta">
          <div class="proj-name">${escapeHtml(p.name)}</div>
          <div class="proj-path">${escapeHtml(p.path)}</div>
        </div>
        <div class="proj-actions">
          <button class="icon-btn" onclick="deleteProject(event, '${p.id}')" title="移除项目">×</button>
        </div>
      </div>
    `).join('');
  }

  async function deleteProject(e, pid) {
    e.stopPropagation();
    if (!confirm('确定移除该项目及其会话？（不会删除磁盘文件）')) return;
    const r = await fetch(`/api/projects/${pid}`, { method: 'DELETE' });
    const data = await r.json();
    if (!r.ok) return showToast(data.error || '删除失败', 'err');
    await initLoad();
  }

  function openProjectModal() {
    document.getElementById('projModal').classList.add('open');
    browseDir(document.getElementById('projPathInput').value || appSettings.defaultCwd || '');
  }
  function closeProjectModal() {
    document.getElementById('projModal').classList.remove('open');
  }
  async function browseDir(dirPath) {
    const r = await fetch(`/api/fs/dirs?path=${encodeURIComponent(dirPath)}`);
    if (!r.ok) return;
    const data = await r.json();
    document.getElementById('projPathInput').value = data.path;
    const list = document.getElementById('dirBrowser');
    list.innerHTML = `<div class="dir-opt" onclick="browseDir('${escapeHtml(data.parent)}')">⬆️ .. (上级目录)</div>` +
      data.dirs.map((d) => `<div class="dir-opt" onclick="browseDir('${escapeHtml(d.path)}')">📁 ${escapeHtml(d.name)}</div>`).join('');
  }
  async function submitProject() {
    const body = {
      emoji: document.getElementById('projEmojiInput').value.trim() || '📁',
      name: document.getElementById('projNameInput').value.trim(),
      path: document.getElementById('projPathInput').value.trim(),
    };
    const r = await fetch('/api/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await r.json();
    if (!r.ok) return showToast(data.error || '创建失败', 'err');
    closeProjectModal();
    projects.push(data.project);
    allSessions = (await (await fetch('/api/sessions')).json()).sessions;
    await selectProject(data.project.id);
  }

  // ---- Sessions ----
  async function selectSession(id) {
    const r = await fetch(`/api/sessions/${id}`);
    const data = await r.json();
    currentSession = data.session;
    if (!currentSession.engine) currentSession.engine = 'agy';
    renderSessionList();
    updateTopbar();
    loadModels(currentSession.engine);
    renderMessages(true, true);
    toggleSidebar(false);
    if (currentTab === 'shell') initShellForSession();
  }

  async function createSession() {
    if (!currentProject) return;
    const engine = (currentSession && currentSession.engine) || defaultEngineId || 'agy';
    const r = await fetch('/api/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: currentProject.id, title: '新会话', engine }),
    });
    const data = await r.json();
    allSessions = (await (await fetch('/api/sessions')).json()).sessions;
    await selectSession(data.session.id);
  }

  async function deleteSession(e, id) {
    e.stopPropagation();
    if (!confirm('确定删除这个会话？')) return;
    await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
    allSessions = (await (await fetch('/api/sessions')).json()).sessions;
    if (currentSession && currentSession.id === id) {
      const next = allSessions.find((s) => s.projectId === currentProject.id);
      if (next) await selectSession(next.id);
      else await createSession();
    } else {
      renderSessionList();
    }
  }

  let searchMatchedIds = null;
  let searchTimer = null;
  function onSessionSearch(val) {
    clearTimeout(searchTimer);
    const q = (val || '').trim();
    if (!q) { searchMatchedIds = null; renderSessionList(); return; }
    searchTimer = setTimeout(async () => {
      try {
        const pid = currentProject ? `&projectId=${encodeURIComponent(currentProject.id)}` : '';
        const r = await fetch(`/api/sessions/search?q=${encodeURIComponent(q)}${pid}`);
        const data = await r.json();
        searchMatchedIds = new Set((data.results || []).map((x) => x.id));
      } catch {
        searchMatchedIds = null;
      }
      renderSessionList();
    }, 200);
  }

  function showToast(msg, type = 'info') {
    const wrap = document.getElementById('toastWrap');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => { el.remove(); }, 2800);
  }

  function renderSessionList() {
    const el = document.getElementById('sessionList');
    if (!currentProject) { el.innerHTML = ''; return; }
    const list = allSessions.filter((s) => s.projectId === currentProject.id && (!searchMatchedIds || searchMatchedIds.has(s.id)));
    el.innerHTML = list.map((s) => {
      const eng = s.engine || 'agy';
      return `
      <div class="session-item ${currentSession && currentSession.id === s.id ? 'active' : ''}" onclick="selectSession('${s.id}')">
        <span class="session-engine-tag eng-${escapeHtml(eng)}" title="CLI: ${escapeHtml(eng)}">${escapeHtml(eng)}</span>
        <span class="session-title">${escapeHtml(s.title)}</span>
        ${s.running ? '<span class="badge-run"></span>' : `
          <div class="session-actions">
            <button class="icon-btn" onclick="renameSession(event, '${s.id}')" title="重命名">✎</button>
            <button class="icon-btn" onclick="deleteSession(event, '${s.id}')" title="删除">×</button>
          </div>`}
      </div>
    `;
    }).join('') || '<div style="padding:12px;color:var(--dim);font-size:12px;">无匹配会话</div>';
  }

  async function renameSession(e, id) {
    e.stopPropagation();
    const s = allSessions.find((x) => x.id === id);
    const next = prompt('新会话名称:', s ? s.title : '');
    if (!next || !next.trim()) return;
    const r = await fetch(`/api/sessions/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: next.trim() }),
    });
    if (!r.ok) return showToast('重命名失败', 'err');
    if (currentSession && currentSession.id === id) {
      currentSession.title = next.trim();
      updateTopbar();
    }
    showToast('会话已重命名', 'ok');
  }

  function getEngineMeta(engineId) {
    return availableEngines.find((e) => e.id === engineId) || availableEngines[0] || {
      id: engineId || 'agy',
      name: engineId || 'Antigravity',
      shortLabel: engineId || 'agy',
      available: true,
      modes: [{ id: '', label: '⚡ 自动执行' }],
    };
  }

  function renderEngineSelect() {
    const sel = document.getElementById('engineSelect');
    if (!sel || availableEngines.length === 0) return;
    const cur = (currentSession && currentSession.engine) || defaultEngineId || 'agy';
    sel.innerHTML = availableEngines.map((e) => {
      const suffix = e.available ? '' : ' (未安装)';
      const disabled = (!e.available && e.id !== cur) ? 'disabled' : '';
      return `<option value="${escapeHtml(e.id)}" ${disabled} title="${escapeHtml(e.installHint || '')}">${escapeHtml(e.name)}${suffix}</option>`;
    }).join('');
    sel.value = cur;
  }

  function renderModeSelect(engineId) {
    const modeEl = document.getElementById('modeSelect');
    if (!modeEl) return;
    const meta = getEngineMeta(engineId);
    const modes = (meta && Array.isArray(meta.modes) && meta.modes.length > 0)
      ? meta.modes
      : [{ id: '', label: '⚡ 自动执行' }];
    modeEl.innerHTML = modes.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`).join('');
    const curMode = (currentSession && currentSession.mode) || '';
    modeEl.value = modes.some((m) => m.id === curMode) ? curMode : modes[0].id;
    modeEl.style.display = modes.length > 1 ? '' : 'none';
  }

  async function loadEngines() {
    try {
      const r = await fetch('/api/engines');
      const data = await r.json();
      availableEngines = data.engines || [];
      defaultEngineId = data.defaultEngine || 'agy';
      renderEngineSelect();
      if (currentSession) renderModeSelect(currentSession.engine || 'agy');
    } catch {}
  }

  function updateTopbar() {
    if (currentProject) {
      document.getElementById('topProj').textContent = `${currentProject.emoji} ${currentProject.name}`;
    }
    if (!currentSession) return;
    const eng = currentSession.engine || 'agy';
    document.getElementById('topTitle').textContent = currentSession.title;
    const badge = document.getElementById('brandBadge');
    if (badge) badge.textContent = eng;
    const engEl = document.getElementById('engineSelect');
    if (engEl) {
      if (availableEngines.length > 0) renderEngineSelect();
      engEl.value = eng;
    }
    renderModeSelect(eng);
    const ms = document.getElementById('modelSelect');
    if (ms) ms.value = (currentSession.model || '').split(/\s+/)[0] || '';
    const sMeta = allSessions.find((x) => x.id === currentSession.id);
    const running = sMeta ? sMeta.running : false;
    if (engEl) engEl.disabled = running;
    document.getElementById('abortBtn').style.display = running ? 'inline-flex' : 'none';
    document.getElementById('sendBtn').disabled = running;
    const cBtn = document.getElementById('compactBtn');
    if (cBtn && !cBtn.dataset.compacting) cBtn.disabled = running;
  }

  async function loadModels(engineId) {
    const eng = engineId || (currentSession && currentSession.engine) || defaultEngineId || 'agy';
    const renderOptions = (models) => {
      const ms = document.getElementById('modelSelect');
      if (!ms) return;
      if (currentSession && (currentSession.engine || 'agy') !== eng) return;
      const cur = currentSession ? (currentSession.model || '') : '';
      ms.innerHTML = '<option value="">默认模型</option>' + (models || []).map((m) => {
        let id = '';
        let label = '';
        if (typeof m === 'string') {
          const parts = m.trim().split(/\s{2,}|\t/);
          id = (parts[0] || '').trim();
          label = (parts[1] || id).trim();
        } else {
          id = (m.id || '').trim();
          label = (m.label || id).trim();
        }
        return `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
      }).join('');
      ms.value = cur.split(/\s+/)[0] || '';
    };
    if (modelsCacheByEngine[eng]) {
      renderOptions(modelsCacheByEngine[eng]);
      return;
    }
    try {
      const r = await fetch(`/api/models?engine=${encodeURIComponent(eng)}`);
      const data = await r.json();
      modelsCacheByEngine[eng] = data.models || [];
      renderOptions(modelsCacheByEngine[eng]);
    } catch {}
  }

  async function changeSessionEngine(engineId) {
    if (!currentSession || !engineId) return;
    const prev = currentSession.engine || 'agy';
    if (engineId === prev) return;
    if (currentSession.messages && currentSession.messages.length > 0) {
      const ok = confirm(`切换引擎至 ${engineId} 会重置当前底层会话上下文（网页历史记录保留），是否继续？`);
      if (!ok) {
        const sel = document.getElementById('engineSelect');
        if (sel) sel.value = prev;
        return;
      }
    }
    const r = await fetch(`/api/sessions/${currentSession.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: engineId }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      showToast(data.error || '切换引擎失败', 'err');
      const sel = document.getElementById('engineSelect');
      if (sel) sel.value = prev;
      return;
    }
    currentSession.engine = engineId;
    currentSession.conversationId = null;
    currentSession.model = '';
    currentSession.mode = '';
    updateTopbar();
    renderSessionList();
    loadModels(engineId);
    const meta = getEngineMeta(engineId);
    showToast(`已切换引擎: ${meta.name}`, 'ok');
  }

  async function changeSessionModel(modelId) {
    if (!currentSession) return;
    currentSession.model = modelId || '';
    const r = await fetch(`/api/sessions/${currentSession.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: currentSession.model }),
    });
    if (r.ok) showToast(currentSession.model ? `已切换模型: ${currentSession.model}` : '已恢复默认模型', 'ok');
  }

  async function changeSessionMode(mode) {
    if (!currentSession) return;
    currentSession.mode = mode || '';
    const r = await fetch(`/api/sessions/${currentSession.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: currentSession.mode }),
    });
    if (r.ok) {
      const names = { '': '⚡ 自动执行', plan: '📋 仅规划 (plan)', 'accept-edits': '✏️ 允许编辑' };
      showToast(`执行模式: ${names[currentSession.mode] || currentSession.mode}`, 'ok');
    }
  }

  function retryFromAssistant(idx) {
    if (!currentSession || !currentSession.messages) return;
    for (let i = idx - 1; i >= 0; i--) {
      const prev = currentSession.messages[i];
      if (prev && prev.role === 'user' && prev.text) {
        const inp = document.getElementById('promptInput');
        inp.value = prev.text;
        sendPrompt();
        return;
      }
    }
    showToast('未找到对应的上一条提问', 'err');
  }

  function sendTermKey(seq) {
    if (ptyWs && ptyWs.readyState === 1) {
      ptyWs.send(JSON.stringify({ type: 'input', data: seq }));
      if (term) term.focus();
    } else {
      showToast('终端尚未连接', 'err');
    }
  }

  async function restartBackendService() {
    if (!confirm('确定重启 AgyDesk 后端服务？重启约需 3~4 秒。')) return;
    closeSettingsModal();
    showToast('正在重启后端服务，请稍候...', 'info');
    try {
      await fetch('/api/system/restart', { method: 'POST' });
    } catch {}
    setTimeout(() => location.reload(), 4000);
  }

  // ---- Chat Render ----
  const openTools = new Set();
  function toggleTool(key) {
    if (openTools.has(key)) openTools.delete(key); else openTools.add(key);
    const card = document.getElementById(key);
    if (card) card.classList.toggle('open', openTools.has(key));
  }

  function scrollChatToBottom() {
    const box = document.getElementById('messages');
    box.scrollTop = box.scrollHeight;
    updateScrollBottomBtn();
  }
  function updateScrollBottomBtn() {
    const box = document.getElementById('messages');
    const btn = document.getElementById('scrollBottomBtn');
    if (!box || !btn) return;
    const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
    btn.hidden = dist < 100;
  }
  document.getElementById('messages').addEventListener('scroll', updateScrollBottomBtn);

  function renderUserText(text) {
    return escapeHtml(text || '').replace(/(^|\s)@([^\s@]+)/g, (match, lead, pathToken) => {
      return `${lead}<a class="chat-file-ref" href="#" onclick="event.preventDefault(); openFileByPath('${pathToken.replace(/'/g, "\\'")}')">@${pathToken}</a>`;
    });
  }

  document.getElementById('messages').addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (href.startsWith('file://')) {
      e.preventDefault();
      openFileByPath(href);
    } else if (/^https?:\/\//i.test(href)) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener');
    }
  });

  function renderMessages(scrollBottom, forceScroll = false) {
    const box = document.getElementById('messages');
    const wasNearBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) < 80;
    if (!currentSession || currentSession.messages.length === 0) {
      box.innerHTML = `<div class="empty-state"><h3>${escapeHtml(currentProject ? currentProject.emoji + ' ' + currentProject.name : 'AgyDesk')}</h3><p>工作目录：<code>${escapeHtml(currentProject ? currentProject.path : '')}</code></p><p>结构化流式对话，无 TUI 光标重绘，告别重复双排。</p></div>`;
      updateScrollBottomBtn();
      return;
    }

    box.innerHTML = currentSession.messages.map((m, idx) => {
      if (m.role === 'compact') {
        const key = `compact-${m.id}`;
        const isOpen = openTools.has(key);
        return `
          <div class="msg">
            <div class="compact-card ${isOpen ? 'open' : ''}" id="${key}">
              <div class="compact-head" onclick="toggleTool('${key}')">
                <span>🗜️ 上下文已压缩 · 后续对话已切换至轻量化上下文</span>
                <span>${isOpen ? '收起摘要' : '查看摘要'}</span>
              </div>
              <div class="compact-body"><div class="md-body">${renderMarkdown(m.text || '')}</div></div>
            </div>
          </div>`;
      }
      if (m.role === 'user') return `<div class="msg"><div class="msg-user">${renderUserText(m.text)}</div></div>`;
      const stepsHtml = (m.steps || []).map((st) => {
        if (st.type === 'tool') {
          const key = `tool-${m.id}-${st.stepIndex}`;
          const isOpen = openTools.has(key);
          const icon = st.state === 'DONE' ? '✓' : '⏳';
          const dur = st.durationSeconds ? ` · ${st.durationSeconds.toFixed(2)}s` : '';
          const params = st.parameters || {};
          const rawPath = params.Path || params.TargetFile || params.path || params.file || '';
          const openBtn = rawPath
            ? `<button class="tool-open-btn" onclick="event.stopPropagation(); openToolFile('${escapeHtml(rawPath)}')" title="预览/打开文件">📄 打开</button>`
            : '';
          let bodyHtml = '';
          if (typeof params.Target === 'string' && typeof params.Replacement === 'string') {
            bodyHtml = `<div class="diff-box">` +
              (rawPath ? `<div style="color:var(--muted);margin-bottom:4px;">${escapeHtml(rawPath)}</div>` : '') +
              `<div class="diff-del">- ${escapeHtml(params.Target)}</div>` +
              `<div class="diff-add">+ ${escapeHtml(params.Replacement)}</div>` +
              (st.output ? `<div style="margin-top:6px;color:var(--muted);">${escapeHtml(st.output)}</div>` : '') +
              `</div>`;
          } else {
            const detail = [
              st.parameters ? `参数:\n${JSON.stringify(st.parameters, null, 2)}` : '',
              st.output ? `输出:\n${st.output}` : '',
            ].filter(Boolean).join('\n\n');
            bodyHtml = escapeHtml(detail || '执行中...');
          }
          return `
            <div class="tool-card ${isOpen ? 'open' : ''}" id="${key}">
              <div class="tool-head" onclick="toggleTool('${key}')">
                <span class="tool-name">${icon} <strong>${escapeHtml(st.toolName || 'tool')}</strong>${dur}</span>
                <span>${openBtn}${isOpen ? '收起' : '详情'}</span>
              </div>
              <div class="tool-body">${bodyHtml}</div>
            </div>`;
        }
        return `<div class="md-body">${renderMarkdown(st.text || '')}</div>`;
      }).join('');

      const runningHint = m.status === 'RUNNING' && (!m.steps || m.steps.length === 0)
        ? `<div style="color:var(--muted);font-size:12.5px;">思考中...</div>` : '';
      const errHtml = m.error ? `<div class="err-box">${escapeHtml(m.error)}</div>` : '';
      const metaParts = [];
      if (m.status && m.status !== 'RUNNING') metaParts.push(m.status);
      if (m.durationSeconds != null) metaParts.push(`${m.durationSeconds.toFixed(2)}s`);
      if (m.usage && m.usage.total_tokens) metaParts.push(`${m.usage.total_tokens} tokens`);
      const retryBtn = m.status !== 'RUNNING'
        ? `<button class="retry-btn" onclick="retryFromAssistant(${idx})" title="重新发送上一条提问">↻ 重试</button>`
        : '';
      const metaHtml = (metaParts.length || retryBtn)
        ? `<div class="msg-meta"><span>${metaParts.join(' · ')}</span>${retryBtn}</div>` : '';
      const qCardHtml = renderQuestionCard(m);
      return `<div class="msg" data-running="${m.status === 'RUNNING' ? '1' : '0'}"><div class="msg-assistant">${stepsHtml}${runningHint}${errHtml}${qCardHtml}${metaHtml}</div></div>`;
    }).join('');

    renderMermaidIn(box);
    box.querySelectorAll('pre').forEach((pre) => {
      if (pre.querySelector('.copy-code-btn')) return;
      const btn = document.createElement('button');
      btn.className = 'copy-code-btn';
      btn.textContent = '复制';
      btn.onclick = () => {
        navigator.clipboard?.writeText(pre.querySelector('code')?.innerText || pre.innerText);
        btn.textContent = '已复制';
        setTimeout(() => (btn.textContent = '复制'), 1200);
      };
      pre.appendChild(btn);
    });
    if (scrollBottom && (wasNearBottom || forceScroll)) box.scrollTop = box.scrollHeight;
    updateScrollBottomBtn();
  }

  async function sendPrompt() {
    if (!currentSession) return;
    const input = document.getElementById('promptInput');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    input.style.height = '40px';
    if (chatWs && chatWs.readyState === 1) {
      chatWs.send(JSON.stringify({ type: 'send', sessionId: currentSession.id, prompt: text }));
    } else {
      await fetch(`/api/sessions/${currentSession.id}/send`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: text }),
      });
    }
  }
  async function abortCurrent() {
    if (currentSession) await fetch(`/api/sessions/${currentSession.id}/abort`, { method: 'POST' });
  }

  // ---- File Manager ----
  const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif']);
  const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac']);
  const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv']);
  const MD_EXTS = new Set(['.md', '.markdown']);
  const CODE_EXTS = new Set(['.js', '.ts', '.jsx', '.tsx', '.py', '.go', '.rs', '.sh', '.java', '.c', '.cpp', '.h', '.css', '.scss', '.sql', '.yaml', '.yml', '.toml', '.xml']);

  function getFileExt(name) {
    const i = name.lastIndexOf('.');
    return i >= 0 ? name.slice(i).toLowerCase() : '';
  }

  function getFileIcon(name, isDir) {
    if (isDir) return '📁';
    const ext = getFileExt(name);
    if (MD_EXTS.has(ext)) return '📝';
    if (IMAGE_EXTS.has(ext) || ext === '.svg') return '🖼️';
    if (ext === '.pdf') return '📕';
    if (AUDIO_EXTS.has(ext)) return '🎵';
    if (VIDEO_EXTS.has(ext)) return '🎬';
    if (ext === '.csv' || ext === '.tsv') return '📊';
    if (ext === '.json') return '⚙️';
    if (ext === '.html' || ext === '.htm') return '🌐';
    if (CODE_EXTS.has(ext)) return '💻';
    return '📄';
  }

  function parseCsv(text, delimiter = ',') {
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') { inQuotes = false; }
        else { cell += ch; }
      } else {
        if (ch === '"') { inQuotes = true; }
        else if (ch === delimiter) { row.push(cell); cell = ''; }
        else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          row.push(cell); rows.push(row); row = []; cell = '';
        } else { cell += ch; }
      }
    }
    if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
    return rows;
  }

  let fileScope = localStorage.getItem('agydesk_file_scope') === 'fs' ? 'fs' : 'project';
  let fileClipboard = null; // { op: 'copy' | 'cut', projectId, rel, name, isDir }
  let draggedFileRel = null;

  function activeFileProjectId() {
    if (fileScope === 'fs') return '__fs__';
    return currentProject ? currentProject.id : '';
  }

  function updateScopeButtons() {
    const pBtn = document.getElementById('scopeProjBtn');
    const fBtn = document.getElementById('scopeFsBtn');
    if (pBtn) pBtn.classList.toggle('active', fileScope === 'project');
    if (fBtn) fBtn.classList.toggle('active', fileScope === 'fs');
  }
  updateScopeButtons();

  function setFileScope(scope) {
    if (scope !== 'project' && scope !== 'fs') return;
    fileScope = scope;
    localStorage.setItem('agydesk_file_scope', scope);
    updateScopeButtons();
    if (scope === 'fs') {
      const startRel = currentProject && currentProject.path ? currentProject.path.replace(/^\/+/, '') : '';
      loadFiles(startRel);
    } else {
      loadFiles('');
    }
  }

  function closeFileCtxMenu() {
    const m = document.getElementById('fileCtxMenu');
    if (m) m.hidden = true;
  }

  function positionCtxMenu(menu, x, y) {
    menu.hidden = false;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const mw = menu.offsetWidth || 160;
    const mh = menu.offsetHeight || 220;
    const left = Math.max(8, Math.min(x, vw - mw - 8));
    const top = Math.max(8, Math.min(y, vh - mh - 8));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function openFileCtxMenu(e, rel, isDir) {
    e.preventDefault();
    e.stopPropagation();
    const menu = document.getElementById('fileCtxMenu');
    if (!menu) return;
    const safeRel = escapeHtml(rel);
    const items = [];
    if (isDir) {
      items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); loadFiles('${safeRel}')">📂 打开目录</button>`);
    } else {
      items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); openFile('${safeRel}')">👁️ 打开 / 预览</button>`);
      items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); citeFileInChat('${safeRel}')">@ 引用到对话</button>`);
    }
    items.push('<div class="ctx-sep"></div>');
    items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); setFileClipboard('copy', '${safeRel}', ${!!isDir})">📋 复制</button>`);
    items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); setFileClipboard('cut', '${safeRel}', ${!!isDir})">✂️ 剪切 / 移动</button>`);
    if (fileClipboard && fileClipboard.projectId === activeFileProjectId()) {
      items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); pasteFileHere()">📥 粘贴到当前目录</button>`);
    }
    items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); renameFileByRel('${safeRel}')">✎ 重命名</button>`);
    if (!isDir) {
      items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); downloadFileByRel('${safeRel}')">⬇ 下载</button>`);
    }
    items.push('<div class="ctx-sep"></div>');
    items.push(`<button class="ctx-item danger" onclick="closeFileCtxMenu(); deleteFileByRel('${safeRel}')">✕ 删除</button>`);
    menu.innerHTML = items.join('');
    positionCtxMenu(menu, e.clientX, e.clientY);
  }

  function openBlankCtxMenu(e) {
    if (e.target.closest('.file-row')) return;
    e.preventDefault();
    const menu = document.getElementById('fileCtxMenu');
    if (!menu) return;
    const items = [];
    if (fileClipboard && fileClipboard.projectId === activeFileProjectId()) {
      items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); pasteFileHere()">📥 粘贴到此处</button>`);
      items.push('<div class="ctx-sep"></div>');
    }
    items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); newFile()">📄 新建文件</button>`);
    items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); newFolder()">📁 新建文件夹</button>`);
    items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); document.getElementById('uploadInput').click()">⬆️ 上传文件</button>`);
    items.push(`<button class="ctx-item" onclick="closeFileCtxMenu(); loadFiles(currentRelDir)">🔄 刷新</button>`);
    menu.innerHTML = items.join('');
    positionCtxMenu(menu, e.clientX, e.clientY);
  }

  window.addEventListener('click', closeFileCtxMenu);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeFileCtxMenu(); });

  function renderFileClipboardBar() {
    const bar = document.getElementById('fileClipboardBar');
    if (!bar) return;
    const pid = activeFileProjectId();
    if (!fileClipboard || !pid || fileClipboard.projectId !== pid) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    const label = fileClipboard.op === 'cut' ? '✂️ 剪切' : '📋 复制';
    bar.hidden = false;
    bar.innerHTML = `
      <span class="file-clipboard-text" title="${escapeHtml(fileClipboard.rel)}">${label}: ${escapeHtml(fileClipboard.name)}</span>
      <div style="display:flex;gap:4px;flex-shrink:0;">
        <button class="btn btn-primary btn-sm" onclick="pasteFileHere()">📥 粘贴</button>
        <button class="btn btn-sm" onclick="clearFileClipboard()">取消</button>
      </div>`;
  }

  function setFileClipboard(op, rel, isDir) {
    const pid = activeFileProjectId();
    if (!pid || !rel) return;
    const name = rel.split('/').pop() || rel;
    fileClipboard = { op, projectId: pid, rel, name, isDir: !!isDir };
    renderFileClipboardBar();
    loadFiles(currentRelDir);
    showToast(op === 'cut' ? `已剪切 ${name}，进入目标目录后右键或点“粘贴”` : `已复制 ${name}，进入目标目录后右键或点“粘贴”`, 'info');
  }

  function clearFileClipboard() {
    fileClipboard = null;
    renderFileClipboardBar();
    loadFiles(currentRelDir);
  }

  async function pasteFileHere() {
    const pid = activeFileProjectId();
    if (!pid || !fileClipboard || fileClipboard.projectId !== pid) return;
    const destRel = currentRelDir ? `${currentRelDir}/${fileClipboard.name}` : fileClipboard.name;
    if (fileClipboard.op === 'copy') {
      const r = await fetch('/api/files/copy', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: pid, srcRel: fileClipboard.rel, destRel }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return showToast(data.error || '复制失败', 'err');
      showToast(`已复制到 ${data.rel || destRel}`, 'ok');
      await loadFiles(currentRelDir);
    } else {
      const r = await fetch('/api/files/rename', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: pid, oldRel: fileClipboard.rel, newRel: destRel }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return showToast(data.error || '移动失败', 'err');
      if (openedFileRel === fileClipboard.rel) {
        openedFileRel = data.rel;
        document.getElementById('editorPath').textContent = fileScope === 'fs' ? '/' + data.rel : data.rel;
      }
      fileClipboard = null;
      renderFileClipboardBar();
      showToast(`已移动到 ${data.rel || destRel}`, 'ok');
      await loadFiles(currentRelDir);
    }
  }

  function onFileDragStart(e, rel) {
    draggedFileRel = rel;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', rel);
  }
  function onDirDragOver(e, rowEl) {
    if (!draggedFileRel) return;
    e.preventDefault();
    e.stopPropagation();
    rowEl.classList.add('drop-target');
  }
  function onDirDragLeave(rowEl) {
    rowEl.classList.remove('drop-target');
  }
  async function onDirDrop(e, targetDir, rowEl) {
    rowEl.classList.remove('drop-target');
    const pid = activeFileProjectId();
    if (!draggedFileRel || !pid) return;
    e.preventDefault();
    e.stopPropagation();
    const srcRel = draggedFileRel;
    draggedFileRel = null;
    if (srcRel === targetDir) return;
    const baseName = srcRel.split('/').pop();
    const newRel = targetDir ? `${targetDir}/${baseName}` : baseName;
    if (newRel === srcRel) return;
    const r = await fetch('/api/files/rename', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: pid, oldRel: srcRel, newRel }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return showToast(data.error || '移动失败', 'err');
    if (openedFileRel === srcRel) {
      openedFileRel = data.rel;
      document.getElementById('editorPath').textContent = fileScope === 'fs' ? '/' + data.rel : data.rel;
    }
    showToast(`已移动到 ${data.rel || newRel}`, 'ok');
    await loadFiles(currentRelDir);
  }

  async function loadFiles(rel = '') {
    const pid = activeFileProjectId();
    if (!pid) return;
    currentRelDir = rel;
    const chk = document.getElementById('drawerHiddenChk');
    const hidden = chk && chk.checked ? '1' : '0';
    const r = await fetch(`/api/files/list?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(rel)}&hidden=${hidden}`);
    const data = await r.json();
    if (!r.ok) return showToast(data.error || '加载失败', 'err');
    renderFileClipboardBar();

    // Breadcrumb
    const parts = rel ? rel.split('/').filter(Boolean) : [];
    let acc = '';
    const rootLabel = fileScope === 'fs' ? '/' : escapeHtml(currentProject ? currentProject.name : '项目');
    const crumbs = [`<span class="crumb" onclick="loadFiles('')">${rootLabel}</span>`];
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const target = acc;
      crumbs.push(`<span>/</span><span class="crumb" onclick="loadFiles('${escapeHtml(target)}')">${escapeHtml(part)}</span>`);
    }
    const drawerBc = document.getElementById('drawerBreadcrumb');
    if (drawerBc) drawerBc.innerHTML = crumbs.join('');

    const drawerListEl = document.getElementById('drawerFileList');
    let drawerHtml = '';
    if (rel) {
      const parent = parts.slice(0, -1).join('/');
      const safeParent = escapeHtml(parent);
      drawerHtml += `<div class="file-row" onclick="loadFiles('${safeParent}')" ondragover="onDirDragOver(event, this)" ondragleave="onDirDragLeave(this)" ondrop="onDirDrop(event, '${safeParent}', this)"><div class="file-name"><span>⬆️</span><span>..</span></div></div>`;
    }
    drawerHtml += data.items.map((it) => {
      const icon = getFileIcon(it.name, it.isDir);
      const active = openedFileRel === it.rel ? 'active' : '';
      const cutCls = (fileClipboard && fileClipboard.op === 'cut' && fileClipboard.projectId === pid && fileClipboard.rel === it.rel) ? 'cut-pending' : '';
      const safeRel = escapeHtml(it.rel);
      const click = it.isDir ? `loadFiles('${safeRel}')` : `openFile('${safeRel}')`;
      const dropAttrs = it.isDir
        ? `ondragover="onDirDragOver(event, this)" ondragleave="onDirDragLeave(this)" ondrop="onDirDrop(event, '${safeRel}', this)"`
        : '';
      return `
        <div class="file-row ${active} ${cutCls}" draggable="true" ondragstart="onFileDragStart(event, '${safeRel}')" oncontextmenu="openFileCtxMenu(event, '${safeRel}', ${!!it.isDir})" ${dropAttrs} onclick="${click}">
          <div class="file-name"><span>${icon}</span><span>${escapeHtml(it.name)}</span></div>
          <span class="file-size">${it.isDir ? '' : formatSize(it.size)}</span>
          <button class="icon-btn file-more-btn" onclick="openFileCtxMenu(event, '${safeRel}', ${!!it.isDir})" title="更多操作 (也可右键)">⋯</button>
        </div>`;
    }).join('');
    if (drawerListEl) drawerListEl.innerHTML = drawerHtml || '<div style="padding:14px;color:var(--dim);font-size:12px;">空目录</div>';
  }

  function resetEditor() {
    openedFileRel = null;
    openedFileMeta = null;
    fileViewMode = 'edit';
    editorDirty = false;
    document.getElementById('editorPath').textContent = '未选择文件';
    document.getElementById('editorActions').hidden = true;
    document.getElementById('modeSwitch').hidden = true;
    document.getElementById('formatJsonBtn').hidden = true;
    document.getElementById('previewArea').hidden = true;
    document.getElementById('previewArea').innerHTML = '';
    const area = document.getElementById('editorArea');
    area.hidden = false;
    area.value = '';
    area.disabled = true;
  }

  function renderFilePreview() {
    if (!openedFileRel || !openedFileMeta) return;
    const previewEl = document.getElementById('previewArea');
    const ext = openedFileMeta.ext || getFileExt(openedFileRel);
    const pid = openedFilePid || activeFileProjectId();
    const rawUrl = `/api/files/raw?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(openedFileRel)}`;

    if (IMAGE_EXTS.has(ext) || ext === '.svg') {
      previewEl.innerHTML = `<div class="media-preview"><img src="${rawUrl}" alt="${escapeHtml(openedFileRel)}" /></div>`;
      return;
    }
    if (ext === '.pdf') {
      previewEl.innerHTML = `<iframe class="iframe-preview" src="${rawUrl}"></iframe>`;
      return;
    }
    if (AUDIO_EXTS.has(ext)) {
      previewEl.innerHTML = `<div class="media-preview"><div style="color:var(--muted);font-size:13px;">🎵 ${escapeHtml(openedFileRel)}</div><audio controls src="${rawUrl}"></audio></div>`;
      return;
    }
    if (VIDEO_EXTS.has(ext)) {
      previewEl.innerHTML = `<div class="media-preview"><video controls src="${rawUrl}"></video></div>`;
      return;
    }

    const content = document.getElementById('editorArea').value;
    if (MD_EXTS.has(ext)) {
      previewEl.innerHTML = `<div class="md-body md-preview">${renderMarkdown(content)}</div>`;
      renderMermaidIn(previewEl);
      return;
    }
    if (ext === '.csv' || ext === '.tsv') {
      const rows = parseCsv(content, ext === '.tsv' ? '\t' : ',');
      if (rows.length === 0) {
        previewEl.innerHTML = '<div style="color:var(--dim);">空表格</div>';
        return;
      }
      const head = rows[0].map((c) => `<th>${escapeHtml(c)}</th>`).join('');
      const body = rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('');
      previewEl.innerHTML = `<div class="csv-wrap"><table class="csv-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
      return;
    }
    if (ext === '.html' || ext === '.htm') {
      const iframe = document.createElement('iframe');
      iframe.className = 'iframe-preview';
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.srcdoc = content;
      previewEl.innerHTML = '';
      previewEl.appendChild(iframe);
      return;
    }
  }

  function setFileMode(mode) {
    fileViewMode = mode;
    const area = document.getElementById('editorArea');
    const previewEl = document.getElementById('previewArea');
    const prevBtn = document.getElementById('previewModeBtn');
    const editBtn = document.getElementById('editModeBtn');
    if (prevBtn) prevBtn.classList.toggle('active', mode === 'preview');
    if (editBtn) editBtn.classList.toggle('active', mode === 'edit');

    if (mode === 'preview') {
      area.hidden = true;
      previewEl.hidden = false;
      renderFilePreview();
    } else {
      previewEl.hidden = true;
      area.hidden = false;
      area.focus();
    }
  }

  function formatCurrentJson() {
    const area = document.getElementById('editorArea');
    try {
      const parsed = JSON.parse(area.value);
      area.value = JSON.stringify(parsed, null, 2);
      editorDirty = true;
    } catch (e) {
      showToast('JSON 格式有误: ' + e.message, 'err');
    }
  }

  let openedFilePid = null;

  async function openFileByPath(rawPath) {
    if (!rawPath) return;
    let p = String(rawPath).trim();
    if (p.startsWith('file://')) {
      p = p.slice('file://'.length);
      const hashIdx = p.indexOf('#');
      if (hashIdx >= 0) p = p.slice(0, hashIdx);
      try { p = decodeURIComponent(p); } catch {}
    }
    if (!p) return;
    if (p.startsWith('/')) {
      await openFile(p.replace(/^\/+/, ''), '__fs__');
    } else if (currentProject) {
      await openFile(p, currentProject.id);
    }
  }

  async function openFile(rel, overridePid = null) {
    const pid = overridePid || activeFileProjectId();
    if (!pid) return;
    if (editorDirty && !confirm('当前文件未保存，确定切换？')) return;
    const r = await fetch(`/api/files/read?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(rel)}`);
    const data = await r.json();
    if (!r.ok) return showToast(data.error || '读取失败', 'err');

    const ext = data.ext || getFileExt(rel);
    openedFileRel = rel;
    openedFilePid = pid;
    openedFileMeta = { ext, binary: !!data.binary, media: !!data.media, size: data.size };
    editorDirty = false;
    document.getElementById('editorPath').textContent = pid === '__fs__' ? '/' + rel : rel;
    document.getElementById('editorActions').hidden = false;
    document.getElementById('fileModal').classList.add('open');

    const area = document.getElementById('editorArea');
    const modeSwitch = document.getElementById('modeSwitch');
    const formatBtn = document.getElementById('formatJsonBtn');
    const saveBtn = document.getElementById('saveFileBtn');

    const isPureMedia = IMAGE_EXTS.has(ext) || ext === '.pdf' || AUDIO_EXTS.has(ext) || VIDEO_EXTS.has(ext);
    const isPreviewableText = MD_EXTS.has(ext) || ext === '.csv' || ext === '.tsv' || ext === '.html' || ext === '.htm' || ext === '.svg';

    formatBtn.hidden = ext !== '.json';

    if (isPureMedia) {
      area.value = '';
      area.disabled = true;
      saveBtn.hidden = true;
      modeSwitch.hidden = true;
      setFileMode('preview');
    } else if (data.binary) {
      area.value = `[二进制文件，大小 ${formatSize(data.size)}，请点击右上角“下载”查看]`;
      area.disabled = true;
      saveBtn.hidden = false;
      saveBtn.disabled = true;
      modeSwitch.hidden = true;
      setFileMode('edit');
    } else {
      area.value = data.content;
      area.disabled = false;
      saveBtn.hidden = false;
      saveBtn.disabled = false;
      modeSwitch.hidden = !isPreviewableText;
      const defaultPreview = MD_EXTS.has(ext) || ext === '.csv' || ext === '.tsv' || ext === '.svg';
      setFileMode(defaultPreview ? 'preview' : 'edit');
    }
    loadFiles(currentRelDir);
  }

  async function saveCurrentFile() {
    const pid = openedFilePid || activeFileProjectId();
    if (!pid || !openedFileRel) return;
    const content = document.getElementById('editorArea').value;
    const r = await fetch('/api/files/write', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: pid, rel: openedFileRel, content }),
    });
    if (!r.ok) return showToast('保存失败（请检查文件权限）', 'err');
    editorDirty = false;
    const btn = document.getElementById('saveFileBtn');
    btn.textContent = '已保存 ✓';
    setTimeout(() => (btn.textContent = '保存 (Ctrl+S)'), 1200);
    loadFiles(currentRelDir);
  }

  async function newFile() {
    const pid = activeFileProjectId();
    if (!pid) return;
    const name = prompt('新文件名（如 notes.md）:');
    if (!name || !name.trim()) return;
    const rel = currentRelDir ? `${currentRelDir}/${name.trim()}` : name.trim();
    await fetch('/api/files/write', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: pid, rel, content: '' }),
    });
    await loadFiles(currentRelDir);
    await openFile(rel);
  }

  async function newFolder() {
    const pid = activeFileProjectId();
    if (!pid) return;
    const name = prompt('新文件夹名称:');
    if (!name || !name.trim()) return;
    const rel = currentRelDir ? `${currentRelDir}/${name.trim()}` : name.trim();
    await fetch('/api/files/mkdir', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: pid, rel }),
    });
    await loadFiles(currentRelDir);
  }

  async function renameCurrentFile() {
    const pid = activeFileProjectId();
    if (!pid || !openedFileRel) return;
    const next = prompt('新路径/文件名:', openedFileRel);
    if (!next || !next.trim() || next.trim() === openedFileRel) return;
    const r = await fetch('/api/files/rename', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: pid, oldRel: openedFileRel, newRel: next.trim() }),
    });
    const data = await r.json();
    if (!r.ok) return showToast(data.error || '重命名失败', 'err');
    openedFileRel = data.rel;
    document.getElementById('editorPath').textContent = fileScope === 'fs' ? '/' + data.rel : data.rel;
    await loadFiles(currentRelDir);
  }

  function downloadCurrentFile() {
    const pid = openedFilePid || activeFileProjectId();
    if (!pid || !openedFileRel) return;
    window.open(`/api/files/download?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(openedFileRel)}`, '_blank');
  }

  async function deleteCurrentFile() {
    const pid = openedFilePid || activeFileProjectId();
    if (!pid || !openedFileRel) return;
    if (!confirm(`确定永久删除 ${openedFileRel}？`)) return;
    const r = await fetch(`/api/files/delete?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(openedFileRel)}`, { method: 'DELETE' });
    if (!r.ok) return showToast('删除失败', 'err');
    resetEditor();
    document.getElementById('fileModal').classList.remove('open');
    await loadFiles(currentRelDir);
  }

  async function uploadFiles(fileList) {
    const pid = activeFileProjectId();
    if (!pid || !fileList || fileList.length === 0) return;
    for (const file of fileList) {
      const rel = currentRelDir ? `${currentRelDir}/${file.name}` : file.name;
      await fetch(`/api/files/upload?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(rel)}`, {
        method: 'POST', body: file,
      });
    }
    document.getElementById('uploadInput').value = '';
    await loadFiles(currentRelDir);
  }

  function closeFileModal() {
    if (editorDirty && !confirm('当前文件未保存，确定关闭？')) return;
    document.getElementById('fileModal').classList.remove('open');
    resetEditor();
  }

  function citeFileInChat(rel) {
    if (!rel) return;
    const ta = document.getElementById('promptInput');
    const refPath = fileScope === 'fs' ? '/' + rel.replace(/^\/+/, '') : rel;
    ta.value = (ta.value ? ta.value + ' ' : '') + `@${refPath} `;
    document.getElementById('fileModal').classList.remove('open');
    if (currentTab !== 'chat') switchTab('chat');
    ta.focus();
  }

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.getElementById('fileModal').classList.contains('open')) {
      closeFileModal();
    }
  });

  function downloadFileByRel(rel) {
    const pid = activeFileProjectId();
    if (!pid || !rel) return;
    window.open(`/api/files/download?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(rel)}`, '_blank');
  }

  async function renameFileByRel(rel) {
    const pid = activeFileProjectId();
    if (!pid || !rel) return;
    const next = prompt('新路径/文件名:', rel);
    if (!next || !next.trim() || next.trim() === rel) return;
    const r = await fetch('/api/files/rename', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: pid, oldRel: rel, newRel: next.trim() }),
    });
    const data = await r.json();
    if (!r.ok) return showToast(data.error || '重命名失败', 'err');
    if (openedFileRel === rel) {
      openedFileRel = data.rel;
      document.getElementById('editorPath').textContent = fileScope === 'fs' ? '/' + data.rel : data.rel;
    }
    await loadFiles(currentRelDir);
  }

  async function deleteFileByRel(rel) {
    const pid = activeFileProjectId();
    if (!pid || !rel) return;
    if (!confirm(`确定永久删除 ${rel}？`)) return;
    const r = await fetch(`/api/files/delete?projectId=${encodeURIComponent(pid)}&rel=${encodeURIComponent(rel)}`, { method: 'DELETE' });
    if (!r.ok) return showToast('删除失败', 'err');
    if (openedFileRel === rel) resetEditor();
    await loadFiles(currentRelDir);
  }

  function citeInChat() {
    citeFileInChat(openedFileRel);
  }

  document.getElementById('editorArea').addEventListener('input', () => { editorDirty = true; });
  document.getElementById('editorArea').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrentFile();
    }
  });

  // ---- Tabs, File Sidebar & Shell ----
  let fileDrawerOpen = localStorage.getItem('agydesk_file_drawer') === '1' && window.innerWidth > 768;
  function toggleFileDrawer(force) {
    fileDrawerOpen = typeof force === 'boolean' ? force : !fileDrawerOpen;
    if (window.innerWidth > 768) {
      localStorage.setItem('agydesk_file_drawer', fileDrawerOpen ? '1' : '0');
    }
    const sb = document.getElementById('fileSidebar');
    const btn = document.getElementById('fileDrawerBtn');
    if (sb) sb.classList.toggle('open', fileDrawerOpen);
    if (btn) btn.classList.toggle('btn-active', fileDrawerOpen);
    if (window.innerWidth <= 768) {
      document.getElementById('overlay').classList.toggle('open', fileDrawerOpen || document.getElementById('sidebar').classList.contains('open'));
    }
    if (fileDrawerOpen) loadFiles(currentRelDir);
  }
  if (fileDrawerOpen) {
    document.getElementById('fileSidebar').classList.add('open');
    document.getElementById('fileDrawerBtn').classList.add('btn-active');
  }

  function switchTab(tab) {
    currentTab = tab;
    document.getElementById('tabChat').classList.toggle('active', tab === 'chat');
    document.getElementById('tabShell').classList.toggle('active', tab === 'shell');
    document.getElementById('chatView').classList.toggle('active', tab === 'chat');
    document.getElementById('shellView').classList.toggle('active', tab === 'shell');
    if (tab === 'shell') {
      initShellForSession();
      setTimeout(() => fitAddon && fitAddon.fit(), 60);
    }
  }

  (function initFileSidebarResizer() {
    const resizer = document.getElementById('fileSidebarResizer');
    const sb = document.getElementById('fileSidebar');
    if (!resizer || !sb) return;
    const savedW = parseInt(localStorage.getItem('agydesk_file_drawer_width') || '0', 10);
    if (savedW >= 220 && savedW <= 560) sb.style.width = savedW + 'px';
    let dragging = false;
    resizer.addEventListener('mousedown', (e) => {
      dragging = true;
      resizer.classList.add('dragging');
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const w = Math.min(560, Math.max(220, window.innerWidth - e.clientX));
      sb.style.width = `${w}px`;
      localStorage.setItem('agydesk_file_drawer_width', String(w));
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
      document.body.style.userSelect = '';
    });
    // Drag-and-drop upload onto file sidebar
    sb.addEventListener('dragover', (e) => {
      e.preventDefault();
      sb.classList.add('drag-over');
    });
    sb.addEventListener('dragleave', (e) => {
      if (!sb.contains(e.relatedTarget)) sb.classList.remove('drag-over');
    });
    sb.addEventListener('drop', (e) => {
      e.preventDefault();
      sb.classList.remove('drag-over');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        uploadFiles(e.dataTransfer.files);
      }
    });
  })();

  function initShellForSession() {
    if (!currentSession || !window.Terminal) return;
    if (ptySessionId === currentSession.id && ptyWs && ptyWs.readyState <= 1) return;
    ptySessionId = currentSession.id;
    if (ptyWs) { try { ptyWs.close(); } catch {} }
    if (!term) {
      term = new window.Terminal({
        cursorBlink: true, fontSize: Math.max(11, currentFontSize - 1),
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        theme: { background: '#09090b' },
      });
      fitAddon = new window.FitAddon.FitAddon();
      term.loadAddon(fitAddon);
      term.open(document.getElementById('terminal'));
      term.onData((data) => {
        if (ptyWs && ptyWs.readyState === 1) ptyWs.send(JSON.stringify({ type: 'input', data }));
      });
      let resizeTimer;
      window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (currentTab === 'shell' && fitAddon) {
            fitAddon.fit();
            if (ptyWs && ptyWs.readyState === 1) ptyWs.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
          }
        }, 120);
      });
    } else {
      term.reset();
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ptyWs = new WebSocket(`${proto}//${location.host}/ws/pty?sessionId=${encodeURIComponent(currentSession.id)}`);
    ptyWs.onopen = () => {
      fitAddon.fit();
      ptyWs.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    };
    ptyWs.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'output') term.write(msg.data);
    };
  }

  const ta = document.getElementById('promptInput');
  const atBox = document.getElementById('atSuggest');
  let atItems = [];
  let atIndex = 0;
  let atMatchStart = -1;

  function hideAtSuggest() {
    atBox.hidden = true;
    atItems = [];
    atMatchStart = -1;
  }
  function applyAtSuggest(rel) {
    if (atMatchStart < 0) return;
    const pos = ta.selectionStart || 0;
    const before = ta.value.slice(0, atMatchStart);
    const after = ta.value.slice(pos);
    ta.value = `${before}@${rel} ${after}`;
    const nextPos = before.length + rel.length + 2;
    ta.setSelectionRange(nextPos, nextPos);
    hideAtSuggest();
    ta.focus();
  }
  function renderAtSuggest() {
    if (!atItems.length) return hideAtSuggest();
    atBox.innerHTML = atItems.map((it, i) => `
      <div class="at-item ${i === atIndex ? 'active' : ''}" onmousedown="event.preventDefault(); applyAtSuggest('${escapeHtml(it.rel)}')">
        <span>${getFileIcon(it.name, it.isDir)}</span>
        <span>${escapeHtml(it.rel)}</span>
      </div>`).join('');
    atBox.hidden = false;
  }
  async function updateAtSuggest() {
    if (!currentProject) return hideAtSuggest();
    const pos = ta.selectionStart || 0;
    const before = ta.value.slice(0, pos);
    const m = before.match(/(?:^|\s)@([^\s]*)$/);
    if (!m) return hideAtSuggest();
    atMatchStart = pos - m[1].length - 1;
    const q = m[1].toLowerCase();
    try {
      const r = await fetch(`/api/files/list?projectId=${currentProject.id}&rel=${encodeURIComponent(currentRelDir)}&hidden=0`);
      const data = await r.json();
      atItems = (data.items || []).filter((it) => !it.isDir && it.rel.toLowerCase().includes(q)).slice(0, 10);
      atIndex = 0;
      renderAtSuggest();
    } catch {
      hideAtSuggest();
    }
  }

  ta.addEventListener('input', () => {
    ta.style.height = '40px';
    ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
    updateAtSuggest();
  });
  ta.addEventListener('blur', () => setTimeout(hideAtSuggest, 120));
  ta.addEventListener('keydown', (e) => {
    if (!atBox.hidden && atItems.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); atIndex = (atIndex + 1) % atItems.length; renderAtSuggest(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); atIndex = (atIndex - 1 + atItems.length) % atItems.length; renderAtSuggest(); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); applyAtSuggest(atItems[atIndex].rel); return; }
      if (e.key === 'Escape') { e.preventDefault(); hideAtSuggest(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendPrompt();
    }
  });

  applyFontSize(currentFontSize);
  toggleFilesTree(filesTreeCollapsed);

  async function openToolFile(absOrRel) {
    await openFileByPath(absOrRel);
  }

  async function uploadChatImages(fileList) {
    if (!currentProject || !fileList || fileList.length === 0) return;
    const hint = document.getElementById('chatUploadHint');
    if (hint) hint.textContent = '上传中...';
    try {
      const refs = [];
      for (const file of fileList) {
        const ext = (file.name && file.name.includes('.')) ? file.name.slice(file.name.lastIndexOf('.')) : '.png';
        const fname = `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${ext}`;
        const rel = `.agydesk_uploads/${fname}`;
        const r = await fetch(`/api/files/upload?projectId=${currentProject.id}&rel=${encodeURIComponent(rel)}`, {
          method: 'POST', body: file,
        });
        if (r.ok) refs.push(`@${rel}`);
      }
      if (refs.length > 0) {
        ta.value = (ta.value ? ta.value + ' ' : '') + refs.join(' ') + ' ';
        ta.focus();
      }
      if (hint) {
        hint.textContent = refs.length ? `已插入 ${refs.length} 张图片` : '上传失败';
        setTimeout(() => { if (hint) hint.textContent = ''; }, 2000);
      }
      if (fileDrawerOpen) loadFiles(currentRelDir);
    } catch {
      if (hint) hint.textContent = '上传失败';
    }
    const inp = document.getElementById('chatImgInput');
    if (inp) inp.value = '';
  }

  ta.addEventListener('paste', (e) => {
    const files = [];
    if (e.clipboardData && e.clipboardData.items) {
      for (const it of e.clipboardData.items) {
        if (it.kind === 'file' && it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      uploadChatImages(files);
    }
  });

  function buildSessionMarkdown() {
    if (!currentSession) return '';
    const lines = [`# ${currentSession.title || 'AgyDesk 对话记录'}`, ''];
    for (const m of currentSession.messages || []) {
      if (m.role === 'user') {
        lines.push('## 用户', '', m.text || '', '');
      } else {
        lines.push('## 助手', '');
        for (const st of m.steps || []) {
          if (st.type !== 'tool' && st.text) lines.push(st.text, '');
        }
      }
    }
    return lines.join('\n');
  }
  function openExportModal() {
    document.getElementById('exportMsg').textContent = '';
    document.getElementById('exportModal').classList.add('open');
  }
  function closeExportModal() {
    document.getElementById('exportModal').classList.remove('open');
  }
  function exportSessionMd() {
    const md = buildSessionMarkdown();
    if (!md) return;
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(currentSession.title || 'chat').replace(/[\\/:*?"<>|]/g, '-')}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
    document.getElementById('exportMsg').textContent = '已开始下载 .md 文件';
  }
  async function saveSessionToProject() {
    if (!currentProject || !currentSession) return;
    const md = buildSessionMarkdown();
    const safeTitle = (currentSession.title || 'chat').replace(/[\\/:*?"<>|]/g, '-').slice(0, 50);
    const rel = `${safeTitle}-${new Date().toISOString().slice(0, 10)}.md`;
    const r = await fetch('/api/files/write', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: currentProject.id, rel, content: md }),
    });
    document.getElementById('exportMsg').textContent = r.ok ? `已保存到项目: ${rel}` : '保存失败';
    if (r.ok && fileDrawerOpen) loadFiles(currentRelDir);
  }
  async function exportSessionSiyuan() {
    if (!currentSession) return;
    const msgEl = document.getElementById('exportMsg');
    msgEl.textContent = '正在发送到思源笔记...';
    const r = await fetch('/api/siyuan/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: currentSession.title || 'AgyDesk 对话导出', markdown: buildSessionMarkdown() }),
    });
    const data = await r.json().catch(() => ({}));
    msgEl.textContent = r.ok ? '已成功发送到思源笔记收件箱 ✓' : (data.error || '发送失败');
  }

  let authLocked = false;
  let authEnabled = false;
  function updateAuthBtn() {
    const btn = document.getElementById('authBtn');
    if (btn) btn.textContent = authEnabled ? '🔒' : '🔓';
  }
  function openAuthModal(forceLogin = false) {
    authLocked = forceLogin;
    document.getElementById('authModalErr').textContent = '';
    document.getElementById('authPassInput').value = '';
    document.getElementById('authModalTitle').textContent = forceLogin ? '🔒 请输入访问密码' : '访问密码设置';
    document.getElementById('authModalDesc').textContent = forceLogin
      ? '当前服务已开启访问保护，请输入密码继续。'
      : (authEnabled ? '当前已开启密码保护，可输入新密码修改，或点击“清除密码”关闭保护。' : '当前未设置密码。设置后，网页与接口需验证密码才能访问。');
    document.getElementById('authCancelBtn').style.display = forceLogin ? 'none' : 'inline-flex';
    document.getElementById('authClearBtn').style.display = (!forceLogin && authEnabled) ? 'inline-flex' : 'none';
    document.getElementById('authModal').classList.add('open');
    setTimeout(() => document.getElementById('authPassInput').focus(), 50);
  }
  function closeAuthModal() {
    if (authLocked) return;
    document.getElementById('authModal').classList.remove('open');
  }
  async function submitAuthModal() {
    const pass = document.getElementById('authPassInput').value;
    const errEl = document.getElementById('authModalErr');
    errEl.textContent = '';
    if (authLocked) {
      const r = await fetch('/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pass }),
      });
      if (!r.ok) { errEl.textContent = '密码错误'; return; }
      authLocked = false;
      document.getElementById('authModal').classList.remove('open');
      await startApp();
    } else {
      if (!pass) { errEl.textContent = '请输入新密码（或点“清除密码”）'; return; }
      const r = await fetch('/api/auth/setup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pass }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) { errEl.textContent = data.error || '设置失败'; return; }
      authEnabled = true;
      updateAuthBtn();
      closeAuthModal();
    }
  }
  async function clearAuthPass() {
    const r = await fetch('/api/auth/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: '' }),
    });
    if (!r.ok) { document.getElementById('authModalErr').textContent = '清除失败'; return; }
    authEnabled = false;
    updateAuthBtn();
    closeAuthModal();
  }

  let appSettings = { defaultCwd: '', siyuanUrl: '', siyuanInboxId: '', hasSiyuanToken: false, siyuanConfigured: false };
  async function loadAppSettings() {
    try {
      const r = await fetch('/api/settings');
      if (r.ok) appSettings = await r.json();
    } catch {}
    const syBtn = document.getElementById('exportSiyuanBtn');
    if (syBtn) syBtn.style.display = appSettings.siyuanConfigured ? '' : 'none';
  }
  async function openSettingsModal() {
    await loadAppSettings();
    document.getElementById('setDefaultCwd').value = appSettings.defaultCwd || '';
    document.getElementById('setSiyuanUrl').value = appSettings.siyuanUrl || '';
    document.getElementById('setSiyuanToken').value = '';
    document.getElementById('setSiyuanInboxId').value = appSettings.siyuanInboxId || '';
    document.getElementById('siyuanTokenState').textContent = appSettings.hasSiyuanToken ? '（已配置）' : '';
    document.getElementById('settingsMsg').textContent = '';
    document.getElementById('settingsModal').classList.add('open');
  }
  function closeSettingsModal() {
    document.getElementById('settingsModal').classList.remove('open');
  }
  async function saveSettingsModal() {
    const body = {
      defaultCwd: document.getElementById('setDefaultCwd').value.trim(),
      siyuanUrl: document.getElementById('setSiyuanUrl').value.trim(),
      siyuanToken: document.getElementById('setSiyuanToken').value.trim(),
      siyuanInboxId: document.getElementById('setSiyuanInboxId').value.trim(),
    };
    const r = await fetch('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      document.getElementById('settingsMsg').textContent = data.error || '保存失败';
      return;
    }
    appSettings = data;
    const syBtn = document.getElementById('exportSiyuanBtn');
    if (syBtn) syBtn.style.display = appSettings.siyuanConfigured ? '' : 'none';
    closeSettingsModal();
  }

  async function startApp() {
    connectChatWs();
    await loadEngines();
    await Promise.all([initLoad(), loadAppSettings()]);
    if (currentSession) loadModels(currentSession.engine || defaultEngineId);
  }

  (async function boot() {
    try {
      const r = await fetch('/api/auth/status');
      const st = await r.json();
      authEnabled = !!st.enabled;
      updateAuthBtn();
      if (st.enabled && !st.authed) {
        openAuthModal(true);
        return;
      }
    } catch {}
    await startApp();
  })();

  (function initLeftSidebarResizer() {
    const resizer = document.getElementById('sidebarResizer');
    const sb = document.getElementById('sidebar');
    if (!resizer || !sb) return;
    const savedW = parseInt(localStorage.getItem('agydesk_left_sidebar_width') || '0', 10);
    if (savedW >= 190 && savedW <= 480 && window.innerWidth > 768) {
      sb.style.width = savedW + 'px';
    }
    let dragging = false;
    resizer.addEventListener('mousedown', (e) => {
      dragging = true;
      resizer.classList.add('dragging');
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const w = Math.min(480, Math.max(190, e.clientX));
      sb.style.width = `${w}px`;
      localStorage.setItem('agydesk_left_sidebar_width', String(w));
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
      document.body.style.userSelect = '';
      if (currentTab === 'shell' && fitAddon) {
        fitAddon.fit();
        if (ptyWs && ptyWs.readyState === 1) {
          ptyWs.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      }
    });
  })();

  // ---- Interactive ask_question Card ----
  const qDrafts = new Map(); // msgId -> [{ selected: Set<number>, other: string }]

  function getQDraft(msg) {
    if (!qDrafts.has(msg.id)) {
      const init = (msg.questions || []).map((q, qi) => {
        const saved = Array.isArray(msg.answered) && msg.answered[qi] ? msg.answered[qi] : null;
        return {
          selected: new Set(saved && Array.isArray(saved.indices) ? saved.indices : []),
          other: saved && saved.other ? saved.other : '',
        };
      });
      qDrafts.set(msg.id, init);
    }
    return qDrafts.get(msg.id);
  }

  function renderQuestionCard(m) {
    if (!m || !Array.isArray(m.questions) || m.questions.length === 0) return '';
    const isAnswered = Array.isArray(m.answered) && m.answered.length > 0;
    const draft = getQDraft(m);
    let hasRec = false;

    const blocksHtml = m.questions.map((q, qi) => {
      const state = draft[qi] || { selected: new Set(), other: '' };
      const multi = !!q.is_multi_select;
      const optsHtml = (q.options || []).map((opt, oi) => {
        const isRec = /^\(Recommended\)\s*/i.test(opt);
        if (isRec) hasRec = true;
        const cleanText = opt.replace(/^\(Recommended\)\s*/i, '');
        const sel = state.selected.has(oi);
        const recTag = isRec ? '<span class="q-rec">推荐</span>' : '';
        return `
          <button type="button" class="q-opt ${sel ? 'selected' : ''}" ${isAnswered ? 'disabled' : ''} onclick="toggleQOpt('${m.id}', ${qi}, ${oi}, ${multi})">
            <span class="q-ind ${multi ? 'check' : 'radio'}">${sel ? '✓' : ''}</span>
            <span>${recTag}${escapeHtml(cleanText)}</span>
          </button>`;
      }).join('');

      const otherHtml = isAnswered
        ? (state.other ? `<div style="font-size:12px;color:var(--muted);padding-left:4px;">补充：${escapeHtml(state.other)}</div>` : '')
        : `<input class="q-other" placeholder="其他 / 自定义补充（可选）..." value="${escapeHtml(state.other)}" oninput="updateQOther('${m.id}', ${qi}, this.value)" />`;

      return `
        <div class="q-block">
          <div class="q-title">
            <span>${escapeHtml(q.question)}</span>
            <span class="q-type-tag">${multi ? '多选' : '单选'}</span>
          </div>
          <div class="q-opts">${optsHtml}</div>
          ${otherHtml}
        </div>`;
    }).join('');

    const footerHtml = isAnswered ? '' : `
      <div class="q-actions">
        ${hasRec ? `<button type="button" class="btn btn-sm" onclick="selectAllRecommended('${m.id}')">✓ 选中全部推荐</button>` : ''}
        <button type="button" class="btn btn-primary btn-sm" onclick="submitQuestionCard('${m.id}')">确认提交 →</button>
      </div>`;

    return `
      <div class="q-card ${isAnswered ? 'answered' : ''}" id="qcard-${m.id}">
        <div class="q-head">
          <span>${isAnswered ? '✓ 已提交你的选择' : '📋 请直接勾选你的选择'}</span>
          <span style="font-weight:400;opacity:0.8;">${isAnswered ? '已发送给助手' : '勾选后点击确认提交'}</span>
        </div>
        <div class="q-body">${blocksHtml}</div>
        ${footerHtml}
      </div>`;
  }

  function toggleQOpt(msgId, qi, oi, multi) {
    if (!currentSession) return;
    const m = currentSession.messages.find((x) => x.id === msgId);
    if (!m || (Array.isArray(m.answered) && m.answered.length > 0)) return;
    const draft = getQDraft(m);
    const st = draft[qi];
    if (!st) return;
    if (multi) {
      if (st.selected.has(oi)) st.selected.delete(oi); else st.selected.add(oi);
    } else {
      st.selected.clear();
      st.selected.add(oi);
    }
    const card = document.getElementById(`qcard-${msgId}`);
    if (card) card.outerHTML = renderQuestionCard(m);
  }

  function updateQOther(msgId, qi, val) {
    if (!currentSession) return;
    const m = currentSession.messages.find((x) => x.id === msgId);
    if (!m) return;
    const draft = getQDraft(m);
    if (draft[qi]) draft[qi].other = val;
  }

  function selectAllRecommended(msgId) {
    if (!currentSession) return;
    const m = currentSession.messages.find((x) => x.id === msgId);
    if (!m || !m.questions) return;
    const draft = getQDraft(m);
    m.questions.forEach((q, qi) => {
      const recIndices = (q.options || [])
        .map((o, i) => (/^\(Recommended\)\s*/i.test(o) ? i : -1))
        .filter((i) => i >= 0);
      if (recIndices.length === 0) return;
      draft[qi].selected = new Set(q.is_multi_select ? recIndices : [recIndices[0]]);
    });
    const card = document.getElementById(`qcard-${msgId}`);
    if (card) card.outerHTML = renderQuestionCard(m);
  }

  async function submitQuestionCard(msgId) {
    if (!currentSession) return;
    const m = currentSession.messages.find((x) => x.id === msgId);
    if (!m || !m.questions) return;
    const draft = getQDraft(m);
    const answers = [];
    const lines = [];
    m.questions.forEach((q, qi) => {
      const st = draft[qi] || { selected: new Set(), other: '' };
      const indices = Array.from(st.selected).sort((a, b) => a - b);
      const picked = indices.map((i) => (q.options[i] || '').replace(/^\(Recommended\)\s*/i, '').trim()).filter(Boolean);
      const other = (st.other || '').trim();
      answers.push({ indices, picked, other });
      const parts = [...picked];
      if (other) parts.push(`其他：${other}`);
      if (parts.length > 0) {
        if (m.questions.length === 1) {
          lines.push(`我选择以下选项：\n` + parts.map((p, idx) => `${idx + 1}. ${p}`).join('\n'));
        } else {
          lines.push(`Q${qi + 1} (${q.question})：${parts.join('；')}`);
        }
      }
    });
    if (lines.length === 0) return showToast('请至少勾选一项或填写自定义内容', 'err');
    const prompt = lines.join('\n\n');
    m.answered = answers;
    const card = document.getElementById(`qcard-${msgId}`);
    if (card) card.outerHTML = renderQuestionCard(m);
    const r = await fetch(`/api/sessions/${currentSession.id}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: msgId, answers, prompt }),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      showToast(d.error || '提交失败', 'err');
    }
  }

  async function compactCurrentSession() {
    if (!currentSession) return;
    if (!confirm('将当前对话历史浓缩为摘要并开启全新轻量化上下文？\n（页面上的历史聊天记录仍会完整保留）')) return;
    const btn = document.getElementById('compactBtn');
    if (btn) {
      btn.dataset.compacting = '1';
      btn.disabled = true;
      btn.textContent = '🗜️ 压缩中...';
    }
    showToast('正在提炼上下文摘要，约需数秒...', 'info');
    try {
      const r = await fetch(`/api/sessions/${currentSession.id}/compact`, { method: 'POST' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        showToast(data.error || '压缩失败', 'err');
      } else {
        currentSession.conversationId = null;
        showToast('上下文已压缩完成，回复速度已恢复！', 'ok');
      }
    } catch (e) {
      showToast('压缩请求失败: ' + e.message, 'err');
    } finally {
      if (btn) {
        delete btn.dataset.compacting;
        btn.disabled = false;
        btn.textContent = '🗜️ 压缩';
      }
      updateTopbar();
    }
  }
