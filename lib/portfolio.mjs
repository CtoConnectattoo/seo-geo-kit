// Lógica pura de la vigilancia de cartera (sin red): fechas, decisiones y alertas.
// La E/S (GitHub, Apify) está en bin/portfolio.mjs.
import { runStatus } from './status.mjs';

// Fecha AAAA-MM-DD del último día `weekday` (0 = domingo … 1 = lunes) en o antes de `today`.
export function lastRunDate(today, weekday) {
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - weekday + 7) % 7));
  return d.toISOString().slice(0, 10);
}

export const daysBetween = (from, to) => Math.floor((Date.parse(to) - Date.parse(from)) / 864e5);

// Decisiones que el agente deja en su informe, una por bloque ```seo-decision {json}```.
export function parseDecisions(markdown = '') {
  const decisions = [];
  const invalid = [];
  for (const m of markdown.matchAll(/```seo-decision\s*\n([\s\S]*?)```/g)) {
    try {
      const d = JSON.parse(m[1]);
      const ok =
        typeof d.id === 'string' &&
        typeof d.pregunta === 'string' &&
        Array.isArray(d.opciones) &&
        d.opciones.length >= 2 &&
        d.opciones.every((o) => o && typeof o.id === 'string' && typeof o.texto === 'string');
      if (ok) decisions.push(d);
      else invalid.push(m[1].slice(0, 120));
    } catch {
      invalid.push(m[1].slice(0, 120));
    }
  }
  return { decisions, invalid };
}

// Resumen del comentario fijo de la puerta: modo, veredicto y motivos.
export function gateSummary(body = '') {
  const mode = /modo sombra/.test(body) ? 'sombra' : 'activa';
  const verdict = body.match(/\*\*([^*]+)\*\*/)?.[1] ?? '';
  const reasons = [...body.matchAll(/^- (.+)$/gm)].map((m) => m[1]);
  return { mode, verdict, reasons };
}

// Alertas de un proyecto a partir de los hechos que reúne bin/portfolio.mjs.
// facts: { runDate, today, run: { found, pr?, summary? }, openSeoPrs: [{ number, title, createdAt, headRef }],
//          monthSpendUsd, resolvedIds: string[], report: { decisions, invalid } }
export function evaluate(project, facts, { stalePrDays = 7, alertAtShare = 0.8 } = {}) {
  const alerts = [];
  const add = (level, kind, text, extra = {}) => alerts.push({ project: project.project, level, kind, text, ...extra });
  const { run = {}, openSeoPrs = [], report = { decisions: [], invalid: [] } } = facts;

  if (!run.found) {
    add('grave', 'sin-ejecucion', `No hay rama, PR ni datos de la semana del ${facts.runDate}: la rutina no llegó a trabajar (límite de gasto, fallo del entorno o rutina pausada).`);
  } else if (!run.summary) {
    add('grave', 'sin-summary', `La ejecución del ${facts.runDate} no dejó seo/history/${facts.runDate}/summary.json: no midió.`);
  } else {
    // Los summary.json anteriores a la fase 1 no traen status: se calcula de sources.
    const s = run.summary.status ? run.summary : { ...run.summary, ...runStatus(run.summary.sources, { dryRun: run.summary.dryRun }) };
    const problems = (s.problems ?? []).map((p) => `${p.source}: ${p.kind} (${String(p.detail).split('\n')[0].slice(0, 120)})`).join('; ');
    if (s.status === 'sin-datos') add('grave', 'sin-datos', `Sin datos de ninguna fuente. ${problems}`);
    else if (s.status === 'parcial') add('aviso', 'parcial', `Medición parcial. ${problems}`);
  }

  if (openSeoPrs.length > 1)
    add('aviso', 'varios-pr', `${openSeoPrs.length} PR del agente abiertos (${openSeoPrs.map((p) => `#${p.number}`).join(', ')}); debería haber uno vivo.`);
  for (const pr of openSeoPrs) {
    const age = daysBetween(pr.createdAt.slice(0, 10), facts.today);
    if (age > stalePrDays) add('aviso', 'pr-viejo', `PR #${pr.number} lleva ${age} días abierto: ${pr.title}`, { pr: pr.number, ageDays: age });
  }

  for (const pr of openSeoPrs.filter((p) => p.gate)) {
    const { mode, verdict, reasons } = pr.gate;
    const veto = reasons.find((r) => r.startsWith('ventana de veto'));
    if (veto && mode === 'activa') add('decision', 'veto', `PR #${pr.number} (${pr.title}) se publica solo: ${veto}`, { pr: pr.number });
    else add('aviso', 'puerta', `PR #${pr.number} · puerta ${mode}: ${verdict.toLowerCase()}${reasons[0] ? ` (${reasons[0]})` : ''}`, { pr: pr.number });
  }
  for (const r of facts.reverts ?? []) add('grave', 'revertido', `La puerta revirtió un cambio que rompía la web en vivo: #${r.number} ${r.title}`, { pr: r.number });

  const budget = project.apifyBudgetUsd ?? 6;
  if (facts.monthSpendUsd >= budget * alertAtShare)
    add('aviso', 'apify-tope', `Apify: ${facts.monthSpendUsd.toFixed(2)} $ de ${budget} $ este mes.`);

  for (const raw of report.invalid) add('aviso', 'decision-invalida', `Bloque seo-decision ilegible en el informe: ${raw}`);
  const resolved = new Set(facts.resolvedIds ?? []);
  const pending = report.decisions.filter((d) => !resolved.has(d.id));
  for (const d of pending) add('decision', 'decision', d.pregunta, { decision: d });
  return alerts;
}

const ORDER = { grave: 0, aviso: 1, decision: 2 };

// Texto del correo semanal (Markdown sencillo). Vacío si no hay nada que contar.
export function digest(alerts, { date, extra = [] } = {}) {
  const all = [...alerts, ...extra].sort((a, b) => ORDER[a.level] - ORDER[b.level]);
  if (!all.length) return '';
  const label = { grave: 'Fallo', aviso: 'Aviso', decision: 'Decisión' };
  const lines = [`SEO · ${all.length} cosas para ti (${date})`, ''];
  for (const a of all) lines.push(`- ${label[a.level]} · ${a.project}: ${a.text}`);
  return lines.join('\n') + '\n';
}
