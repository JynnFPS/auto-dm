// What UGC Ledger relies on, against a fake Instagram. Run: npm test
// The server runs in an empty temp folder, so it never sees .env, your database or a real account.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { createHmac } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import Database from 'better-sqlite3';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'autodm-test-'));
const LOG = join(dir, 'calls.log'), DB = join(dir, 'test.db'), PORT = 3900 + Math.floor(Math.random() * 90), BASE = `http://127.0.0.1:${PORT}`;
const cookie = 'autodm_session=' + createHmac('sha256', 'test-password').update('dashboard-session').digest('hex');
const ME = '17840000000000001';
let child;

async function until(what, check) {
  for (let i = 0; i < 200; i++) { const v = await check(); if (v) return v; await new Promise(r => setTimeout(r, 25)); }
  throw new Error(`Timed out waiting for ${what}`);
}
async function start() {
  child = spawn(process.execPath, ['--import', pathToFileURL(join(ROOT, 'test', 'fake-instagram.mjs')).href, join(ROOT, 'server.js')], {
    cwd: dir, stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: String(PORT), DB_PATH: DB, FAKE_LOG: LOG, DASHBOARD_PASSWORD: 'test-password', META_APP_SECRET: 'test-secret', VERIFY_TOKEN: 'v', PUBLIC_URL: 'https://dm.example.com' },
  });
  await until('the server', () => fetch(`${BASE}/login`).then(r => r.ok, () => false));
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const done = new Promise(r => child.once('exit', r)); child.kill('SIGTERM'); await done;
}
after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });

const api = (path, method = 'GET', body) => fetch(BASE + path, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
const calls = () => (existsSync(LOG) ? readFileSync(LOG, 'utf-8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const dms = () => calls().filter(c => c.method === 'POST' && c.path === `/${ME}/messages`);
const account = async () => (await (await api('/api/ledger')).json()).accounts.find(a => a.ig_id === ME);
const commentsSeen = () => { const db = new Database(DB, { readonly: true }); try { return db.prepare("SELECT COUNT(*) c FROM events WHERE type = 'comment'").get().c; } finally { db.close(); } };
async function comment(user, text, post = 'new1') {
  const before = commentsSeen();
  const raw = JSON.stringify({ object: 'instagram', entry: [{ id: ME, changes: [{ field: 'comments', value: { id: `c${Math.random()}`, text, from: { id: user, username: `u${user}` }, media: { id: post } } }] }] });
  const r = await fetch(`${BASE}/webhook`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'test-secret').update(raw).digest('hex') } });
  assert.equal(r.status, 200);
  await until('the comment', () => commentsSeen() > before);
}

test('Ledger can add an account, and is told it needs a link', async () => {
  await start();
  assert.equal((await fetch(`${BASE}/api/ledger`)).status, 401, 'closed without the password');
  const r = await api('/api/accounts', 'POST', { token: 'EAAtest', igId: ME });
  assert.deepEqual(await r.json(), { ig_id: ME, username: 'tester' });
  assert.ok(calls().some(c => c.method === 'POST' && c.path === `/${ME}/subscribed_apps` && c.host === 'graph.facebook.com'), 'subscribed to comments');
  assert.equal((await account()).health.needsLink, true);
});

test('no link saved: nothing is sent, and the reason is kept', async () => {
  await comment('1', 'link please');
  await until('the failure', async () => (await account()).health.failed24 === 1);
  assert.equal(dms().length, 0);
  assert.match((await account()).health.lastError, /no link is saved/);
});

test('with a link saved, a comment gets its DM', async () => {
  const cfg = await (await api(`/api/config?account=${ME}`)).json();
  assert.equal((await api(`/api/config?account=${ME}`, 'PUT', { ...cfg, link: 'https://example.com/guide' })).status, 200);
  assert.equal((await account()).health.needsLink, false);
  await comment('2', 'link please');
  await until('the DM', () => dms().length === 1);
});

test('adding an account again keeps its settings', async () => {
  await api('/api/accounts', 'POST', { token: 'EAAtest2', igId: ME });
  assert.equal((await (await api(`/api/config?account=${ME}`)).json()).link, 'https://example.com/guide');
});

test('a restart neither messages the same person twice nor forgets a failure', async () => {
  await stop(); await start();
  assert.equal((await account()).health.failed24, 1);
  await comment('2', 'link please');
  await comment('3', 'link please');   // a new person still gets one, after the repeat was handled
  await until('the new person\'s DM', () => dms().length >= 2);
  assert.equal(dms().length, 2);
});

test('updating from a version without the list does not message people again', async () => {
  await stop();
  const db = new Database(DB); db.exec('DROP TABLE recent_replies'); db.close();
  await start();
  await comment('2', 'link please'); await comment('4', 'link please');
  await until('the new person\'s DM', () => dms().length >= 3);
  assert.equal(dms().length, 3);
});

test('an older post still reaches Ledger with its address', async () => {
  await comment('5', 'link please', 'old1');
  await until('its DM', () => dms().length === 4);
  await api('/api/accounts', 'POST', { token: 'EAAtest', igId: ME });   // reads Instagram again, as the 30-minute check does
  await until('the address', async () => (await account()).posts.some(p => p.permalink.includes('OLDPOST') && p.dms === 1));
});

test('a dead sign-in is reported after two checks, and cleared by adding the account again', async () => {
  const again = async () => { const n = calls().length; await api('/api/accounts', 'POST', { token: 'EAAtest', igId: ME }); await until('a check', () => calls().slice(n).some(c => c.path === `/${ME}/media`)); };
  writeFileSync(LOG + '.signedout', '');
  await again(); assert.equal((await account()).health.signedOut, '');
  await again(); assert.match((await account()).health.signedOut, /expired/);
  rmSync(LOG + '.signedout');
  await again(); assert.equal((await account()).health.signedOut, '');
});

test('phone summary and media kit: saved, shown, removed', async () => {
  assert.equal((await api('/api/ledger/phone', 'PUT', { summary: { v: 1, owed: 5 } })).status, 204);
  assert.equal((await (await api('/api/ledger/phone')).json()).owed, 5);
  assert.equal((await api('/api/ledger/phone', 'PUT', { summary: null })).status, 204);
  assert.equal(await (await api('/api/ledger/phone')).json(), null);
  const slug = 'a'.repeat(20);
  assert.equal((await api('/api/ledger/kit', 'PUT', { kit: { slug, name: 'Jo', secret: 'no' } })).status, 204);
  assert.deepEqual(await (await fetch(`${BASE}/kit/${slug}/data`)).json(), { name: 'Jo' });
  await api('/api/ledger/kit', 'PUT', { kit: null });
  assert.equal((await fetch(`${BASE}/kit/${slug}`)).status, 404);
});

test("deleting a person's data also forgets that they were replied to", async () => {
  const payload = Buffer.from(JSON.stringify({ user_id: '2' })).toString('base64url');
  const sig = createHmac('sha256', 'test-secret').update(payload).digest('base64url');
  const r = await fetch(`${BASE}/data-deletion`, { method: 'POST', body: new URLSearchParams({ signed_request: `${sig}.${payload}` }) });
  assert.equal(r.status, 200);
  await stop();
  const db = new Database(DB, { readonly: true });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM recent_replies WHERE ig_user_id = '2'").get().c, 0); db.close();
});
