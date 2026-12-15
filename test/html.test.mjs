import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attrs } from '../lib/html.mjs';

test('href normal con comillas dobles, simples y sin comillas', () => {
  assert.equal(attrs(' href="/precios" class="x"').href, '/precios');
  assert.equal(attrs(" href='/precios'").href, '/precios');
  assert.equal(attrs(' href=/precios').href, '/precios');
});

test('entidades se decodifican en valores normales', () => {
  assert.equal(attrs(' href="/a?x=1&amp;y=2"').href, '/a?x=1&y=2');
});

test('href con comillas escapadas se conserva tal cual para señalarlo', () => {
  const v = attrs(' href=\\"/precios\\" class=\\"btn\\"').href;
  assert.equal(v, '\\"/precios\\"');
  assert.match(v, /["\\]/);
});

test('parsePage devuelve el enlace mal escapado para que la auditoría lo señale', async () => {
  const { parsePage } = await import('../lib/html.mjs');
  const html = '<html lang="es"><body><main><a href="/ok">a</a><a href=\\"/roto\\">b</a></main></body></html>';
  const hrefs = parsePage(html, { mainSelector: 'main' }).hrefs;
  assert.ok(hrefs.includes('/ok'));
  assert.ok(hrefs.some((h) => /["\\]/.test(h)));
});
