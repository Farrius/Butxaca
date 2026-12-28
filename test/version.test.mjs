import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { APP_VERSION } from '../src/renderer/data/env.js';

const read = (f) => readFileSync(new URL(`../src/renderer/${f}`, import.meta.url), 'utf8');

test('sw.js and env.js carry the same version', () => {
  assert.equal(read('sw.js').match(/VERSION = '(.+?)'/)[1], `butxaca-v${APP_VERSION}`);
});

test('every script is preloaded by the page and cached for offline use', () => {
  const files = ['app.js', ...readdirSync(new URL('../src/renderer/data/', import.meta.url)).map((f) => `data/${f}`)];
  for (const f of files) {
    assert.ok(read('index.html').includes(`<link rel="modulepreload" href="${f}" />`), `${f} is not preloaded`);
    assert.ok(read('sw.js').includes(`'./${f}'`), `${f} is not cached`);
  }
});
