const fs = require('fs');
const crypto = require('crypto');
const { AUTH_FILE } = require('./config');

function loadAuthConfig() {
  if (process.env.AGYDESK_PASS) {
    return {
      envPass: process.env.AGYDESK_PASS,
      secret: crypto.createHash('sha256').update(process.env.AGYDESK_PASS + ':agydesk').digest('hex'),
    };
  }
  try {
    if (fs.existsSync(AUTH_FILE)) return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  } catch {}
  return { hash: '', salt: '', secret: '' };
}

function hashPass(pass, salt) {
  return crypto.scryptSync(pass, salt, 32).toString('hex');
}

function isAuthEnabled() {
  const cfg = loadAuthConfig();
  return !!(cfg.envPass || (cfg.hash && cfg.salt));
}

function verifyPassword(pass) {
  const cfg = loadAuthConfig();
  if (cfg.envPass) return pass === cfg.envPass;
  if (!cfg.hash || !cfg.salt) return true;
  const h = hashPass(pass, cfg.salt);
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(cfg.hash, 'hex'));
}

function makeAuthToken() {
  const cfg = loadAuthConfig();
  const secret = cfg.secret || 'agydesk';
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const sig = crypto.createHmac('sha256', secret).update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function isAuthedRequest(req) {
  if (!isAuthEnabled()) return true;
  const cfg = loadAuthConfig();
  const secret = cfg.secret || 'agydesk';
  const token = parseCookies(req).agydesk_auth || '';
  const [expStr, sig] = token.split('.');
  if (!expStr || !sig || Number(expStr) < Date.now()) return false;
  const expected = crypto.createHmac('sha256', secret).update(expStr).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

module.exports = {
  loadAuthConfig,
  hashPass,
  isAuthEnabled,
  verifyPassword,
  makeAuthToken,
  parseCookies,
  isAuthedRequest,
};
