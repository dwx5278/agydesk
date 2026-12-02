const fs = require('fs');
const path = require('path');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function readBody(req, limitBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limitBytes) reject(Object.assign(new Error('Body too large'), { status: 413 }));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(Object.assign(e, { status: 400 }));
      }
    });
  });
}

function readRawBody(req, limitBytes = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limitBytes) return reject(Object.assign(new Error('File too large (max 50MB)'), { status: 413 }));
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function servePublicAsset(publicDir, urlPath, res) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const resolved = path.resolve(publicDir, rel);
  const rootPrefix = path.resolve(publicDir) + path.sep;
  if (resolved !== path.resolve(publicDir) && !resolved.startsWith(rootPrefix)) {
    return false;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  const ct = STATIC_MIME[ext] || 'application/octet-stream';
  const cache = rel.startsWith('vendor/') ? 'public, max-age=86400' : 'no-cache';
  res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': cache });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

module.exports = {
  readBody,
  readRawBody,
  sendJson,
  servePublicAsset,
};
