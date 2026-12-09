const { execFile } = require('child_process');
const agy = require('./agy');
const claude = require('./claude');
const codex = require('./codex');
const hermes = require('./hermes');

const ORDERED_ADAPTERS = [agy, claude, codex, hermes];
const ADAPTER_MAP = new Map(ORDERED_ADAPTERS.map((a) => [a.id, a]));

let availabilityCache = null;
let availabilityCheckedAt = 0;

function checkBinary(bin) {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    execFile(cmd, [bin], { timeout: 2500 }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) return resolve({ available: false, path: '' });
      resolve({ available: true, path: stdout.trim().split('\n')[0].trim() });
    });
  });
}

async function listEngines(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && availabilityCache && now - availabilityCheckedAt < 30000) {
    return availabilityCache;
  }
  const results = await Promise.all(
    ORDERED_ADAPTERS.map(async (adapter) => {
      const info = await checkBinary(adapter.binary);
      return {
        id: adapter.id,
        name: adapter.name,
        shortLabel: adapter.shortLabel,
        binary: adapter.binary,
        available: info.available,
        path: info.path,
        installHint: adapter.installHint,
        modes: adapter.modes || [{ id: '', label: '⚡ 自动执行' }],
      };
    }),
  );
  availabilityCache = results;
  availabilityCheckedAt = now;
  return results;
}

async function getDefaultEngineId() {
  const engines = await listEngines();
  const found = engines.find((e) => e.available);
  return found ? found.id : 'agy';
}

function getAdapter(engineId) {
  return ADAPTER_MAP.get(engineId) || agy;
}

module.exports = {
  ORDERED_ADAPTERS,
  getAdapter,
  listEngines,
  getDefaultEngineId,
};
