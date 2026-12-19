// A new person's setup, from an empty server to a working auto-DM, against a fake Meta. Run: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { createHmac } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'autodm-setup-')), LOG = join(dir, 'calls.log');
const PORT = 4000 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`, SECRET = 'a'.repeat(32), APP = '123456789012', ME = '17840000000000001';
const cookie = 'autodm_session=' + createHmac('sha256', 'pw').update('dashboard-session').digest('hex');
let child;
async function start(env = {}) {
  child = spawn(process.execPath, ['--import', pathToFileURL(join(ROOT, 'test', 'fake-instagram.mjs')).href, join(ROOT, 'server.js')], { cwd: dir, stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: String(PORT), FAKE_LOG: LOG, DASHBOARD_PASSWORD: 'pw', RAILWAY_VOLUME_MOUNT_PATH: dir, RAILWAY_ENVIRONMENT_ID: 'e', RAILWAY_PUBLIC_DOMAIN: 'mine.example.com', ...env } });
  for (let i = 0; i < 200; i++) { if (await fetch(`${BASE}/login`).then(r => r.ok, () => false)) return; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('server did not start');
}
const stop = async () => { if (!child || child.exitCode !== null) return; const gone = new Promise(r => child.once('exit', r)); child.kill('SIGTERM'); await gone; };
after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
const call = (path, method = 'GET', body) => fetch(BASE + path, { method, redirect: 'manual', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
const state = async () => (await call('/api/setup')).json();
const hook = (raw, secret = SECRET) => fetch(`${BASE}/webhook`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } });
const comment = (user, id = ME) => JSON.stringify({ object: 'instagram', entry: [{ id, changes: [{ field: 'comments', value: { id: `c${user}`, text: 'link', from: { id: user, username: `u${user}` }, media: { id: 'new1' } } }] }] });

test('an empty server says what to do, and stays locked', async () => {
  await start({ DASHBOARD_PASSWORD: '' });
  const r = await call('/dashboard/'); assert.equal(r.status, 503); assert.match(await r.text(), /Choose a password/);
  await stop(); await start();
  assert.equal((await fetch(`${BASE}/api/setup`)).status, 401);
  assert.match((await fetch(`${BASE}/setup`, { redirect: 'manual' })).headers.get('location'), /login/);
  assert.equal((await call('/dashboard/')).headers.get('location'), '/setup');
  const s = await state();
  assert.equal(s.step, 'app'); assert.equal(s.storage, true); assert.equal(s.webhook.url, 'https://mine.example.com/webhook');
});
test('nothing is accepted from Meta before the app secret is in', async () => {
  assert.equal((await hook(comment('1'), '')).status, 403);
});
test('a mistyped ID or secret is caught, and not kept', async () => {
  for (const [body, field] of [[{ id: 'abc', secret: SECRET }, 'id'], [{ id: APP, secret: 'short' }, 'secret'], [{ id: APP, secret: 'b'.repeat(32) }, 'secret']]) {
    const r = await call('/api/setup/app', 'PUT', body); assert.equal(r.status, 400); assert.equal((await r.json()).field, field);
  }
  assert.equal((await state()).step, 'app');
});
test('when Meta refuses the automatic webhook, it is done by hand and really checked', async () => {
  writeFileSync(LOG + '.nohook', '');
  assert.deepEqual(await (await call('/api/setup/app', 'PUT', { id: ` ${APP} `, secret: SECRET })).json(), { name: 'My auto DM', auto: false });
  assert.ok(!JSON.stringify(await state()).includes(SECRET), 'the secret never goes back to the page');
  assert.equal((await call('/api/setup/webhook/done', 'POST')).status, 400);
  await fetch(`${BASE}/webhook?hub.mode=subscribe&hub.challenge=5&hub.verify_token=wrong`);
  assert.ok((await state()).webhook.wrongToken > 0);
  rmSync(LOG + '.nohook');
});
test('otherwise the webhook sets itself up', async () => {
  assert.equal((await (await call('/api/setup/app', 'PUT', { id: APP, secret: SECRET })).json()).auto, true);
  const s = await state(); assert.equal(s.step, 'account'); assert.ok(s.webhook.auto && s.webhook.verified);
});
test('a token is enough: the account is found by itself, or asked for', async () => {
  const none = await call('/api/setup/account', 'POST', { token: 'EAANONE' }); assert.equal(none.status, 400); assert.equal((await none.json()).needId, true);
  assert.equal((await (await call('/api/setup/account', 'POST', { token: 'EAATWO' })).json()).choose.length, 2);
  assert.deepEqual(await (await call('/api/setup/account', 'POST', { token: 'EAA ONE\n' })).json(), { ig_id: ME, username: 'tester' });
  assert.equal((await state()).step, 'link');
  assert.equal((await call('/dashboard/')).status, 200);
});
test('link, then a real comment finishes it', async () => {
  assert.equal((await call('/api/setup/link', 'PUT', { link: 'nope' })).status, 400);
  assert.equal((await call('/api/setup/link', 'PUT', { link: 'https://example.com/a' })).status, 204);
  assert.equal((await state()).step, 'test');
  await hook(comment('1'), 'c'.repeat(32)); await hook(comment('1', '999'));
  let s = await state(); assert.ok(s.webhook.badSignature && s.webhook.otherAccount); assert.equal(s.test.comment, null);
  await hook(comment('1'));
  for (let i = 0; i < 100 && (s = await state()).step !== 'done'; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(s.step, 'done'); assert.equal(s.test.comment.text, 'link');
});
test('Ledger reads views with the same sign-in, only with the password', async () => {
  assert.equal((await fetch(`${BASE}/api/ledger/share/${ME}`)).status, 401);
  const t = await (await call(`/api/ledger/share/${ME}`)).json(); assert.equal(t.access, 'EAAONE'); assert.ok(t.expires_in > 1e8);
  const l = await (await call('/api/ledger')).json(); assert.equal(l.setup, 'done'); assert.equal(l.shares, true);
});
test('a restart keeps it all', async () => { await stop(); await start(); assert.equal((await state()).step, 'done'); });
test('a server set up by hand never shows setup and never hands out a token', async () => {
  await stop(); await start({ META_APP_SECRET: 'x', VERIFY_TOKEN: 'v' });
  assert.equal((await call('/setup')).headers.get('location'), '/dashboard/');
  assert.equal((await call('/dashboard/')).status, 200);
  assert.equal((await call(`/api/ledger/share/${ME}`)).status, 404);
  assert.equal((await call('/api/setup/app', 'PUT', { id: APP, secret: SECRET })).status, 409);
  assert.equal((await (await call('/api/ledger')).json()).shares, false);
});
