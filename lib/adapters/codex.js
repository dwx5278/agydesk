const { spawn } = require('child_process');

const PRESET_MODELS = [
  { id: 'gpt-5.4', label: 'GPT-5.4' },
  { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
  { id: 'o3', label: 'o3' },
  { id: 'o4-mini', label: 'o4-mini' },
];

function listModels() {
  return Promise.resolve(PRESET_MODELS);
}

function runTurn({ session, prompt, cwd, assistantMsg, onUpdate, onDone }) {
  const startedAt = Date.now();
  const args = ['exec'];

  if (session.conversationId) {
    args.push('resume', session.conversationId, '--json');
  } else {
    args.push('--json');
    if (session.mode === 'plan') {
      args.push('--sandbox', 'read-only');
    } else if (session.mode === 'accept-edits') {
      args.push('--sandbox', 'workspace-write');
    } else {
      args.push('--full-auto');
    }
  }

  if (session.model) {
    const cleanModel = String(session.model).trim().split(/\s+/)[0];
    if (cleanModel) args.push('--model', cleanModel);
  }
  args.push(prompt);

  const child = spawn('codex', args, {
    cwd,
    env: { ...process.env, TERM: 'dumb' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let finished = false;
  let nextStepIndex = 0;
  const itemSteps = new Map(); // item.id -> step

  const finish = () => {
    if (finished) return;
    finished = true;
    if (assistantMsg.durationSeconds == null) {
      assistantMsg.durationSeconds = (Date.now() - startedAt) / 1000;
    }
    onDone();
  };

  const upsertItem = (item, done) => {
    if (!item || !item.type) return;
    const key = item.id || `${item.type}_${nextStepIndex}`;
    let step = itemSteps.get(key);

    if (item.type === 'agent_message') {
      if (!step) {
        step = { stepIndex: nextStepIndex++, type: 'text', state: done ? 'DONE' : 'ACTIVE', text: '' };
        itemSteps.set(key, step);
        assistantMsg.steps.push(step);
      }
      if (typeof item.text === 'string') step.text = item.text;
      if (done) step.state = 'DONE';
      onUpdate();
    } else if (item.type === 'command_execution') {
      if (!step) {
        step = {
          stepIndex: nextStepIndex++,
          type: 'tool',
          toolName: 'run_command',
          state: done ? 'DONE' : 'ACTIVE',
          parameters: { command: item.command || '' },
        };
        itemSteps.set(key, step);
        assistantMsg.steps.push(step);
      }
      if (item.command) step.parameters = { command: item.command };
      if (item.aggregated_output !== undefined) step.output = String(item.aggregated_output);
      if (done) step.state = item.exit_code && item.exit_code !== 0 ? 'ERROR' : 'DONE';
      onUpdate();
    } else if (item.type === 'file_change') {
      if (!step) {
        step = {
          stepIndex: nextStepIndex++,
          type: 'tool',
          toolName: 'file_change',
          state: done ? 'DONE' : 'ACTIVE',
          parameters: { changes: item.changes || [] },
        };
        itemSteps.set(key, step);
        assistantMsg.steps.push(step);
      }
      if (item.changes) step.parameters = { changes: item.changes };
      if (done) step.state = item.status === 'failed' ? 'ERROR' : 'DONE';
      onUpdate();
    } else if (item.type === 'mcp_tool_call') {
      if (!step) {
        step = {
          stepIndex: nextStepIndex++,
          type: 'tool',
          toolName: item.tool || 'mcp_tool',
          state: done ? 'DONE' : 'ACTIVE',
          parameters: item.arguments || {},
        };
        itemSteps.set(key, step);
        assistantMsg.steps.push(step);
      }
      if (item.result !== undefined) {
        step.output = typeof item.result === 'string' ? item.result : JSON.stringify(item.result, null, 2);
      }
      if (done) step.state = item.error ? 'ERROR' : 'DONE';
      onUpdate();
    }
  };

  const handleEventLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { return; }

    if (ev.type === 'thread.started' && ev.thread_id) {
      session.conversationId = ev.thread_id;
    } else if (ev.type === 'item.started' || ev.type === 'item.updated') {
      upsertItem(ev.item, false);
    } else if (ev.type === 'item.completed') {
      upsertItem(ev.item, true);
    } else if (ev.type === 'turn.completed') {
      assistantMsg.status = 'SUCCESS';
      if (ev.usage) assistantMsg.usage = ev.usage;
    } else if (ev.type === 'turn.failed' || ev.type === 'error') {
      assistantMsg.status = 'ERROR';
      assistantMsg.error = ev.message || (ev.error && ev.error.message) || 'Codex turn failed';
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
        assistantMsg.error = stderrBuf.trim() || `codex exited with code ${code}`;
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
    const args = ['exec', '--json', '--sandbox', 'read-only'];
    if (model) {
      const cleanModel = String(model).trim().split(/\s+/)[0];
      if (cleanModel) args.push('--model', cleanModel);
    }
    args.push(prompt);

    const proc = spawn('codex', args, {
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
      const texts = [];
      for (const line of out.split('\n')) {
        try {
          const ev = JSON.parse(line.trim());
          if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && ev.item.text) {
            texts.push(ev.item.text);
          }
        } catch {}
      }
      const text = texts.join('\n').trim();
      if (code !== 0 && !text) return reject(new Error(errOut.trim() || `codex exited ${code}`));
      resolve(text || '（已压缩历史上下文）');
    });
  });
}

module.exports = {
  id: 'codex',
  name: 'Codex CLI',
  shortLabel: 'codex',
  binary: 'codex',
  installHint: 'npm i -g @openai/codex',
  modes: [
    { id: '', label: '⚡ 自动执行 (full-auto)' },
    { id: 'plan', label: '📋 只读分析 (read-only)' },
    { id: 'accept-edits', label: '✏️ 工作区可写' },
  ],
  listModels,
  runTurn,
  summarize,
};
