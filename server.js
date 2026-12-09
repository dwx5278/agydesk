const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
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
const { getAdapter, listEngines, getDefaultEngineId } = require('./lib/adapters');

// ---- State ----
const projects = new Map();
const sessions = new Map();
const activeRuns = new Map(); // sessionId -> { handle, assistantMsg }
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
          if (!s.engine) s.engine = 'agy';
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
      engine: 'agy',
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
    engine: s.engine || 'agy',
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

// ---- Run CLI Turn via Adapter ----
function startTurn(sessionId, prompt) {
  const session = sessions.get(sessionId);
  if (!session) throw new Error('Session not found');
  if (activeRuns.has(sessionId)) throw new Error('Session is already running');

  const adapter = getAdapter(session.engine || 'agy');
  session.engine = adapter.id;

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
    engine: adapter.id,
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

  let effectivePrompt = prompt;
  if (!session.conversationId && session.pendingSummary) {
    effectivePrompt = `[以下是此前对话的压缩摘要，请在此基础上继续回应用户]\n${session.pendingSummary}\n\n[用户最新消息]\n${prompt}`;
    session.pendingSummary = '';
    saveSessions();
  }

  const cwd = fs.existsSync(effectiveCwd) ? effectiveCwd : DEFAULT_CWD;

  const handle = adapter.runTurn({
    session,
    prompt: effectivePrompt,
    cwd,
    assistantMsg,
    onUpdate() {
      broadcastChat({
        type: 'assistant_update',
        sessionId,
        messageId: assistantMsg.id,
        conversationId: session.conversationId,
        steps: assistantMsg.steps,
      });
    },
    onDone() {
      activeRuns.delete(sessionId);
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
    },
  });

  activeRuns.set(sessionId, { handle, assistantMsg });
  broadcastSessionList();
}

