#!/usr/bin/env node
// Vigilancia de la cartera: para cada proyecto de portfolio.json comprueba en
// GitHub si la rutina de esta semana trabajó y midió, qué PR del agente siguen
// abiertos, el gasto de Apify y las decisiones pendientes de sus informes.
// Necesita `gh` con acceso a los repos; APIFY_TOKEN es opcional (gasto de la cuenta).
//
// Uso: node bin/portfolio.mjs [--date AAAA-MM-DD] [--json]
//   --date      día de referencia (por defecto, hoy en Madrid)
//   --json      salida en JSON (alertas y hechos) en vez del texto del correo
// Sale con 0 siempre que pueda leer la cartera; el texto vacío significa «nada que contar».
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KIT_ROOT } from '../lib/config.mjs';
import { daysBetween, digest, evaluate, gateSummary, lastRunDate, parseDecisions } from '../lib/portfolio.mjs';

const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
const today = opt('date') ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
const portfolio = JSON.parse(readFileSync(join(KIT_ROOT, 'portfolio.json'), 'utf8'));

const gh = (path) => {
  try {
    return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch {
    return null;
  }
};
const file = (repo, path, ref) => {
  const r = gh(`repos/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`);
  return r?.content ? Buffer.from(r.content, 'base64').toString('utf8') : null;
};

async function apifyAccount() {
  if (!process.env.APIFY_TOKEN) return null;
  try {
    const res = await fetch('https://api.apify.com/v2/users/me/limits', { headers: { authorization: `Bearer ${process.env.APIFY_TOKEN}` } });
    if (!res.ok) return { error: res.status };
    const { data } = await res.json();
    return { usedUsd: data?.current?.monthlyUsageUsd ?? null, limitUsd: data?.limits?.maxMonthlyUsageUsd ?? null };
  } catch (e) {
    return { error: String(e.message).slice(0, 100) };
  }
}

const results = [];
for (const p of portfolio.projects) {
  const runDate = lastRunDate(today, p.weekday ?? 1);
  const prs = gh(`repos/${p.repo}/pulls?state=all&per_page=50`) ?? [];
  const prefix = 'seo/';
  const openSeoPrs = prs
    .filter((x) => x.state === 'open' && x.head?.ref?.startsWith(prefix))
    .map((x) => ({ number: x.number, title: x.title, createdAt: x.created_at, headRef: x.head.ref }));
  // Lo que dice la puerta (comentario fijo de bin/gate.mjs) en cada PR vivo.
  for (const pr of openSeoPrs) {
    const c = (gh(`repos/${p.repo}/issues/${pr.number}/comments?per_page=100`) ?? []).find((x) => x.body?.includes('<!-- seo-gate '));
    if (c) pr.gate = gateSummary(c.body);
  }
  // Reversiones automáticas de la última semana.
  const reverts = prs
    .filter((x) => x.head?.ref?.startsWith('seo-revert/') && daysBetween(x.created_at.slice(0, 10), today) <= 7)
    .map((x) => ({ number: x.number, title: x.title }));
  // La semana cuenta como trabajada si hay un PR de esa fecha o, si se actualizó el PR vivo, sus datos.
  const weekPr = prs.find((x) => x.head?.ref === `${prefix}${runDate}`);
  const refs = [weekPr?.head?.ref, ...openSeoPrs.map((x) => x.headRef), p.base].filter(Boolean);
  let summary = null;
  let report = null;
  for (const ref of refs) {
    summary ??= JSON.parse(file(p.repo, `seo/history/${runDate}/summary.json`, ref) ?? 'null');
    report ??= file(p.repo, `seo/reports/${runDate}.md`, ref);
  }
  const resolved = JSON.parse(file(p.repo, 'seo/decisions.json', p.base) ?? '{"decisions":[]}');
  // Gasto del mes: summary.json de main más el de esta semana si aún no está fusionado.
  const month = today.slice(0, 7);
  const histDirs = (gh(`repos/${p.repo}/contents/seo/history?ref=${p.base}`) ?? []).map((x) => x.name).filter((n) => n.startsWith(month));
  let monthSpendUsd = 0;
  for (const d of new Set([...histDirs, runDate].filter((n) => n.startsWith(month)))) {
    const s = d === runDate ? summary : JSON.parse(file(p.repo, `seo/history/${d}/summary.json`, p.base) ?? 'null');
    monthSpendUsd += s?.estimatedCostUsd ?? 0;
  }
  const facts = {
    runDate,
    today,
    run: { found: Boolean(weekPr || summary || report), pr: weekPr?.number, summary },
    openSeoPrs,
    reverts,
    monthSpendUsd,
    resolvedIds: (resolved.decisions ?? []).map((d) => d.id),
    report: parseDecisions(report ?? ''),
  };
  // El día de la rutina, antes de su hora, la semana aún no cuenta.
  if (runDate === today) facts.run.found = true;
  results.push({ project: p.project, line: p.line, repo: p.repo, facts, alerts: evaluate(p, facts, portfolio) });
}

const extra = [];
const account = await apifyAccount();
if (account?.error) extra.push({ project: 'cartera', level: 'aviso', kind: 'apify-api', text: `No se pudo leer el gasto de la cuenta de Apify (${account.error}).` });
else if (account?.usedUsd != null) {
  const limit = account.limitUsd ?? portfolio.apifyAccountLimitUsd;
  if (account.usedUsd >= limit * portfolio.alertAtShare)
    extra.push({ project: 'cartera', level: 'aviso', kind: 'apify-cuenta', text: `Apify: ${account.usedUsd.toFixed(2)} $ de ${limit} $ este mes en la cuenta.` });
}

const alerts = results.flatMap((r) => r.alerts);
if (argv.includes('--json')) console.log(JSON.stringify({ date: today, account, results, extra }, null, 2));
else process.stdout.write(digest(alerts, { date: today, extra }));
