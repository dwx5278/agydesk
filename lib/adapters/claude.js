const { spawn } = require('child_process');

const PRESET_MODELS = [
  { id: 'sonnet', label: 'Claude Sonnet (alias)' },
  { id: 'opus', label: 'Claude Opus (alias)' },
  { id: 'haiku', label: 'Claude Haiku (alias)' },
];

function listModels() {
  return Promise.resolve(PRESET_MODELS);
}

function runTurn({ session, prompt, cwd, assistantMsg, onUpdate, onDone }) {
  const startedAt = Date.now();
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];

  if (session.mode === 'plan') {
    args.push('--permission-mode', 'plan');
  } else if (session.mode === 'accept-edits') {
    args.push('--permission-mode', 'acceptEdits');
  } else {
    args.push('--dangerously-skip-permissions');
  }

  if (session.conversationId) {
    args.push('--resume', session.conversationId);
  }
  if (session.model) {
    const cleanModel = String(session.model).trim().split(/\s+/)[0];
    if (cleanModel) args.push('--model', cleanModel);
  }

  const child = spawn('claude', args, {
    cwd,
    env: { ...process.env, TERM: 'dumb' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let finished = false;
  let nextStepIndex = 0;
  const toolUseMap = new Map(); // tool_use_id -> step

  const finish = () => {
    if (finished) return;
    finished = true;
    if (assistantMsg.durationSeconds == null) {
      assistantMsg.durationSeconds = (Date.now() - startedAt) / 1000;
    }
    onDone();
  };

  const handleEventLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { return; }

    if (ev.session_id && !session.conversationId) {
      session.conversationId = ev.session_id;
    }

    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      let changed = false;
      for (const block of ev.message.content) {
        if (!block) continue;
        if (block.type === 'text' && block.text) {
          assistantMsg.steps.push({
            stepIndex: nextStepIndex++,
            type: 'text',
            state: 'DONE',
            text: block.text,
          });
          changed = true;
        } else if (block.type === 'tool_use') {
          const step = {
            stepIndex: nextStepIndex++,
            type: 'tool',
            toolName: block.name || 'tool',
            state: 'ACTIVE',
            parameters: block.input || {},
          };
          if (block.id) toolUseMap.set(block.id, step);
          assistantMsg.steps.push(step);
          changed = true;
        }
      }
      if (changed) onUpdate();
    } else if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
      let changed = false;
      for (const block of ev.message.content) {
        if (block && block.type === 'tool_result' && block.tool_use_id) {
          const step = toolUseMap.get(block.tool_use_id);
          if (step) {
            step.state = block.is_error ? 'ERROR' : 'DONE';
            if (typeof block.content === 'string') {
              step.output = block.content;
            } else if (Array.isArray(block.content)) {
              step.output = block.content.map((c) => (c && c.text) || '').filter(Boolean).join('\n');
            }
            changed = true;
          }
        }
      }
      if (changed) onUpdate();
    } else if (ev.type === 'result') {
      if (ev.session_id) session.conversationId = ev.session_id;
      assistantMsg.status = ev.is_error ? 'ERROR' : 'SUCCESS';
      if (ev.is_error && ev.result) assistantMsg.error = String(ev.result);
      if (ev.duration_ms != null) assistantMsg.durationSeconds = ev.duration_ms / 1000;
      if (ev.usage) assistantMsg.usage = ev.usage;
      // Fallback if assistant message events were not emitted
      if (assistantMsg.steps.length === 0 && typeof ev.result === 'string' && ev.result.trim()) {
        assistantMsg.steps.push({
          stepIndex: nextStepIndex++,
          type: 'text',
          state: 'DONE',
          text: ev.result,
        });
        onUpdate();
      }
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
        assistantMsg.error = stderrBuf.trim() || `claude exited with code ${code}`;
      } else {
        assistantMsg.status = 'SUCCESS';
      }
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

function summarize({ prompt, cwd, model }) {
  return new Promise((resolve, reject) => {
    const args = ['-p', prompt, '--output-format', 'text'];
    if (model) {
      const cleanModel = String(model).trim().split(/\s+/)[0];
      if (cleanModel) args.push('--model', cleanModel);
    }
    const proc = spawn('claude', args, {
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
      if (code !== 0 && !text) return reject(new Error(errOut.trim() || `claude exited ${code}`));
      resolve(text || '（已压缩历史上下文）');
    });
  });
}

module.exports = {
  id: 'claude',
  name: 'Claude Code',
  shortLabel: 'claude',
  binary: 'claude',
  installHint: 'npm i -g @anthropic-ai/claude-code',
  modes: [
    { id: '', label: '⚡ 自动执行' },
    { id: 'plan', label: '📋 仅规划 (plan)' },
    { id: 'accept-edits', label: '✏️ 允许编辑' },
  ],
  listModels,
  runTurn,
  summarize,
};
