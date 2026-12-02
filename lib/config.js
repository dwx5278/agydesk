const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8090);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DEFAULT_CWD = process.env.DEFAULT_CWD || os.homedir();

fs.mkdirSync(DATA_DIR, { recursive: true });

function saveJsonAtomic(filePath, data) {
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

function loadSettings() {
  let saved = {};
  try {
    if (fs.existsSync(SETTINGS_FILE)) saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {};
  } catch {}
  return {
    defaultCwd: process.env.DEFAULT_CWD || saved.defaultCwd || DEFAULT_CWD,
    siyuanUrl: (process.env.SIYUAN_URL || saved.siyuanUrl || '').replace(/\/+$/, ''),
    siyuanToken: process.env.SIYUAN_TOKEN || saved.siyuanToken || '',
    siyuanInboxId: process.env.SIYUAN_INBOX_ID || saved.siyuanInboxId || '',
  };
}

function saveSettings(patch) {
  let saved = {};
  try {
    if (fs.existsSync(SETTINGS_FILE)) saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {};
  } catch {}
  const next = { ...saved, ...patch };
  saveJsonAtomic(SETTINGS_FILE, next);
  return loadSettings();
}

module.exports = {
  PORT,
  HOST,
  DATA_DIR,
  PROJECTS_FILE,
  SESSIONS_FILE,
  AUTH_FILE,
  SETTINGS_FILE,
  PUBLIC_DIR,
  DEFAULT_CWD,
  saveJsonAtomic,
  loadSettings,
  saveSettings,
};
