const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

let cachedModels = null;

function readHermesConfigModels() {
  const models = [];
  try {
    const cfgPath = path.join(os.homedir(), '.hermes', 'config.yaml');
    if (fs.existsSync(cfgPath)) {
      const txt = fs.readFileSync(cfgPath, 'utf8');
      const m = txt.match(/^\s*default\s*:\s*["']?([^"'\n#]+)["']?/m) || txt.match(/^\s*model\s*:\s*["']?([^"'\n#]+)["']?/m);
      if (m && m[1] && m[1].trim() && !m[1].trim().startsWith('{')) {
        const id = m[1].trim();
        models.push({ id, label: `${id} (config)` });
      }
    }
  } catch {}
  return models;
}

function listModels() {
  if (cachedModels && cachedModels.length > 0) return Promise.resolve(cachedModels);
  return Promise.resolve(readHermesConfigModels());
}

function runTurn({ session, prompt, cwd, assistantMsg, onUpdate, onDone }) {
  const startedAt = Date.now();
  const child = spawn('hermes', ['acp', '--accept-hooks'], {
    cwd,
    env: { ...process.env, TERM: 'dumb' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let finished = false;
  let aborted = false;
  let nextRpcId = 1;
  let acpSessionId = null;
  let initReqId = null;
  let sessionReqId = null;
  let resumeTried = false;
  let setModelReqId = null;
  let promptReqId = null;
  let nextStepIndex = 0;
  let activeTextStep = null;
  const toolSteps = new Map(); // toolCallId -> step

  const finish = () => {
    if (finished) return;
    finished = true;
    assistantMsg.durationSeconds = (Date.now() - startedAt) / 1000;
    try { child.stdin.end(); } catch {}
    setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, 150);
    onDone();
  };

  const sendRpc = (method, params) => {
    const id = nextRpcId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    try { child.stdin.write(payload); } catch {}
    return id;
  };

  const sendRpcResult = (id, result) => {
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    } catch {}
  };

  const sendPromptNow = () => {
    if (session.model && !setModelReqId) {
      const cleanModel = String(session.model).trim().split(/\s+/)[0];
      if (cleanModel) {
        setModelReqId = sendRpc('session/set_model', { sessionId: acpSessionId, modelId: cleanModel });
        return;
      }
    }
    promptReqId = sendRpc('session/prompt', {
      sessionId: acpSessionId,
      prompt: [{ type: 'text', text: prompt }],
    });
  };

  const extractContentText = (content) => {
    if (!content) return '';
    if (typeof content === 'string') return content;
    if (typeof content.text === 'string') return content.text;
    if (Array.isArray(content)) {
      return content.map((c) => {
        if (!c) return '';
        if (typeof c === 'string') return c;
        if (c.type === 'text' && c.text) return c.text;
        if (c.type === 'content' && c.content && c.content.text) return c.content.text;
        return '';
      }).filter(Boolean).join('\n');
    }
    return '';
  };

  const handleSessionUpdate = (params) => {
    const u = params && params.update;
    if (!u || !u.sessionUpdate) return;
    const kind = u.sessionUpdate;

    if (kind === 'agent_message_chunk') {
      const text = extractContentText(u.content);
      if (!text) return;
      if (!activeTextStep) {
        activeTextStep = { stepIndex: nextStepIndex++, type: 'text', state: 'ACTIVE', text: '' };
        assistantMsg.steps.push(activeTextStep);
      }
      activeTextStep.text += text;
      onUpdate();
    } else if (kind === 'tool_call') {
      activeTextStep = null;
      const tcId = u.toolCallId || `tc_${nextStepIndex}`;
      let step = toolSteps.get(tcId);
      if (!step) {
        step = {
          stepIndex: nextStepIndex++,
          type: 'tool',
          toolName: u.title || u.kind || 'tool',
          state: u.status === 'completed' ? 'DONE' : 'ACTIVE',
          parameters: u.rawInput || undefined,
          output: u.rawOutput !== undefined ? (typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput, null, 2)) : undefined,
        };
        toolSteps.set(tcId, step);
        assistantMsg.steps.push(step);
      } else {
        if (u.title) step.toolName = u.title;
        if (u.rawInput !== undefined) step.parameters = u.rawInput;
        if (u.status) step.state = u.status === 'completed' ? 'DONE' : u.status === 'failed' ? 'ERROR' : 'ACTIVE';
      }
      onUpdate();
    } else if (kind === 'tool_call_update') {
      const tcId = u.toolCallId;
      let step = tcId ? toolSteps.get(tcId) : null;
      if (!step) {
        step = {
          stepIndex: nextStepIndex++,
          type: 'tool',
          toolName: u.title || 'tool',
          state: 'ACTIVE',
        };
        if (tcId) toolSteps.set(tcId, step);
        assistantMsg.steps.push(step);
      }
      if (u.title) step.toolName = u.title;
      if (u.rawInput !== undefined) step.parameters = u.rawInput;
      if (u.rawOutput !== undefined) {
        step.output = typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput, null, 2);
      } else if (u.content) {
        const txt = extractContentText(u.content);
        if (txt) step.output = txt;
      }
      if (u.status) {
        step.state = u.status === 'completed' ? 'DONE' : u.status === 'failed' ? 'ERROR' : 'ACTIVE';
      }
      onUpdate();
    }
  };

  const handleRpcLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }

    // Server -> Client notification
    if (msg.method && msg.id === undefined) {
      if (msg.method === 'session/update') handleSessionUpdate(msg.params);
      return;
    }

    // Server -> Client request (e.g. permission prompt)
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        const opts = (msg.params && msg.params.options) || [];
        const allowOpt = opts.find((o) => String(o.kind || '').startsWith('allow')) || opts[0];
        sendRpcResult(msg.id, {
          outcome: allowOpt ? { outcome: 'selected', optionId: allowOpt.optionId } : { outcome: 'cancelled' },
        });
      } else {
        sendRpcResult(msg.id, {});
      }
      return;
    }

    // Response to our RPC requests
    if (msg.id === initReqId) {
      if (msg.error) {
        assistantMsg.status = 'ERROR';
        assistantMsg.error = (msg.error.data && msg.error.data.details) || msg.error.message || 'Hermes ACP initialize failed';
        return finish();
      }
      if (session.conversationId) {
        resumeTried = true;
        sessionReqId = sendRpc('session/resume', { cwd, sessionId: session.conversationId, mcpServers: [] });
      } else {
        sessionReqId = sendRpc('session/new', { cwd, mcpServers: [] });
      }
      return;
    }

    if (msg.id === sessionReqId) {
      if (msg.error) {
        if (resumeTried) {
          resumeTried = false;
          session.conversationId = null;
          sessionReqId = sendRpc('session/new', { cwd, mcpServers: [] });
          return;
        }
        assistantMsg.status = 'ERROR';
        assistantMsg.error = (msg.error.data && msg.error.data.details) || msg.error.message || 'Hermes session creation failed';
        return finish();
      }
      const res = msg.result || {};
      acpSessionId = res.sessionId || session.conversationId;
      if (acpSessionId) session.conversationId = acpSessionId;
      if (res.models && Array.isArray(res.models.availableModels) && res.models.availableModels.length > 0) {
        cachedModels = res.models.availableModels.map((m) => ({
          id: m.modelId || m.id,
          label: m.name || m.modelId || m.id,
        })).filter((m) => m.id);
      }
      sendPromptNow();
      return;
    }

    if (msg.id === setModelReqId) {
      // Ignore non-fatal model switch error and continue prompt
      promptReqId = sendRpc('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: prompt }],
      });
      return;
    }

    if (msg.id === promptReqId) {
      if (activeTextStep) activeTextStep.state = 'DONE';
      if (msg.error) {
        assistantMsg.status = 'ERROR';
        assistantMsg.error = (msg.error.data && msg.error.data.details) || msg.error.message || 'Hermes prompt failed';
      } else {
        const stopReason = msg.result && msg.result.stopReason;
        assistantMsg.status = stopReason === 'cancelled' || aborted ? 'ABORTED' : 'SUCCESS';
      }
      return finish();
    }
  };

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      handleRpcLine(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  child.on('close', (code, signal) => {
    if (stdoutBuf.trim()) handleRpcLine(stdoutBuf);
    if (!finished) {
      if (aborted || signal === 'SIGTERM' || signal === 'SIGKILL') {
        assistantMsg.status = 'ABORTED';
      } else if (assistantMsg.status === 'RUNNING') {
        assistantMsg.status = code === 0 ? 'SUCCESS' : 'ERROR';
        if (code !== 0) assistantMsg.error = stderrBuf.trim().split('\n').slice(-3).join('\n') || `hermes exited with code ${code}`;
      }
      finish();
    }
  });

  child.on('error', (err) => {
    assistantMsg.status = 'ERROR';
    assistantMsg.error = err.message;
    finish();
  });

  // Start ACP handshake
  initReqId = sendRpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
  });

  return {
    abort() {
      aborted = true;
      if (acpSessionId) {
        try {
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/cancel',
            params: { sessionId: acpSessionId },
          }) + '\n');
        } catch {}
      }
      setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, 300);
    },
  };
}

function summarize({ prompt, cwd, model }) {
  return new Promise((resolve, reject) => {
    const args = ['-z', prompt];
    if (model) {
      const cleanModel = String(model).trim().split(/\s+/)[0];
      if (cleanModel) args.push('-m', cleanModel);
    }
    const proc = spawn('hermes', args, {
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
      if (code !== 0 && !text) return reject(new Error(errOut.trim() || `hermes exited ${code}`));
      resolve(text || '（已压缩历史上下文）');
    });
  });
}

module.exports = {
  id: 'hermes',
  name: 'Hermes Agent',
  shortLabel: 'hermes',
  binary: 'hermes',
  installHint: 'Install Hermes Agent CLI (hermes) and run `hermes setup`',
  modes: [
    { id: '', label: '⚡ 自动执行' },
  ],
  listModels,
  runTurn,
  summarize,
};
