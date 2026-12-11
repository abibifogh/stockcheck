import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import worker from '../src/index.js';
import { BASE_HEADERS, DATA_CSP, FILE_CSP, INLINE_SCRIPTS, pageCsp, secure } from '../src/lib/security-headers.js';

/**
 * What every answer tells the browser about how far to trust it.
 *
 * A header that is missing breaks nothing, which is why none of these were
 * there. So each is checked here: on what the Worker answers, in the file
 * that covers what it does not, and in the page itself, which has to keep to
 * the rules it is sent with or stop working.
 */

const PUBLIC = new URL('../public/', import.meta.url).pathname;
const files = (dir, ends) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return name === 'vendor' ? [] : files(path, ends);
  return ends.some((e) => name.endsWith(e)) ? [path] : [];
});

/** public/_headers, as { '/*': { Header: value } }. */
function headersFile() {
  const out = {};
  let rule = null;
  for (const line of readFileSync(join(PUBLIC, '_headers'), 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { rule = line.trim(); out[rule] = {}; continue; }
    const at = line.indexOf(':');
    out[rule][line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

const env = () => ({
  SESSION_SECRET: 'x'.repeat(40),
  DB: { prepare: () => ({ bind() { return this; }, first: async () => null, all: async () => ({ results: [] }), run: async () => ({}) }) },
  ASSETS: { fetch: async () => new Response('<!doctype html><title>Breakfast</title>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) },
});
const get = (path) => worker.fetch(new Request(`https://breakfast.example.test${path}`), env(), { waitUntil() {} });

test('the file for what is served without the Worker says the same as the Worker', () => {
  const all = headersFile()['/*'];
  assert.ok(all, 'public/_headers has a rule for every path');
  for (const [name, value] of Object.entries(BASE_HEADERS)) assert.equal(all[name], value, name);
  assert.equal(all['Content-Security-Policy'], pageCsp());
});

test('the script written in the page is exactly the one the rules let through', () => {
  const found = new Set();
  for (const file of files(PUBLIC, ['.html'])) {
    const html = readFileSync(file, 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]+>/i, `${file}: a script written in a page has no attributes, so its fingerprint is of its text alone`);
    for (const [, text] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) found.add(`'sha256-${createHash('sha256').update(text).digest('base64')}'`);
    // A handler written on a tag would simply not run.
    assert.doesNotMatch(html, /\son(click|load|error|change|submit|input)\s*=/i, `${file} has a handler written on a tag`);
    assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i, `${file} asks another site for a script`);
  }
  assert.deepEqual([...found].sort(), [...INLINE_SCRIPTS].sort(),
    'the script in index.html changed: put its new fingerprint in INLINE_SCRIPTS (src/lib/security-headers.js) and in public/_headers, or it will not run');
});

test('the app asks no other site for anything', () => {
  // Addresses in words (a link to press, an example) are fine; nothing may be fetched from one.
  const allowed = new Set(['wa.me', 'www.w3.org', 'yourcompany.odoo.com', 'breakfast.niceoperation.com']);
  for (const file of files(PUBLIC, ['.js', '.html', '.css'])) {
    for (const [, host] of readFileSync(file, 'utf8').matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) {
      assert.ok(allowed.has(host.toLowerCase()), `${file} names ${host}: the page rules would refuse it. Keep the file here (public/vendor), or add the site to the rules and to this list on purpose.`);
    }
  }
});

test('data can never be run or shown as a page, right or wrong', async () => {
  for (const path of ['/api/auth/me', '/api/no-such-thing']) {
    const res = await get(path); // eslint-disable-line no-await-in-loop
    assert.match(res.headers.get('Content-Type'), /application\/json/, path);
    assert.equal(res.headers.get('Content-Security-Policy'), DATA_CSP, path);
    for (const [name, value] of Object.entries(BASE_HEADERS)) assert.equal(res.headers.get(name), value, `${path} ${name}`);
  }
});

test('a page handed out by the Worker carries the page rules, and what an answer says for itself is kept', async () => {
  const page = await get('/anything');
  assert.equal(page.headers.get('Content-Security-Policy'), pageCsp());
  assert.equal(page.headers.get('X-Frame-Options'), 'SAMEORIGIN');
  // The hub's "could not sign you in" page keeps its own, stricter, word on referrers.
  const sso = await get('/sso');
  assert.equal(sso.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(sso.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(sso.headers.get('Content-Security-Policy'), FILE_CSP);
  const own = secure(new Response('x', { headers: { 'Content-Security-Policy': "default-src 'none'" } }));
  assert.equal(own.headers.get('Content-Security-Policy'), "default-src 'none'");
});

test('the rules: scripts from this site only, no framing by others, nothing sent elsewhere', () => {
  const csp = pageCsp();
  const scripts = /script-src ([^;]+)/.exec(csp)[1].split(' ');
  assert.ok(scripts.every((s) => s === "'self'" || /^'sha256-[A-Za-z0-9+/=]+'$/.test(s)), scripts.join(' '));
  assert.doesNotMatch(csp, /unsafe-eval|https?:/);
  assert.match(csp, /connect-src 'self'(;|$)/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /form-action 'self'/);
});

test('the Worker still answers the clock', () => {
  assert.equal(typeof worker.fetch, 'function');
  assert.equal(typeof worker.scheduled, 'function');
});
