const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const {
  PORT, HOST, PROJECTS_FILE, SESSIONS_FILE, AUTH_FILE, PUBLIC_DIR, DEFAULT_CWD,
  saveJsonAtomic, loadSettings, saveSettings,
} = require('./lib/config');
const {
  hashPass, isAuthEnabled, verifyPassword, makeAuthToken, isAuthedRequest,
} = require('./lib/auth');
const { readBody, readRawBody, sendJson, servePublicAsset } = require('./lib/http');

// ---- State ----
const projects = new Map();
const sessions = new Map();
const activeRuns = new Map(); // sessionId -> { child, assistantMsg }
const activePtys = new Map(); // sessionId -> { pty, buffer, clients: Set }
const chatClients = new Set();

function loadState() {
  try {
    if (fs.existsSync(PROJECTS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf8'));
      if (Array.isArray(raw)) {
        for (const p of raw) projects.set(p.id, p);
      }
    }
  } catch (err) {
    console.error('Failed to load projects:', err.message);
  }

  if (projects.size === 0) {
    const initCwd = loadSettings().defaultCwd || DEFAULT_CWD;
    const homeProj = {
      id: crypto.randomUUID(),
      name: path.basename(initCwd) || 'Home',
      emoji: '🏠',
      path: initCwd,
      createdAt: Date.now(),
    };
    projects.set(homeProj.id, homeProj);
    saveProjects();
  }

  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      if (Array.isArray(raw)) {
        const firstProj = Array.from(projects.values())[0];
        for (const s of raw) {
          if (!s.projectId && firstProj) s.projectId = firstProj.id;
          sessions.set(s.id, s);
        }
      }
    }
  } catch (err) {
    console.error('Failed to load sessions:', err.message);
  }

  if (sessions.size === 0) {
    const firstProj = Array.from(projects.values())[0];
    const id = crypto.randomUUID();
    sessions.set(id, {
      id,
      projectId: firstProj.id,
      title: '默认会话',
      cwd: firstProj.path,
      conversationId: null,
      model: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    });
    saveSessions();
  }
}

function saveProjects() {
  saveJsonAtomic(PROJECTS_FILE, Array.from(projects.values()));
}

function saveSessions() {
  const arr = Array.from(sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  saveJsonAtomic(SESSIONS_FILE, arr);
}

loadState();

function sessionSummary(s) {
  return {
    id: s.id,
    projectId: s.projectId,
    title: s.title,
    cwd: s.cwd,
    conversationId: s.conversationId,
    model: s.model || '',
    mode: s.mode || '',
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    running: activeRuns.has(s.id),
    messageCount: s.messages.length,
  };
}

function broadcastChat(payload) {
  const msg = JSON.stringify(payload);
  for (const ws of chatClients) {
    if (ws.readyState === 1) ws.send(msg);
  }
}

function broadcastSessionList() {
  const list = Array.from(sessions.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(sessionSummary);
  broadcastChat({ type: 'sessions', sessions: list });
}

function broadcastProjectList() {
  broadcastChat({ type: 'projects', projects: Array.from(projects.values()) });
}

// ---- Path Safety Helper for Project File Manager ----
function resolveProjectPath(projectId, rel = '') {
  if (projectId === '__fs__') {
    const root = path.sep;
    const cleanRel = String(rel || '').replace(/^\/+/, '');
    const target = path.resolve(root, cleanRel);
    return { root, target, rel: path.relative(root, target) };
  }
  const proj = projects.get(projectId);
  if (!proj) throw Object.assign(new Error('Project not found'), { status: 404 });
  const root = path.resolve(proj.path);
  const cleanRel = String(rel || '').replace(/^\/+/, '');
  const target = path.resolve(root, cleanRel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Path escapes project root'), { status: 403 });
  }
  return { root, target, rel: path.relative(root, target) };
}

function parseQuestionsPayload(raw) {
  try {
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const norm = arr
      .filter((q) => q && typeof q.question === 'string' && Array.isArray(q.options) && q.options.length > 0)
      .map((q) => ({
        question: q.question,
        is_multi_select: !!q.is_multi_select,
        options: q.options.map((o) => String(o)),
      }));
    return norm.length > 0 ? norm : null;
  } catch {
    return null;
  }
}

function extractAskQuestions(conversationId, sinceMs, untilMs) {
  if (!conversationId) return null;
  const p = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(p)) return null;
  try {
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    let found = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.includes('ask_question')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const ts = obj.created_at ? Date.parse(obj.created_at) : 0;
      if (ts && sinceMs && ts < sinceMs - 5000) break;
      if (ts && untilMs && ts > untilMs + 15000) continue;
      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const tc of calls) {
        if (tc && tc.name === 'ask_question' && tc.args && tc.args.questions !== undefined) {
          const parsed = parseQuestionsPayload(tc.args.questions);
          if (parsed) { found = parsed; break; }
        }
      }
      if (found) break;
    }
    return found;
  } catch {
    return null;
  }
}

