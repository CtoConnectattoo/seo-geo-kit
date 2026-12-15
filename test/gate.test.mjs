import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addedLines, auditDelta, bodyText, claimHits, comparePages, decide, deletedFiles, indexation, parseComment, pathFacts, regressed, renderComment } from '../lib/gate.mjs';

const DIFF = `diff --git a/src/a.astro b/src/a.astro
--- a/src/a.astro
+++ b/src/a.astro
@@ -1 +1 @@
-<p>Hola</p>
+<p>Resultados garantizados en 7 días</p>
diff --git a/src/old.astro b/src/old.astro
--- a/src/old.astro
+++ /dev/null
@@ -1 +0,0 @@
-x
diff --git a/seo/reports/x.md b/seo/reports/x.md
--- /dev/null
+++ b/seo/reports/x.md
@@ -0,0 +1 @@
+garantizados 100 €
`;

const okFacts = (over = {}) => ({
  sha: 'abc',
  author: 'CtoConnectattoo',
  buildOk: true,
  validateOk: true,
  paths: pathFacts([{ path: 'src/a.astro', additions: 3 }], []),
  claims: [],
  audit: { newErrors: [], warningsDelta: 0 },
  pages: { added: [], removed: [], changed: ['/a'], textChanged: ['/a'] },
  measurement: 'ok',
  indexation: null,
  weeklyLimits: { newPages: 1, optimizations: 2 },
  ...over,
});
const state = (labels, over = {}) => ({ sha: 'abc', branch: 'seo/2026-12-21', labels, lastCommitAt: '2026-12-21T08:00:00Z', vercel: 'success', ...over });
const opts = (now = '2026-12-23T09:00:00Z') => ({ now, branchPrefix: 'seo/', authors: ['CtoConnectattoo'], limits: { vetoHours: 48 } });

test('diff: líneas añadidas y ficheros borrados', () => {
  const a = addedLines(DIFF);
  assert.deepEqual(a['src/a.astro'], ['<p>Resultados garantizados en 7 días</p>']);
  assert.deepEqual(deletedFiles(DIFF), ['src/old.astro']);
});

test('promesas e importes solo fuera de seo/ y respetando negaciones', () => {
  const claims = [{ pattern: 'garantiza', why: 'promesa de resultados' }];
  const hits = claimHits(addedLines(DIFF), { forbiddenClaims: claims, negationWords: ['no', 'sin'], forbidAmounts: true });
  assert.equal(hits.length, 1);
  assert.match(hits[0], /src\/a\.astro: promesa/);
  assert.equal(claimHits({ 'src/b.astro': ['No garantizamos posiciones'] }, { forbiddenClaims: claims, negationWords: ['no'] }).length, 0);
  assert.equal(claimHits({ 'src/b.astro': ['Desde 49 € al mes'] }, { forbidAmounts: true }).length, 1);
  assert.equal(claimHits({ 'src/b.astro': ['Desde 49 € al mes'] }, { forbidAmounts: false }).length, 0);
});

test('rutas: protegidas, puerta y fuera de seo/', () => {
  const f = pathFacts([{ path: 'seo/config.json', additions: 1 }, { path: 'src/pages/api/x.ts', additions: 2 }, { path: '.github/workflows/seo-gate.yml', additions: 1 }], ['src/pages/api/'], ['src/old.astro']);
  assert.deepEqual(f.protectedHits, ['src/pages/api/x.ts']);
  assert.deepEqual(f.gateHits, ['seo/config.json', '.github/workflows/seo-gate.yml']);
  assert.equal(f.filesOutsideSeo, 2);
  assert.equal(f.onlySeo, false);
  assert.deepEqual(f.deletedFiles, ['src/old.astro']);
});

test('páginas y texto visible', () => {
  const base = { '/': { title: 'A', description: 'd', h1: 'H', text: 'hola' }, '/b': { title: 'B', description: '', h1: '', text: 'x' } };
  const head = { '/': { title: 'A2', description: 'd', h1: 'H', text: 'hola' }, '/c': { title: 'C', description: '', h1: '', text: 'y' } };
  assert.deepEqual(comparePages(base, head), { added: ['/c'], removed: ['/b'], textChanged: [], changed: ['/'] });
  assert.equal(bodyText('<html><body><script>x()</script><p>Hola&nbsp;<b>mundo</b></p></body></html>'), 'Hola mundo');
});

