// Pruebas de lib/apify.mjs con fetch simulado: ninguna llamada sale a la red ni cuesta dinero.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runActor, MIN_CHARGE_USD } from '../lib/apify.mjs';

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = () => {
    throw new Error('llamada de red no simulada');
  };
});
after(() => {
  globalThis.fetch = realFetch;
});

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

// Responde según la ruta y guarda cada llamada para comprobarla después.
function fakeApi(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method ?? 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), headers: init.headers, body: init.body });
    for (const [re, handler] of routes) if (re.test(`${init.method ?? 'GET'} ${u.pathname}`)) return handler(u, init, calls);
    throw new Error(`ruta no simulada: ${init.method ?? 'GET'} ${u.pathname}`);
  };
  return { calls, fetchImpl };
}
const fast = { sleep: async () => {}, pollPauseMs: 0 };

test('sube a 0,50 $ un tope menor y respeta uno mayor', async () => {
  for (const [given, sent] of [[0.04, MIN_CHARGE_USD], [0, MIN_CHARGE_USD], [undefined, MIN_CHARGE_USD], [2.37, 2.37]]) {
    const api = fakeApi([
      [/^POST \/v2\/acts\//, () => json({ data: { id: 'r1', status: 'SUCCEEDED', defaultDatasetId: 'd1' } })],
      [/^GET \/v2\/datasets\/d1\/items$/, () => json([])],
    ]);
    await runActor('apify/google-search-scraper', {}, given, 'tok', { ...fast, fetchImpl: api.fetchImpl });
    assert.equal(Number(api.calls[0].query.maxTotalChargeUsd), sent, `tope ${given}`);
  }
});

test('lanza asíncrono, espera con long-poll y devuelve los items', async () => {
  let polls = 0;
  const api = fakeApi([
    [/^POST \/v2\/acts\/apify~google-search-scraper\/runs$/, () => json({ data: { id: 'r1', status: 'READY', defaultDatasetId: 'd1' } })],
    [/^GET \/v2\/actor-runs\/r1$/, () => json({ data: { id: 'r1', status: ++polls < 3 ? 'RUNNING' : 'SUCCEEDED', defaultDatasetId: 'd1' } })],
    [/^GET \/v2\/datasets\/d1\/items$/, () => json([{ searchQuery: { term: 'agentes ia' } }])],
  ]);
  const input = { queries: 'agentes ia', maxPagesPerQuery: 1 };
  const items = await runActor('apify/google-search-scraper', input, 1, 'tok', { ...fast, fetchImpl: api.fetchImpl });

  assert.deepEqual(items, [{ searchQuery: { term: 'agentes ia' } }]);
  assert.equal(polls, 3);
  const start = api.calls[0];
  assert.equal(start.method, 'POST');
  assert.ok(!start.path.includes('run-sync'), 'no usa el endpoint síncrono');
  assert.equal(start.query.waitForFinish, '60');
  assert.equal(start.query.timeout, '3600');
  assert.deepEqual(JSON.parse(start.body), input);
  for (const c of api.calls) {
    assert.equal(c.headers.authorization, 'Bearer tok');
    assert.equal(c.query.token, undefined, 'el token nunca va en la URL');
  }
  assert.ok(api.calls.filter((c) => c.path === '/v2/actor-runs/r1').every((c) => c.query.waitForFinish === '60'));
});

test('pagina el dataset hasta la última página', async () => {
  const total = 2345;
  const api = fakeApi([
    [/^POST /, () => json({ data: { id: 'r1', status: 'SUCCEEDED', defaultDatasetId: 'd1' } })],
    [/^GET \/v2\/datasets\/d1\/items$/, (u) => {
      const off = +u.searchParams.get('offset');
      const lim = +u.searchParams.get('limit');
      return json(Array.from({ length: Math.max(0, Math.min(lim, total - off)) }, (_, i) => ({ i: off + i })));
    }],
  ]);
  const items = await runActor('a/b', {}, 1, 'tok', { ...fast, fetchImpl: api.fetchImpl });
  assert.equal(items.length, total);
  assert.equal(items.at(-1).i, total - 1);
  assert.equal(api.calls.filter((c) => c.path.includes('/datasets/')).length, 3);
});

test('falla con el estado si la ejecución no termina bien', async () => {
  for (const status of ['FAILED', 'ABORTED', 'TIMED-OUT']) {
    const api = fakeApi([[/^POST /, () => json({ data: { id: 'r9', status, statusMessage: 'algo pasó', defaultDatasetId: 'd' } })]]);
    await assert.rejects(runActor('a/b', {}, 1, 'tok', { ...fast, fetchImpl: api.fetchImpl }), new RegExp(`r9 terminó en ${status}`));
    assert.equal(api.calls.length, 1, 'no lee el dataset');
  }
});

test('propaga el error HTTP de Apify sin exponer el token', async () => {
  const api = fakeApi([[/^POST /, () => json({ error: { type: 'invalid-input', message: 'maxTotalChargeUsd too low' } }, 400)]]);
  await assert.rejects(runActor('a/b', {}, 1, 'secreto-123', { ...fast, fetchImpl: api.fetchImpl }), (e) => {
    assert.match(e.message, /^a\/b: 400 .*too low/);
    assert.ok(!e.message.includes('secreto-123'));
    return true;
  });
});

test('aborta la ejecución si se pasa del tiempo de espera', async () => {
  let t = 0;
  const api = fakeApi([
    [/^POST \/v2\/acts\//, () => json({ data: { id: 'r2', status: 'RUNNING', defaultDatasetId: 'd' } })],
    [/^GET \/v2\/actor-runs\/r2$/, () => json({ data: { id: 'r2', status: 'RUNNING' } })],
    [/^POST \/v2\/actor-runs\/r2\/abort$/, () => json({ data: { id: 'r2', status: 'ABORTING' } })],
  ]);
  await assert.rejects(
    runActor('a/b', {}, 1, 'tok', { ...fast, fetchImpl: api.fetchImpl, waitMs: 1000, now: () => (t += 400) }),
    /sin terminar a tiempo \(ejecución r2 abortada/,
  );
  assert.equal(api.calls.at(-1).path, '/v2/actor-runs/r2/abort');
});

test('respeta la hora límite del proceso y avisa de cada estado con su gasto', async () => {
  let t = 0;
  const seen = [];
  const api = fakeApi([
    [/^POST \/v2\/acts\//, () => json({ data: { id: 'r3', status: 'RUNNING', defaultDatasetId: 'd', usageTotalUsd: 0.01 } })],
    [/^GET \/v2\/actor-runs\/r3$/, () => json({ data: { id: 'r3', status: 'RUNNING', usageTotalUsd: 0.05 } })],
    [/^POST \/v2\/actor-runs\/r3\/abort$/, () => json({ data: { id: 'r3', status: 'ABORTED', usageTotalUsd: 0.06 } })],
  ]);
  await assert.rejects(
    runActor('a/b', {}, 1, 'tok', { ...fast, fetchImpl: api.fetchImpl, deadline: 2000, now: () => (t += 500), onRun: (r) => seen.push([r.status, r.usageTotalUsd]) }),
    /abortada/,
  );
  assert.deepEqual(seen[0], ['RUNNING', 0.01]);
  assert.deepEqual(seen.at(-1), ['ABORTED', 0.06]);
  assert.ok(api.calls.filter((c) => c.path === '/v2/actor-runs/r3').length < 5, 'no espera más allá de la hora límite');
});