// ---- Run agy --output-format stream-json ----
function startAgyTurn(sessionId, prompt) {
  const session = sessions.get(sessionId);
  if (!session) throw new Error('Session not found');
  if (activeRuns.has(sessionId)) throw new Error('Session is already running');

  const proj = projects.get(session.projectId);
  const effectiveCwd = (proj && proj.path) || session.cwd || DEFAULT_CWD;
  session.cwd = effectiveCwd;

  const userMsg = {
    id: crypto.randomUUID(),
    role: 'user',
    text: prompt,
    createdAt: Date.now(),
  };
  session.messages.push(userMsg);
  if (session.messages.length === 1 && (session.title === '默认会话' || session.title === '新会话')) {
    session.title = prompt.replace(/\s+/g, ' ').slice(0, 28) || session.title;
  }
  session.updatedAt = Date.now();

  const assistantMsg = {
    id: crypto.randomUUID(),
    role: 'assistant',
    steps: [],
    status: 'RUNNING',
    durationSeconds: null,
    usage: null,
    error: null,
    createdAt: Date.now(),
  };
  session.messages.push(assistantMsg);
  saveSessions();

  broadcastChat({ type: 'message_added', sessionId, message: userMsg });
  broadcastChat({ type: 'message_added', sessionId, message: assistantMsg });

  const args = ['--output-format', 'stream-json'];
  if (session.mode === 'plan') {
    args.push('--mode', 'plan');
  } else if (session.mode === 'accept-edits') {
    args.push('--mode', 'accept-edits');
  } else {
    args.push('--dangerously-skip-permissions');
  }
  if (session.conversationId) args.push('--conversation', session.conversationId);
  if (session.model) {
    const cleanModel = String(session.model).trim().split(/\s+/)[0];
    if (cleanModel) args.push('--model', cleanModel);
  }
  args.push(`--prompt=${prompt}`);

  const cwd = fs.existsSync(effectiveCwd) ? effectiveCwd : DEFAULT_CWD;
  const child = spawn('agy', args, {
    cwd,
    env: { ...process.env, TERM: 'dumb' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  activeRuns.set(sessionId, { child, assistantMsg });
  broadcastSessionList();

  let stdoutBuf = '';
  let stderrBuf = '';

  const findOrCreateStep = (stepIndex, type) => {
    let step = assistantMsg.steps.find((st) => st.stepIndex === stepIndex);
    if (!step) {
      step = { stepIndex, type, state: 'ACTIVE', text: '' };
      assistantMsg.steps.push(step);
    }
    return step;
  };

  const handleEventLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (ev.conversation_id && !session.conversationId) {
      session.conversationId = ev.conversation_id;
    }

    if (ev.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      if (su.conversation_id && !session.conversationId) {
        session.conversationId = su.conversation_id;
      }
      if (su.step_type === 'user_input') return;

      if (su.step_type === 'agent_response') {
        const step = findOrCreateStep(su.step_index, 'text');
        if (su.text_delta) step.text = (step.text || '') + su.text_delta;
        step.state = su.state || step.state;
        if (su.duration_seconds != null) step.durationSeconds = su.duration_seconds;
      } else if (su.step_type === 'tool') {
        const step = findOrCreateStep(su.step_index, 'tool');
        step.toolName = su.tool_name || (su.tool_info && su.tool_info.name) || 'tool';
        step.state = su.state || step.state;
        if (su.tool_info) {
          if (su.tool_info.parameters !== undefined) step.parameters = su.tool_info.parameters;
          if (su.tool_info.output !== undefined) step.output = su.tool_info.output;
        }
        if (step.toolName === 'ask_question' && step.parameters && step.parameters.questions !== undefined) {
          const parsed = parseQuestionsPayload(step.parameters.questions);
          if (parsed) assistantMsg.questions = parsed;
        }
        if (su.duration_seconds != null) step.durationSeconds = su.duration_seconds;
      }

      broadcastChat({
        type: 'assistant_update',
        sessionId,
        messageId: assistantMsg.id,
        conversationId: session.conversationId,
        steps: assistantMsg.steps,
      });
    } else if (ev.event === 'result' && ev.result) {
      const r = ev.result;
      if (r.conversation_id) session.conversationId = r.conversation_id;
      assistantMsg.status = r.status || 'SUCCESS';
      assistantMsg.durationSeconds = r.duration_seconds ?? null;
      assistantMsg.usage = r.usage ?? null;
    }
  };

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      handleEventLine(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  child.on('close', (code, signal) => {
    if (stdoutBuf.trim()) handleEventLine(stdoutBuf);
    activeRuns.delete(sessionId);

    if (assistantMsg.status === 'RUNNING') {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        assistantMsg.status = 'ABORTED';
      } else if (code !== 0) {
        assistantMsg.status = 'ERROR';
        assistantMsg.error = stderrBuf.trim() || `agy exited with code ${code}`;
      } else {
        assistantMsg.status = 'SUCCESS';
      }
    }
    if (!assistantMsg.questions && session.conversationId) {
      const qs = extractAskQuestions(session.conversationId, assistantMsg.createdAt, Date.now());
      if (qs) assistantMsg.questions = qs;
    }
    session.updatedAt = Date.now();
    saveSessions();

    broadcastChat({
      type: 'assistant_done',
      sessionId,
      messageId: assistantMsg.id,
      conversationId: session.conversationId,
      status: assistantMsg.status,
      durationSeconds: assistantMsg.durationSeconds,
      usage: assistantMsg.usage,
      error: assistantMsg.error,
      questions: assistantMsg.questions || null,
    });
    broadcastSessionList();
  });

  child.on('error', (err) => {
    activeRuns.delete(sessionId);
    assistantMsg.status = 'ERROR';
    assistantMsg.error = err.message;
    session.updatedAt = Date.now();
    saveSessions();
    broadcastChat({
      type: 'assistant_done',
      sessionId,
      messageId: assistantMsg.id,
      status: 'ERROR',
      error: err.message,
    });
    broadcastSessionList();
  });
}

function abortAgyTurn(sessionId) {
  const run = activeRuns.get(sessionId);
  if (!run) return false;
  run.child.kill('SIGTERM');
  return true;
}

let cachedModels = null;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (req.method === 'GET' && !p.startsWith('/api/') && !p.startsWith('/ws/')) {
      if (servePublicAsset(PUBLIC_DIR, p, res)) return;
    }

    if (req.method === 'GET' && p === '/api/health') {
      return sendJson(res, 200, { ok: true, projects: projects.size, sessions: sessions.size });
    }

    if (req.method === 'GET' && p === '/api/auth/status') {
      return sendJson(res, 200, { enabled: isAuthEnabled(), authed: isAuthedRequest(req), envManaged: !!process.env.AGYDESK_PASS });
    }

    if (req.method === 'POST' && p === '/api/auth/login') {
      const body = await readBody(req);
      if (!verifyPassword(String(body.password || ''))) {
        return sendJson(res, 401, { error: '密码错误' });
      }
      const token = makeAuthToken();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `agydesk_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`,
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (req.method === 'POST' && p === '/api/auth/logout') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': 'agydesk_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (p.startsWith('/api/') && !isAuthedRequest(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (req.method === 'POST' && p === '/api/auth/setup') {
      if (process.env.AGYDESK_PASS) return sendJson(res, 400, { error: '当前由环境变量 AGYDESK_PASS 管理密码' });
      const body = await readBody(req);
      const pass = String(body.password || '');
      if (!pass) {
        if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': 'agydesk_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        });
        return res.end(JSON.stringify({ ok: true, enabled: false }));
      }
      const salt = crypto.randomBytes(16).toString('hex');
      const secret = crypto.randomBytes(32).toString('hex');
      saveJsonAtomic(AUTH_FILE, { salt, hash: hashPass(pass, salt), secret });
      const token = makeAuthToken();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `agydesk_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`,
      });
      return res.end(JSON.stringify({ ok: true, enabled: true }));
    }

    if (req.method === 'POST' && p === '/api/system/restart') {
      sendJson(res, 200, { ok: true, message: '服务正在重启...' });
      setTimeout(() => process.exit(0), 300);
      return;
    }

    if (req.method === 'GET' && p === '/api/settings') {
      const cfg = loadSettings();
      return sendJson(res, 200, {
        defaultCwd: cfg.defaultCwd,
        siyuanUrl: cfg.siyuanUrl,
        siyuanInboxId: cfg.siyuanInboxId,
        hasSiyuanToken: !!cfg.siyuanToken,
        siyuanConfigured: !!(cfg.siyuanUrl && cfg.siyuanInboxId),
      });
    }

    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readBody(req);
      const patch = {};
      if (typeof body.defaultCwd === 'string' && body.defaultCwd.trim()) {
        patch.defaultCwd = path.resolve(body.defaultCwd.trim());
      }
      if (typeof body.siyuanUrl === 'string') patch.siyuanUrl = body.siyuanUrl.trim().replace(/\/+$/, '');
      if (typeof body.siyuanInboxId === 'string') patch.siyuanInboxId = body.siyuanInboxId.trim();
      if (body.clearSiyuanToken) patch.siyuanToken = '';
      else if (typeof body.siyuanToken === 'string' && body.siyuanToken.trim()) {
        patch.siyuanToken = body.siyuanToken.trim();
      }
      const cfg = saveSettings(patch);
      return sendJson(res, 200, {
        ok: true,
        defaultCwd: cfg.defaultCwd,
        siyuanUrl: cfg.siyuanUrl,
        siyuanInboxId: cfg.siyuanInboxId,
        hasSiyuanToken: !!cfg.siyuanToken,
        siyuanConfigured: !!(cfg.siyuanUrl && cfg.siyuanInboxId),
      });
    }

    if (req.method === 'GET' && p === '/api/models') {
      if (cachedModels) return sendJson(res, 200, { models: cachedModels });
      return execFile('agy', ['models'], { timeout: 8000 }, (err, stdout) => {
        if (err) return sendJson(res, 200, { models: [] });
        const clean = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '\n');
        const models = [];
        for (const rawLine of clean.split('\n')) {
          const line = rawLine.trim();
          const m = line.match(/^([a-z0-9._-]+)\s+(.+)$/i);
          if (m) models.push({ id: m[1], label: m[2].trim() });
        }
        if (models.length > 0) cachedModels = models;
        sendJson(res, 200, { models });
      });
    }

    // ---- Directory Browser for Project Creation ----
    if (req.method === 'GET' && p === '/api/fs/dirs') {
      const dirPath = path.resolve(url.searchParams.get('path') || DEFAULT_CWD);
      if (!fs.existsSync(dirPath)) return sendJson(res, 404, { error: 'Directory not found' });
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => ({ name: e.name, path: path.join(dirPath, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      return sendJson(res, 200, {
        path: dirPath,
        parent: path.dirname(dirPath),
        dirs,
      });
    }

    // ---- Projects API ----
    if (req.method === 'GET' && p === '/api/projects') {
      return sendJson(res, 200, { projects: Array.from(projects.values()) });
    }

    if (req.method === 'POST' && p === '/api/projects') {
      const body = await readBody(req);
      const projPath = path.resolve(String(body.path || DEFAULT_CWD).trim());
      if (!fs.existsSync(projPath) || !fs.statSync(projPath).isDirectory()) {
        return sendJson(res, 400, { error: '目录不存在或不是文件夹' });
      }
      const proj = {
        id: crypto.randomUUID(),
        name: (body.name || path.basename(projPath) || 'Project').trim(),
        emoji: (body.emoji || '📁').trim(),
        path: projPath,
        createdAt: Date.now(),
      };
      projects.set(proj.id, proj);
      saveProjects();

      // Auto-create an initial session for the new project
      const sid = crypto.randomUUID();
      sessions.set(sid, {
        id: sid,
        projectId: proj.id,
        title: '默认会话',
        cwd: proj.path,
        conversationId: null,
        model: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      });
      saveSessions();

      broadcastProjectList();
      broadcastSessionList();
      return sendJson(res, 201, { project: proj, defaultSessionId: sid });
    }

    const projMatch = p.match(/^\/api\/projects\/([^/]+)$/);
    if (projMatch) {
      const pid = projMatch[1];
      const proj = projects.get(pid);
      if (!proj) return sendJson(res, 404, { error: 'Project not found' });

      if (req.method === 'PATCH') {
        const body = await readBody(req);
        if (typeof body.name === 'string' && body.name.trim()) proj.name = body.name.trim();
        if (typeof body.emoji === 'string' && body.emoji.trim()) proj.emoji = body.emoji.trim();
        if (typeof body.path === 'string' && body.path.trim()) {
          const nextPath = path.resolve(body.path.trim());
          if (!fs.existsSync(nextPath) || !fs.statSync(nextPath).isDirectory()) {
            return sendJson(res, 400, { error: '目录不存在' });
          }
          proj.path = nextPath;
        }
        saveProjects();
        broadcastProjectList();
        return sendJson(res, 200, { project: proj });
      }

      if (req.method === 'DELETE') {
        if (projects.size <= 1) return sendJson(res, 400, { error: '至少保留一个项目' });
        for (const [sid, s] of sessions.entries()) {
          if (s.projectId === pid) {
            abortAgyTurn(sid);
            const ptyEntry = activePtys.get(sid);
            if (ptyEntry) { try { ptyEntry.pty.kill(); } catch {} activePtys.delete(sid); }
            sessions.delete(sid);
          }
        }
        projects.delete(pid);
        saveProjects();
        saveSessions();
        broadcastProjectList();
        broadcastSessionList();
        return sendJson(res, 200, { ok: true });
      }
    }

    // ---- File Management API ----
    if (req.method === 'GET' && p === '/api/files/list') {
      const projectId = url.searchParams.get('projectId');
      const rel = url.searchParams.get('rel') || '';
      const showHidden = url.searchParams.get('hidden') === '1';
      const { root, target, rel: normRel } = resolveProjectPath(projectId, rel);
      if (!fs.existsSync(target)) return sendJson(res, 404, { error: '路径不存在' });

      const entries = fs.readdirSync(target, { withFileTypes: true });
      const items = [];
      for (const e of entries) {
        if (!showHidden && e.name.startsWith('.')) continue;
        const full = path.join(target, e.name);
        let size = 0;
        let mtime = 0;
        try {
          const st = fs.statSync(full);
          size = st.size;
          mtime = st.mtimeMs;
        } catch {}
        items.push({
          name: e.name,
          rel: path.relative(root, full),
          isDir: e.isDirectory(),
          size,
          mtime,
        });
      }
      items.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
      return sendJson(res, 200, { rel: normRel, root, items });
    }

    if (req.method === 'GET' && p === '/api/files/read') {
      const projectId = url.searchParams.get('projectId');
      const rel = url.searchParams.get('rel') || '';
      const { target } = resolveProjectPath(projectId, rel);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        return sendJson(res, 400, { error: '不是有效文件' });
      }
      const stat = fs.statSync(target);
      const ext = path.extname(target).toLowerCase();
      const mediaExts = new Set([
        '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif',
        '.pdf', '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac',
        '.mp4', '.webm', '.mov', '.mkv',
      ]);
      if (mediaExts.has(ext)) {
        return sendJson(res, 200, { rel, ext, binary: true, media: true, size: stat.size });
      }
      if (stat.size > 2 * 1024 * 1024) {
        return sendJson(res, 400, { error: '文件超过 2MB，请直接下载查看' });
      }
      const buf = fs.readFileSync(target);
      const isBinary = buf.subarray(0, 4096).includes(0);
      if (isBinary) {
        return sendJson(res, 200, { rel, ext, binary: true, size: stat.size });
      }
      return sendJson(res, 200, { rel, ext, binary: false, size: stat.size, content: buf.toString('utf8') });
    }

    if (req.method === 'POST' && p === '/api/files/write') {
      const body = await readBody(req, 6 * 1024 * 1024);
      const { target } = resolveProjectPath(body.projectId, body.rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(body.content ?? ''), 'utf8');
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/files/mkdir') {
      const body = await readBody(req);
      const { target } = resolveProjectPath(body.projectId, body.rel);
      fs.mkdirSync(target, { recursive: true });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/files/rename') {
      const body = await readBody(req);
      const from = resolveProjectPath(body.projectId, body.oldRel);
      const to = resolveProjectPath(body.projectId, body.newRel);
      if (!fs.existsSync(from.target)) return sendJson(res, 404, { error: '源文件不存在' });
      if (from.target === to.target) return sendJson(res, 200, { ok: true, rel: to.rel });
      if (to.target.startsWith(from.target + path.sep)) {
        return sendJson(res, 400, { error: '不能将文件夹移动到自身内部' });
      }
      if (fs.existsSync(to.target)) {
        return sendJson(res, 409, { error: '目标位置已存在同名文件或文件夹' });
      }
      fs.mkdirSync(path.dirname(to.target), { recursive: true });
      fs.renameSync(from.target, to.target);
      return sendJson(res, 200, { ok: true, rel: to.rel });
    }

    if (req.method === 'POST' && p === '/api/files/copy') {
      const body = await readBody(req);
      const from = resolveProjectPath(body.projectId, body.srcRel);
      let to = resolveProjectPath(body.projectId, body.destRel);
      if (!fs.existsSync(from.target)) return sendJson(res, 404, { error: '源文件不存在' });
      if (to.target.startsWith(from.target + path.sep)) {
        return sendJson(res, 400, { error: '不能将文件夹复制到自身内部' });
      }
      if (fs.existsSync(to.target)) {
        const dir = path.dirname(to.rel);
        const ext = fs.statSync(from.target).isDirectory() ? '' : path.extname(to.rel);
        const base = path.basename(to.rel, ext);
        let n = 1;
        while (fs.existsSync(to.target)) {
          const suffix = n === 1 ? '-copy' : `-copy${n}`;
          const nextName = `${base}${suffix}${ext}`;
          const nextRel = dir && dir !== '.' ? `${dir}/${nextName}` : nextName;
          to = resolveProjectPath(body.projectId, nextRel);
          n++;
        }
      }
      fs.mkdirSync(path.dirname(to.target), { recursive: true });
      fs.cpSync(from.target, to.target, { recursive: true });
      return sendJson(res, 200, { ok: true, rel: to.rel });
    }

    if (req.method === 'DELETE' && p === '/api/files/delete') {
      const projectId = url.searchParams.get('projectId');
      const rel = url.searchParams.get('rel') || '';
      const { root, target } = resolveProjectPath(projectId, rel);
      if (target === root) return sendJson(res, 400, { error: '不能删除项目根目录' });
      fs.rmSync(target, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/files/download') {
      const projectId = url.searchParams.get('projectId');
      const rel = url.searchParams.get('rel') || '';
      const { target } = resolveProjectPath(projectId, rel);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        return sendJson(res, 404, { error: '文件不存在' });
      }
      const name = encodeURIComponent(path.basename(target));
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${name}`,
      });
      return fs.createReadStream(target).pipe(res);
    }

    if (req.method === 'GET' && p === '/api/files/raw') {
      const projectId = url.searchParams.get('projectId');
      const rel = url.searchParams.get('rel') || '';
      const { target } = resolveProjectPath(projectId, rel);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        return sendJson(res, 404, { error: '文件不存在' });
      }
      const ext = path.extname(target).toLowerCase();
      const mimeMap = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
        '.bmp': 'image/bmp',
        '.avif': 'image/avif',
        '.pdf': 'application/pdf',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.ogg': 'audio/ogg',
        '.m4a': 'audio/mp4',
        '.flac': 'audio/flac',
        '.aac': 'audio/aac',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.mov': 'video/quicktime',
        '.mkv': 'video/x-matroska',
        '.html': 'text/html; charset=utf-8',
        '.htm': 'text/html; charset=utf-8',
        '.txt': 'text/plain; charset=utf-8',
        '.md': 'text/markdown; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.csv': 'text/csv; charset=utf-8',
      };
      const contentType = mimeMap[ext] || 'application/octet-stream';
      const stat = fs.statSync(target);
      const total = stat.size;
      const name = encodeURIComponent(path.basename(target));
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (m) {
          const start = m[1] ? parseInt(m[1], 10) : 0;
          const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
          if (start <= end && start < total) {
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': end - start + 1,
              'Content-Type': contentType,
              'Content-Disposition': `inline; filename*=UTF-8''${name}`,
            });
            return fs.createReadStream(target, { start, end }).pipe(res);
          }
        }
      }
      res.writeHead(200, {
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Content-Type': contentType,
        'Content-Disposition': `inline; filename*=UTF-8''${name}`,
      });
      return fs.createReadStream(target).pipe(res);
    }

    if (req.method === 'POST' && p === '/api/files/upload') {
      const projectId = url.searchParams.get('projectId');
      const rel = url.searchParams.get('rel') || '';
      const { target } = resolveProjectPath(projectId, rel);
      const buf = await readRawBody(req);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      return sendJson(res, 200, { ok: true, size: buf.length });
    }

    // ---- Sessions API ----
    if (req.method === 'GET' && p === '/api/sessions/search') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const projectId = url.searchParams.get('projectId');
      if (!q) return sendJson(res, 200, { results: [] });
      const results = [];
      for (const s of sessions.values()) {
        if (projectId && s.projectId !== projectId) continue;
        let snippet = '';
        if ((s.title || '').toLowerCase().includes(q)) {
          snippet = s.title;
        } else {
          for (const m of s.messages || []) {
            if (m.text && m.text.toLowerCase().includes(q)) { snippet = m.text; break; }
            for (const st of m.steps || []) {
              if (st.text && st.text.toLowerCase().includes(q)) { snippet = st.text; break; }
            }
            if (snippet) break;
          }
        }
        if (snippet) {
          results.push({ id: s.id, projectId: s.projectId, title: s.title, updatedAt: s.updatedAt, snippet: snippet.slice(0, 120) });
        }
      }
      results.sort((a, b) => b.updatedAt - a.updatedAt);
      return sendJson(res, 200, { results });
    }

    if (req.method === 'POST' && p === '/api/siyuan/export') {
      const cfg = loadSettings();
      if (!cfg.siyuanUrl || !cfg.siyuanInboxId) {
        return sendJson(res, 400, { error: '请先在 ⚙️ 系统设置中配置思源笔记地址与笔记本 ID' });
      }
      const body = await readBody(req);
      const title = String(body.title || 'AgyDesk 对话导出').replace(/[\\/:*?"<>|]/g, '-').slice(0, 80);
      const markdown = String(body.markdown || '');
      if (!markdown.trim()) return sendJson(res, 400, { error: '导出内容为空' });
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.siyuanToken) headers['Authorization'] = `Token ${cfg.siyuanToken}`;
      const r = await fetch(`${cfg.siyuanUrl}/api/filetree/createDocWithMd`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          notebook: cfg.siyuanInboxId,
          path: `/${title}`,
          markdown,
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || (data.code && data.code !== 0)) {
        return sendJson(res, 502, { error: data.msg || '思源笔记接口返回失败' });
      }
      return sendJson(res, 200, { ok: true, docId: data.data || '' });
    }

    if (req.method === 'GET' && p === '/api/sessions') {
      const projectId = url.searchParams.get('projectId');
      const list = Array.from(sessions.values())
        .filter((s) => !projectId || s.projectId === projectId)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(sessionSummary);
      return sendJson(res, 200, { sessions: list });
    }

    if (req.method === 'POST' && p === '/api/sessions') {
      const body = await readBody(req);
      const proj = projects.get(body.projectId) || Array.from(projects.values())[0];
      const id = crypto.randomUUID();
      const s = {
        id,
        projectId: proj.id,
        title: (body.title || '新会话').trim(),
        cwd: proj.path,
        conversationId: null,
        model: (body.model || '').trim(),
        mode: (body.mode || '').trim(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      };
      sessions.set(id, s);
      saveSessions();
      broadcastSessionList();
      return sendJson(res, 201, { session: s });
    }

    const match = p.match(/^\/api\/sessions\/([^/]+)(?:\/(send|abort|answer))?$/);
    if (match) {
      const id = match[1];
      const action = match[2];
      const session = sessions.get(id);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });

      if (!action && req.method === 'GET') {
        // Opportunistically attach ask_question card for the latest assistant message if present in transcript
        const lastMsg = session.messages[session.messages.length - 1];
        if (lastMsg && lastMsg.role === 'assistant' && lastMsg.status !== 'RUNNING' && !lastMsg.questions && !lastMsg.questionChecked && session.conversationId) {
          const qs = extractAskQuestions(session.conversationId, lastMsg.createdAt, lastMsg.createdAt + 300000);
          lastMsg.questionChecked = true;
          if (qs) lastMsg.questions = qs;
          saveSessions();
        }
        return sendJson(res, 200, { session: { ...session, running: activeRuns.has(id) } });
      }

      if (!action && req.method === 'PATCH') {
        const body = await readBody(req);
        if (typeof body.title === 'string' && body.title.trim()) session.title = body.title.trim();
        if (typeof body.model === 'string') session.model = body.model.trim().split(/\s+/)[0] || '';
        if (typeof body.mode === 'string') session.mode = body.mode.trim();
        session.updatedAt = Date.now();
        saveSessions();
        broadcastSessionList();
        return sendJson(res, 200, { session: sessionSummary(session) });
      }

      if (!action && req.method === 'DELETE') {
        abortAgyTurn(id);
        const ptyEntry = activePtys.get(id);
        if (ptyEntry) { try { ptyEntry.pty.kill(); } catch {} activePtys.delete(id); }
        sessions.delete(id);
        saveSessions();
        broadcastSessionList();
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'send' && req.method === 'POST') {
        const body = await readBody(req);
        const prompt = String(body.prompt || '').trim();
        if (!prompt) return sendJson(res, 400, { error: 'Prompt is empty' });
        startAgyTurn(id, prompt);
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'abort' && req.method === 'POST') {
        return sendJson(res, 200, { aborted: abortAgyTurn(id) });
      }

      if (action === 'answer' && req.method === 'POST') {
        const body = await readBody(req);
        const prompt = String(body.prompt || '').trim();
        if (!prompt) return sendJson(res, 400, { error: '请选择至少一项或输入自定义内容' });
        const targetMsg = session.messages.find((m) => m.id === body.messageId);
        if (targetMsg) {
          targetMsg.answered = body.answers || [];
          saveSessions();
        }
        startAgyTurn(id, prompt);
        return sendJson(res, 200, { ok: true });
      }
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    console.error(err);
    sendJson(res, err.status || 500, { error: err.message });
  }
});

// ---- WebSockets ----
const chatWss = new WebSocketServer({ noServer: true });
const ptyWss = new WebSocketServer({ noServer: true });

chatWss.on('connection', (ws) => {
  chatClients.add(ws);
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'send' && msg.sessionId && msg.prompt) {
        startAgyTurn(msg.sessionId, String(msg.prompt).trim());
      } else if (msg.type === 'abort' && msg.sessionId) {
        abortAgyTurn(msg.sessionId);
      }
    } catch (err) {
      ws.send(JSON.stringify({ type: 'error', error: err.message }));
    }
  });
  ws.on('close', () => chatClients.delete(ws));
});

ptyWss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const sessionId = url.searchParams.get('sessionId') || 'default';
  const session = sessions.get(sessionId);
  const proj = session && projects.get(session.projectId);
  const reqCwd = (proj && proj.path) || (session && session.cwd) || DEFAULT_CWD;
  const cwd = fs.existsSync(reqCwd) ? reqCwd : DEFAULT_CWD;

  let entry = activePtys.get(sessionId);
  if (!entry) {
    const shell = process.env.SHELL || '/bin/bash';
    const proc = pty.spawn(shell, ['-l'], {
      name: 'xterm-256color',
      cols: 100,
      rows: 30,
      cwd,
      env: { ...process.env, LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' },
    });
    entry = { pty: proc, buffer: '', clients: new Set() };
    activePtys.set(sessionId, entry);

    proc.onData((data) => {
      entry.buffer += data;
      if (entry.buffer.length > 65536) entry.buffer = entry.buffer.slice(-49152);
      const payload = JSON.stringify({ type: 'output', data });
      for (const client of entry.clients) {
        if (client.readyState === 1) client.send(payload);
      }
    });

    proc.onExit(() => {
      activePtys.delete(sessionId);
      const payload = JSON.stringify({ type: 'exit' });
      for (const client of entry.clients) {
        if (client.readyState === 1) client.send(payload);
      }
    });
  }

  entry.clients.add(ws);
  if (entry.buffer) ws.send(JSON.stringify({ type: 'output', data: entry.buffer }));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'input' && typeof msg.data === 'string') {
        entry.pty.write(msg.data);
      } else if (msg.type === 'resize' && msg.cols > 10 && msg.rows > 2) {
        entry.pty.resize(Math.floor(msg.cols), Math.floor(msg.rows));
      }
    } catch {}
  });

  ws.on('close', () => entry.clients.delete(ws));
});

server.on('upgrade', (req, socket, head) => {
  if (!isAuthedRequest(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/ws/chat') {
    chatWss.handleUpgrade(req, socket, head, (ws) => chatWss.emit('connection', ws, req));
  } else if (url.pathname === '/ws/pty') {
    ptyWss.handleUpgrade(req, socket, head, (ws) => ptyWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`agydesk listening on http://${HOST}:${PORT}`);
});