test('auditoría: errores nuevos y avisos', () => {
  assert.deepEqual(auditDelta({ errors: ['a'], warnings: [1] }, { errors: ['a', 'b'], warnings: [1, 2] }), { newErrors: ['b'], warningsDelta: 1 });
  assert.equal(auditDelta(null, { errors: [], warnings: [] }).newErrors.length, 1);
});

test('datos se fusiona en cuanto pasa; datos fuera de seo/ no', () => {
  const datos = okFacts({ paths: pathFacts([{ path: 'seo/reports/x.md', additions: 9 }]), pages: { added: [], removed: [], changed: [], textChanged: [] }, measurement: 'sin-datos' });
  assert.equal(decide(datos, state(['seo:datos'], { vercel: null }), opts()).action, 'merge');
  assert.equal(decide(okFacts(), state(['seo:datos']), opts()).action, 'block');
});

test('técnico: sin texto visible, con medición y Vercel en verde', () => {
  const tec = okFacts({ pages: { added: [], removed: [], changed: ['/a'], textChanged: [] } });
  assert.equal(decide(tec, state(['seo:tecnico']), opts()).action, 'merge');
  assert.equal(decide(tec, state(['seo:tecnico'], { vercel: 'pending' }), opts()).action, 'wait');
  assert.equal(decide(okFacts(), state(['seo:tecnico']), opts()).action, 'block');
  assert.equal(decide({ ...tec, measurement: 'parcial' }, state(['seo:tecnico']), opts()).action, 'block');
});

test('contenido: ventana de veto de 48 h y seo:veto', () => {
  assert.equal(decide(okFacts(), state(['seo:contenido']), opts('2026-12-22T08:00:00Z')).action, 'wait');
  assert.equal(decide(okFacts(), state(['seo:contenido']), opts()).action, 'merge');
  assert.equal(decide(okFacts(), state(['seo:contenido', 'seo:veto']), opts()).action, 'block');
  const lowIdx = okFacts({ pages: { added: ['/n'], removed: [], changed: [], textChanged: [] }, indexation: { share: 0.4, pages: 5 } });
  assert.match(decide(lowIdx, state(['seo:contenido']), opts()).reasons.join(), /indexación/);
});

test('nunca: decisión, sin clase, otra rama, otro commit, otro autor, borrar páginas', () => {
  assert.equal(decide(okFacts(), state(['seo:decision']), opts()).action, 'block');
  assert.equal(decide(okFacts(), state([]), opts()).action, 'block');
  assert.equal(decide(okFacts(), state(['seo:datos', 'seo:contenido']), opts()).action, 'block');
  assert.equal(decide(okFacts(), state(['seo:contenido'], { branch: 'feature/x' }), opts()).action, 'ignore');
  assert.equal(decide(okFacts(), state(['seo:contenido'], { sha: 'zzz' }), opts()).action, 'wait');
  assert.equal(decide(okFacts({ author: 'alguien' }), state(['seo:contenido']), opts()).action, 'block');
  assert.equal(decide(okFacts({ pages: { added: [], removed: ['/x'], changed: [], textChanged: [] } }), state(['seo:contenido']), opts()).action, 'block');
});

test('comentario: lleva los hechos y se vuelven a leer', () => {
  const f = okFacts({ claims: ['x --> y'] });
  const body = renderComment(f, { action: 'merge', cls: 'seo:datos', reasons: ['pasa'] }, { mode: 'sombra', vetoHours: 48 });
  assert.match(body, /Fusionaría ahora/);
  assert.deepEqual(parseComment(body), f);
});

test('indexación de lo nuevo en la ventana', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  const put = (d, rows) => {
    mkdirSync(join(dir, d));
    writeFileSync(join(dir, d, 'inspection.json'), JSON.stringify(rows));
  };
  put('2026-10-01', [{ url: 'a', verdict: 'PASS' }]);
  put('2026-12-14', [{ url: 'a', verdict: 'PASS' }, { url: 'b', verdict: 'PASS' }, { url: 'c', verdict: 'NEUTRAL' }]);
  assert.deepEqual(indexation(dir), { from: '2026-10-01', to: '2026-12-14', pages: 2, indexed: 1, share: 0.5 });
  assert.equal(regressed(0, ['e']), true);
  assert.equal(regressed(1, ['e']), false);
});
