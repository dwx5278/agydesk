const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

let cachedModels = null;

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

function listModels() {
  if (cachedModels) return Promise.resolve(cachedModels);
  return new Promise((resolve) => {
    execFile('agy', ['models'], { timeout: 8000 }, (err, stdout) => {
      if (err) return resolve([]);
      const clean = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '\n');
      const models = [];
      for (const rawLine of clean.split('\n')) {
        const line = rawLine.trim();
        const m = line.match(/^([a-z0-9._-]+)\s+(.+)$/i);
        if (m) models.push({ id: m[1], label: m[2].trim() });
      }
      if (models.length > 0) cachedModels = models;
      resolve(models);
    });
  });
}

function runTurn({ session, prompt, cwd, assistantMsg, onUpdate, onDone }) {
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

  const child = spawn('agy', args, {
    cwd,
    env: { ...process.env, TERM: 'dumb' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onDone();
  };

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
    try { ev = JSON.parse(trimmed); } catch { return; }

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
      onUpdate();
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
    finish();
  });

  child.on('error', (err) => {
    assistantMsg.status = 'ERROR';
    assistantMsg.error = err.message;
    finish();
  });

  return {
    abort() {
      try { child.kill('SIGTERM'); } catch {}
    },
  };
}

function summarize({ prompt, cwd }) {
  return new Promise((resolve, reject) => {
    const proc = spawn('agy', ['--output-format', 'text', '--mode', 'plan', `--prompt=${prompt}`], {
      cwd,
      env: { ...process.env, TERM: 'dumb' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let errOut = '';
    const timer = setTimeout(() => { try { proc.kill('SIGTERM'); } catch {} reject(new Error('压缩超时')); }, 60000);
    proc.stdout.on('data', (c) => { out += c.toString('utf8'); });
    proc.stderr.on('data', (c) => { errOut += c.toString('utf8'); });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const text = out.trim();
      if (code !== 0 && !text) return reject(new Error(errOut.trim() || `agy exited ${code}`));
      resolve(text || '（已压缩历史上下文）');
    });
  });
}

module.exports = {
  id: 'agy',
  name: 'Antigravity',
  shortLabel: 'agy',
  binary: 'agy',
  installHint: 'Install Antigravity CLI (agy) and sign in',
  modes: [
    { id: '', label: '⚡ 自动执行' },
    { id: 'plan', label: '📋 仅规划 (plan)' },
    { id: 'accept-edits', label: '✏️ 允许编辑' },
  ],
  listModels,
  runTurn,
  summarize,
  extractAskQuestions,
};
