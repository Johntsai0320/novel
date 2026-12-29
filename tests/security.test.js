const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const AdmZip = require('adm-zip');

// Configure isolated temp directories and ACCESS_PIN before requiring server
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-sec-test-'));
const novelsDir = path.join(tmpRoot, 'novels');
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(novelsDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

// Pre-seed a saved NAS config containing a secret WebDAV password on a trusted origin
fs.writeFileSync(
  path.join(dataDir, 'nas_config.json'),
  JSON.stringify({
    webdavUrl: 'https://trusted-nas.example.com:5006',
    webdavUsername: 'nasadmin',
    webdavPassword: 'SUPER_SECRET_WEBDAV_PASSWORD',
    webdavBasePath: '/books',
    enableWebdav: true,
    accessPin: 'test-pin-9876'
  }),
  'utf8'
);

// Create a minimal CBZ archive containing an SVG with an embedded script tag
const cbzZip = new AdmZip();
cbzZip.addFile('01.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8'));
cbzZip.writeZip(path.join(novelsDir, 'svg-test.cbz'));

process.env.NOVELS_DIR = novelsDir;
process.env.DATA_DIR = dataDir;
process.env.ACCESS_PIN = 'test-pin-9876';
delete process.env.WEBDAV_ALLOW_INSECURE_TLS;
delete process.env.WEBDAV_ALLOW_LOOPBACK;
delete process.env.ALLOW_HEADER_WEBDAV_OVERRIDE;

const { validateWebdavUrl } = require('../server/webdavClient');
const { app, resolveSafeChildPath, verifyAccessPin, getRequestWebdavConfig } = require('../server/index');

let server;
let baseUrl;

describe('novel security hardening regression tests', () => {
  before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('does not disable NODE_TLS_REJECT_UNAUTHORIZED by default', () => {
    assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  });

  it('blocks SSRF targets in validateWebdavUrl (metadata, loopback, non-http, embedded creds)', () => {
    assert.throws(() => validateWebdavUrl('http://169.254.169.254/latest/meta-data/'));
    assert.throws(() => validateWebdavUrl('http://127.0.0.1:8080/'));
    assert.throws(() => validateWebdavUrl('http://localhost:5000/'));
    assert.throws(() => validateWebdavUrl('http://[::1]:5000/'));
    assert.throws(() => validateWebdavUrl('file:///etc/passwd'));
    assert.throws(() => validateWebdavUrl('https://user:pass@nas.example.com:5006'));

    const ok = validateWebdavUrl('https://nas.example.com:5006/books');
    assert.equal(ok.origin, 'https://nas.example.com:5006');
  });

  it('prevents sibling-prefix bypass and traversal in resolveSafeChildPath', () => {
    const base = '/tmp/novels';
    assert.equal(resolveSafeChildPath(base, 'a/b.txt'), path.resolve('/tmp/novels/a/b.txt'));
    assert.equal(resolveSafeChildPath(base, '../novels-secret/secret.txt'), null);
    assert.equal(resolveSafeChildPath(base, 'sub/../../outside.txt'), null);
    assert.equal(resolveSafeChildPath(base, 'a\0b.txt'), null);
  });

  it('enforces ACCESS_PIN on /api/* while keeping /api/health public', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.requiresPin, true);

    const unauthConfig = await fetch(`${baseUrl}/api/config`);
    assert.equal(unauthConfig.status, 401);

    const wrongPinConfig = await fetch(`${baseUrl}/api/config`, {
      headers: { 'X-Access-Pin': 'wrong-pin' }
    });
    assert.equal(wrongPinConfig.status, 401);

    const authConfig = await fetch(`${baseUrl}/api/config`, {
      headers: { 'X-Access-Pin': 'test-pin-9876' }
    });
    assert.equal(authConfig.status, 200);
    assert.equal(authConfig.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(authConfig.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(authConfig.headers.get('access-control-allow-origin'), null);
  });

  it('verifies PIN with constant-time helper', () => {
    assert.equal(verifyAccessPin('test-pin-9876', 'test-pin-9876'), true);
    assert.equal(verifyAccessPin('test-pin-0000', 'test-pin-9876'), false);
    assert.equal(verifyAccessPin('short', 'test-pin-9876'), false);
  });

  it('blocks SSRF credential exfiltration in /api/webdav/test and /api/config across origins', async () => {
    const testRes = await fetch(`${baseUrl}/api/webdav/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Pin': 'test-pin-9876'
      },
      body: JSON.stringify({
        webdavUrl: 'https://attacker.example.com:8443',
        webdavPassword: '********'
      })
    });
    assert.equal(testRes.status, 400);
    const testBody = await testRes.json();
    assert.match(testBody.error, /不可沿用/);

    const metaRes = await fetch(`${baseUrl}/api/webdav/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Pin': 'test-pin-9876'
      },
      body: JSON.stringify({
        webdavUrl: 'http://169.254.169.254/latest/meta-data/',
        webdavPassword: 'x'
      })
    });
    assert.equal(metaRes.status, 400);

    const cfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Access-Pin': 'test-pin-9876'
      },
      body: JSON.stringify({
        webdavUrl: 'https://attacker.example.com:8443',
        webdavPassword: '********'
      })
    });
    assert.equal(cfgRes.status, 400);
  });

  it('rejects arbitrary x-webdav-config header origin override by default', () => {
    const evilHeader = Buffer.from(
      JSON.stringify({ url: 'https://attacker.example.com:5006', username: 'u', password: 'p' })
    ).toString('base64');
    assert.equal(getRequestWebdavConfig({ headers: { 'x-webdav-config': evilHeader } }), null);

    const trustedHeader = Buffer.from(
      JSON.stringify({ url: 'https://trusted-nas.example.com:5006/books', username: 'u', password: 'p' })
    ).toString('base64');
    assert.ok(getRequestWebdavConfig({ headers: { 'x-webdav-config': trustedHeader } }));
  });

  it('serves SVG book assets with sandbox CSP and nosniff header', async () => {
    const bookId = Buffer.from('local::svg-test.cbz', 'utf8').toString('base64url');
    const res = await fetch(`${baseUrl}/api/books/${encodeURIComponent(bookId)}/asset/01.svg`, {
      headers: { 'X-Access-Pin': 'test-pin-9876' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  });
});
