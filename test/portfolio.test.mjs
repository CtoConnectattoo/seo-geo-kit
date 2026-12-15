// Pruebas de lib/portfolio.mjs (vigilancia de cartera, sin red).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest, evaluate, lastRunDate, parseDecisions } from '../lib/portfolio.mjs';

const project = { project: 'demo', apifyBudgetUsd: 6 };
const base = { runDate: '2026-12-14', today: '2026-12-15', run: { found: true, summary: { status: 'ok', problems: [] } }, openSeoPrs: [], monthSpendUsd: 1, resolvedIds: [], report: { decisions: [], invalid: [] } };

test('último lunes', () => {
  assert.equal(lastRunDate('2026-12-15', 1), '2026-12-14');
  assert.equal(lastRunDate('2026-12-14', 1), '2026-12-14');
  assert.equal(lastRunDate('2026-12-20', 1), '2026-12-14');
});

test('semana sana: sin alertas y correo vacío', () => {
  assert.deepEqual(evaluate(project, base), []);
  assert.equal(digest([], { date: '2026-12-15' }), '');
});

test('rutina que no trabajó (p. ej., límite de gasto) es un fallo grave', () => {
  const a = evaluate(project, { ...base, run: { found: false } });
  assert.deepEqual(a.map((x) => [x.level, x.kind]), [['grave', 'sin-ejecucion']]);
});

test('summary antiguo sin status se clasifica por sus fuentes', () => {
  const a = evaluate(project, { ...base, run: { found: true, summary: { sources: { gsc: 'error: no es JSON', apify: 'error: 400' } } } });
  assert.equal(a[0].kind, 'sin-datos');
});

test('PR viejos, varios PR vivos y gasto cerca del tope', () => {
  const openSeoPrs = [
    { number: 1, title: 'a', createdAt: '2026-11-16T07:00:00Z', headRef: 'seo/2026-11-16' },
    { number: 2, title: 'b', createdAt: '2026-12-14T07:00:00Z', headRef: 'seo/2026-12-14' },
  ];
  const kinds = evaluate(project, { ...base, openSeoPrs, monthSpendUsd: 5 }).map((x) => x.kind);
  assert.deepEqual(kinds, ['varios-pr', 'pr-viejo', 'apify-tope']);
});

test('decisiones: se leen del informe, se ignoran las resueltas y se avisa de las ilegibles', () => {
  const md = [
    '## 7. Necesita a una persona',
    '```seo-decision',
    JSON.stringify({ id: 'demo-pymes', pregunta: '¿Página para pymes?', opciones: [{ id: 'a', texto: 'Sí' }, { id: 'b', texto: 'No' }], recomendada: 'b' }),
    '```',
    '```seo-decision',
    JSON.stringify({ id: 'demo-ya', pregunta: 'Ya decidida', opciones: [{ id: 'a', texto: 'Sí' }, { id: 'b', texto: 'No' }] }),
    '```',
    '```seo-decision',
    '{roto',
    '```',
  ].join('\n');
  const report = parseDecisions(md);
  assert.equal(report.decisions.length, 2);
  assert.equal(report.invalid.length, 1);
  const a = evaluate(project, { ...base, report, resolvedIds: ['demo-ya'] });
  assert.deepEqual(a.map((x) => x.kind), ['decision-invalida', 'decision']);
  assert.equal(a[1].decision.id, 'demo-pymes');
  assert.match(digest(a, { date: '2026-12-15' }), /Decisión · demo: ¿Página para pymes\?/);
});

test('puerta: veredicto en sombra, veto en activa y reversiones', async () => {
  const { evaluate, gateSummary } = await import('../lib/portfolio.mjs');
  const body = '<!-- seo-gate {} -->\n### Puerta SEO · modo sombra (no fusiona nada)\n\n✅ **Fusionaría ahora** · clase seo:datos\n- pasa la puerta';
  assert.deepEqual(gateSummary(body), { mode: 'sombra', verdict: 'Fusionaría ahora', reasons: ['pasa la puerta'] });
  const base = { runDate: '2026-12-21', today: '2026-12-22', run: { found: true, summary: { status: 'ok', sources: {} } }, monthSpendUsd: 0 };
  const a = evaluate({ project: 'x' }, { ...base, openSeoPrs: [{ number: 5, title: 't', createdAt: '2026-12-21', gate: gateSummary(body) }], reverts: [{ number: 9, title: 'Revertir: x' }] });
  assert.deepEqual(a.map((x) => x.kind), ['puerta', 'revertido']);
  const activa = { mode: 'activa', verdict: 'Fusionará cuando se cumpla', reasons: ['ventana de veto: faltan 20 h (pon seo:veto para pararlo)'] };
  assert.equal(evaluate({ project: 'x' }, { ...base, openSeoPrs: [{ number: 5, title: 't', createdAt: '2026-12-21', gate: activa }] })[0].kind, 'veto');
});