function abortTurn(sessionId) {
  const run = activeRuns.get(sessionId);
  if (!run) return false;
  if (run.handle && typeof run.handle.abort === 'function') run.handle.abort();
  return true;
}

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

    if (req.method === 'GET' && p === '/api/engines') {
      const refresh = url.searchParams.get('refresh') === '1';
      const engines = await listEngines(refresh);
      const defaultEngine = (engines.find((e) => e.available) || engines[0]).id;
      return sendJson(res, 200, { engines, defaultEngine });
    }

    if (req.method === 'GET' && p === '/api/models') {
      const engineId = url.searchParams.get('engine') || 'agy';
      const adapter = getAdapter(engineId);
      const models = await adapter.listModels();
      return sendJson(res, 200, { engine: adapter.id, models });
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
      const defaultEng = await getDefaultEngineId();
      sessions.set(sid, {
        id: sid,
        projectId: proj.id,
        title: '默认会话',
        cwd: proj.path,
        engine: defaultEng,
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
            abortTurn(sid);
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
      const engine = (body.engine && getAdapter(String(body.engine).trim()).id) || await getDefaultEngineId();
      const s = {
        id,
        projectId: proj.id,
        title: (body.title || '新会话').trim(),
        cwd: proj.path,
        engine,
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

    const match = p.match(/^\/api\/sessions\/([^/]+)(?:\/(send|abort|answer|compact))?$/);
    if (match) {
      const id = match[1];
      const action = match[2];
      const session = sessions.get(id);
      if (!session) return sendJson(res, 404, { error: 'Session not found' });

      if (!action && req.method === 'GET') {
        // Opportunistically attach ask_question card for the latest assistant message if supported by adapter
        const adapter = getAdapter(session.engine || 'agy');
        const lastMsg = session.messages[session.messages.length - 1];
        if (adapter.extractAskQuestions && lastMsg && lastMsg.role === 'assistant' && lastMsg.status !== 'RUNNING' && !lastMsg.questions && !lastMsg.questionChecked && session.conversationId) {
          const qs = adapter.extractAskQuestions(session.conversationId, lastMsg.createdAt, lastMsg.createdAt + 300000);
          lastMsg.questionChecked = true;
          if (qs) lastMsg.questions = qs;
          saveSessions();
        }
        return sendJson(res, 200, { session: { ...session, engine: session.engine || 'agy', running: activeRuns.has(id) } });
      }

      if (!action && req.method === 'PATCH') {
        const body = await readBody(req);
        if (typeof body.title === 'string' && body.title.trim()) session.title = body.title.trim();
        if (typeof body.engine === 'string' && body.engine.trim()) {
          const nextEngine = getAdapter(body.engine.trim()).id;
          if (nextEngine !== (session.engine || 'agy')) {
            if (activeRuns.has(id)) return sendJson(res, 409, { error: '当前会话正在回复中，无法切换引擎' });
            session.engine = nextEngine;
            session.conversationId = null;
            session.model = '';
            session.mode = '';
          }
        }
        if (typeof body.model === 'string') session.model = body.model.trim().split(/\s+/)[0] || '';
        if (typeof body.mode === 'string') session.mode = body.mode.trim();
        session.updatedAt = Date.now();
        saveSessions();
        broadcastSessionList();
        return sendJson(res, 200, { session: sessionSummary(session) });
      }

      if (!action && req.method === 'DELETE') {
        abortTurn(id);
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
        startTurn(id, prompt);
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'abort' && req.method === 'POST') {
        return sendJson(res, 200, { aborted: abortTurn(id) });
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
        startTurn(id, prompt);
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'compact' && req.method === 'POST') {
        if (activeRuns.has(id)) return sendJson(res, 409, { error: '当前会话正在回复中，请稍后再压缩' });
        if (!session.messages || session.messages.length < 2) {
          return sendJson(res, 400, { error: '当前会话内容较少，无需压缩' });
        }
        // Build concise transcript from messages after last compact (or last 40 messages)
        let startIdx = 0;
        for (let i = session.messages.length - 1; i >= 0; i--) {
          if (session.messages[i].role === 'compact') { startIdx = i; break; }
        }
        const slice = session.messages.slice(Math.max(startIdx, session.messages.length - 40));
        const parts = [];
        for (const m of slice) {
          if (m.role === 'compact') {
            parts.push(`[历史摘要]\n${String(m.text || '').slice(0, 1500)}`);
          } else if (m.role === 'user') {
            parts.push(`用户: ${String(m.text || '').slice(0, 800)}`);
          } else if (m.role === 'assistant') {
            const txt = (m.steps || []).filter((st) => st.type !== 'tool' && st.text).map((st) => st.text).join('\n').trim();
            if (txt) parts.push(`助手: ${txt.slice(0, 1000)}`);
          }
        }
        const rawTranscript = parts.join('\n\n').slice(-22000);
        const sumPrompt =
          '请将以下对话记录浓缩成一份简洁、高密度的中文上下文摘要（不超过 500 字），便于后续新会话无缝衔接。\n' +
          '要求包含：1) 当前项目与核心路径；2) 已完成的关键修改或结论；3) 用户的偏好/约定；4) 尚未完成或待跟进事项。不要客套，直接输出摘要：\n\n' +
          rawTranscript;

        const proj = projects.get(session.projectId);
        const cwd = (proj && fs.existsSync(proj.path)) ? proj.path : DEFAULT_CWD;
        const adapter = getAdapter(session.engine || 'agy');
        const summary = await adapter.summarize({ prompt: sumPrompt, cwd, model: session.model });

        session.conversationId = null;
        session.pendingSummary = summary;
        const compactMsg = {
          id: crypto.randomUUID(),
          role: 'compact',
          text: summary,
          createdAt: Date.now(),
        };
        session.messages.push(compactMsg);
        session.updatedAt = Date.now();
        saveSessions();
        broadcastChat({ type: 'message_added', sessionId: id, message: compactMsg });
        broadcastSessionList();
        return sendJson(res, 200, { ok: true, summary });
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
        startTurn(msg.sessionId, String(msg.prompt).trim());
      } else if (msg.type === 'abort' && msg.sessionId) {
        abortTurn(msg.sessionId);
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
