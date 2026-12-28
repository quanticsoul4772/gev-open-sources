import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanPaths } from '../src/scan-secrets.js';

const SCRIPT = fileURLToPath(new URL('../src/scan-secrets.js', import.meta.url));

// Fake credentials, assembled at run time so no scanner reads a secret here.
const GITHUB_TOKEN = ['ghp', 'x'.repeat(36)].join('_');
const PARAM_KEY = ['a1b2c3', 'd4e5f6'].join('');

/** A temporary directory removed when the test ends. */
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-secrets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Write JSON at `dir/...segments`, creating the folders. */
const writeJson = (dir, segments, value) => {
  const file = path.join(dir, ...segments);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
  return file;
};

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

test('scanPaths finds a credential planted deep in a directory tree', (t) => {
  const dir = tmp(t);
  writeJson(dir, ['clean.json'], { access: { url: 'https://ok.example/feed.json' } });
  const file = writeJson(dir, ['dist', 'by-country', 'no', 'entries.json'], {
    entries: [{ id: 'x', access: { url: `https://api.example/v1/feed?format=json&api_key=${PARAM_KEY}` } }],
  });

  assert.deepEqual(scanPaths([dir]), [
    { file, path: '$.entries[0].access.url', reason: 'URL carries a credential' },
  ]);
});

test('scanPaths finds both kinds of credential and a disallowed request header', (t) => {
  const dir = tmp(t);
  const file = writeJson(dir, ['entries.json'], {
    entries: [
      { id: 'a', access: { url: `https://api.example/v1/feed?apiKey=${PARAM_KEY}` } },
      { id: 'b', note: `deploy with ${GITHUB_TOKEN} today` },
      { id: 'c', access: { url: 'https://ok.example/feed.json', headers: { 'X-Api-Key': 'plain-value' } } },
    ],
  });

  assert.deepEqual(scanPaths([dir]), [
    { file, path: '$.entries[0].access.url', reason: 'URL carries a credential' },
    { file, path: '$.entries[1].note', reason: 'token-format value' },
    { file, path: '$.entries[2].access.headers', reason: 'request header may carry a credential' },
  ]);
});

test('scanPaths takes single files, ignores non-JSON, and scans every target', (t) => {
  const dir = tmp(t);
  const one = writeJson(dir, ['one', 'a.json'], { url: `https://api.example/d?token=${PARAM_KEY}` });
  const two = writeJson(dir, ['two', 'b.json'], { note: GITHUB_TOKEN });
  const ignored = path.join(dir, 'one', 'a.json.bak');
  fs.writeFileSync(ignored, JSON.stringify({ note: GITHUB_TOKEN }));
  fs.writeFileSync(path.join(dir, 'one', 'notes.txt'), GITHUB_TOKEN);

  assert.deepEqual(scanPaths([one]), [{ file: one, path: '$.url', reason: 'URL carries a credential' }]);
  assert.deepEqual(scanPaths([path.join(dir, 'one')]), [
    { file: one, path: '$.url', reason: 'URL carries a credential' },
  ]);
  assert.deepEqual(scanPaths([one, two]), [
    { file: one, path: '$.url', reason: 'URL carries a credential' },
    { file: two, path: '$.note', reason: 'token-format value' },
  ]);
});

test('scanPaths reports nothing for clean input', (t) => {
  const dir = tmp(t);
  writeJson(dir, ['a', 'entries.json'], {
    entries: [
      {
        id: 'bikes',
        access: {
          url: 'https://bikes.example/station_status.json?format=json',
          related: { station_information: 'https://bikes.example/station_information.json' },
          headers: { 'ET-Client-Name': 'gods-eye-view' },
        },
        licence: { url: 'https://bikes.example/licence' },
      },
    ],
  });

  assert.deepEqual(scanPaths([dir]), []);
});

test('command line: findings exit 1 and name file and path without the value', (t) => {
  const dir = tmp(t);
  const file = writeJson(dir, ['deep', 'entries.json'], { entries: [{ note: GITHUB_TOKEN }] });

  const { status, stdout, stderr } = run(dir);
  assert.equal(status, 1);
  assert.ok(stderr.includes(file), stderr);
  assert.ok(stderr.includes('$.entries[0].note'), stderr);
  assert.ok(stderr.includes('token-format value'), stderr);
  assert.equal(stdout.includes(GITHUB_TOKEN), false);
  assert.equal(stderr.includes(GITHUB_TOKEN), false);
  assert.ok(stdout.includes('scan-secrets: 1 finding(s)'), stdout);
});

test('command line: clean input exits 0 and reports 0 finding(s)', (t) => {
  const dir = tmp(t);
  writeJson(dir, ['entries.json'], { access: { url: 'https://ok.example/feed.json' } });

  const { status, stdout } = run(dir);
  assert.equal(status, 0);
  assert.ok(stdout.includes('scan-secrets: 0 finding(s)'), stdout);
});

test('command line: no arguments is a usage error', () => {
  const { status, stderr } = run();
  assert.notEqual(status, 0);
  assert.ok(stderr.includes('usage: node src/scan-secrets.js <dir|file>...'), stderr);
});

test('command line: malformed JSON fails the gate', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'broken.json'), '{"entries": [');

  const { status } = run(dir);
  assert.notEqual(status, 0);
});
