// Lógica pura de la puerta (sin red ni git): hechos de un PR del agente y
// decisión de fusionar. La E/S (builds, auditorías, GitHub) está en bin/gate.mjs.
//
// Dos pasos:
//   facts   → lo que se mide una vez por commit (rutas, diff, páginas, auditoría, medición)
//   decide  → con la clase (etiqueta), el estado de Vercel, el veto y la hora, qué hacer
// Así un cambio de etiqueta o el paso del tiempo no obligan a recompilar.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { decode, parsePage } from './html.mjs';

export const CLASSES = ['seo:datos', 'seo:tecnico', 'seo:contenido', 'seo:decision'];
export const VETO = 'seo:veto';
export const MARKER = 'seo-gate';
export const DEFAULT_LIMITS = { maxFiles: 15, maxAddedLines: 600, vetoHours: 48, minIndexedShare: 0.6, indexWindowDays: 45 };
const cap = (list, n = 20) => list.slice(0, n);

// ---------- Páginas compiladas ----------
export const pageKey = (path) => {
  const p = decodeURI(path.split(/[?#]/)[0] || '/').replace(/\/index\.html$|\.html$/, '').replace(/\/+$/, '');
  return p || '/';
};

export function bodyText(html) {
  const body = html.split(/<body\b[^>]*>/i)[1]?.split(/<\/body>/i)[0] ?? html;
  return decode(body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>|<template[\s\S]*?<\/template>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

// url → { title, description, h1, text } de un directorio de build (como audit --source build).
export function buildPages(outDir, audit = {}) {
  const pages = {};
  if (!outDir || !existsSync(outDir)) return pages;
  (function walk(dir) {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (f.endsWith('.html') && !f.startsWith('_')) {
        const html = readFileSync(p, 'utf8');
        const pg = parsePage(html, audit);
        pages[pageKey('/' + p.slice(outDir.length + 1))] = { title: pg.title, description: pg.description, h1: pg.h1s[0] ?? '', text: bodyText(html) };
      }
    }
  })(outDir);
  return pages;
}

export function comparePages(base, head) {
  const added = Object.keys(head).filter((u) => !base[u]);
  const removed = Object.keys(base).filter((u) => !head[u]);
  const common = Object.keys(head).filter((u) => base[u]);
  const textChanged = common.filter((u) => base[u].text !== head[u].text);
  const changed = common.filter((u) => ['title', 'description', 'h1', 'text'].some((k) => base[u][k] !== head[u][k]));
  return { added, removed, textChanged, changed };
}

// ---------- Diff ----------
// Líneas añadidas por fichero a partir de un diff unificado (gh pr diff).
export function addedLines(diff = '') {
  const out = {};
  let file = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '');
    else if (line.startsWith('--- ') || line.startsWith('diff --git')) continue;
    else if (file && file !== '/dev/null' && line.startsWith('+')) (out[file] ??= []).push(line.slice(1));
  }
  return out;
}

// Ficheros que el diff borra («+++ /dev/null»).
export function deletedFiles(diff = '') {
  const out = [];
  let from = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ')) from = line.slice(4).replace(/^a\//, '');
    else if (line.startsWith('+++ /dev/null') && from) out.push(from);
  }
  return out;
}

const underSeo = (f) => f.startsWith('seo/');
const matchesPath = (file, p) => (p.endsWith('/') ? file.startsWith(p) : file === p || file.startsWith(p + '/'));

export function pathFacts(files, protectedPaths = [], deleted = []) {
  const paths = files.map((f) => f.path);
  const outside = files.filter((f) => !underSeo(f.path));
  return {
    onlySeo: outside.length === 0,
    protectedHits: cap(paths.filter((f) => protectedPaths.some((p) => matchesPath(f, p)))),
    // El agente nunca puede tocar la propia puerta ni su configuración.
    gateHits: cap(paths.filter((f) => f.startsWith('.github/') || f === 'seo/config.json' || f === 'seo/decisions.json')),
    filesOutsideSeo: outside.length,
    addedOutsideSeo: outside.reduce((n, f) => n + (f.additions ?? 0), 0),
    deletedFiles: cap(deleted.filter((f) => !underSeo(f))),
  };
}

const AMOUNT = /\d[\d.,]*\s?(€|eur\b|euros?\b)|[€$]\s?\d/i;
export function claimHits(added, { forbiddenClaims = [], negationWords = [], forbidAmounts = false } = {}) {
  const forbidden = forbiddenClaims.map((f) => ({ re: new RegExp(f.pattern, 'i'), why: f.why }));
  const negation = negationWords.length ? new RegExp(`(^|[^\\p{L}])(${negationWords.join('|')})(?=$|[^\\p{L}])`, 'iu') : null;
  const hits = [];
  for (const [file, lines] of Object.entries(added)) {
    if (underSeo(file)) continue;
    for (const raw of lines) {
      const line = decode(raw.replace(/<[^>]+>/g, ' '));
      for (const f of forbidden) if (f.re.test(line) && !negation?.test(line)) hits.push(`${file}: ${f.why} «${line.trim().slice(0, 80)}»`);
      if (forbidAmounts && AMOUNT.test(line)) hits.push(`${file}: importe «${line.trim().slice(0, 80)}»`);
    }
  }
  return cap(hits);
}

// Errores nuevos (que no estaban en la base) y diferencia de avisos.
export function auditDelta(base, head) {
  if (!base || !head) return { newErrors: ['auditoría no disponible'], warningsDelta: 0 };
  const before = new Set(base.errors);
  return { newErrors: cap(head.errors.filter((e) => !before.has(e))), warningsDelta: head.warnings.length - base.warnings.length };
}

// Indexación de lo publicado en la ventana: URLs inspeccionadas hoy que no estaban hace `days`.
export function indexation(historyDir, days = DEFAULT_LIMITS.indexWindowDays) {
  if (!historyDir || !existsSync(historyDir)) return null;
  const dirs = readdirSync(historyDir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && existsSync(join(historyDir, d, 'inspection.json'))).sort();
  if (dirs.length < 2) return null;
  const last = dirs.at(-1);
  const limit = new Date(Date.parse(last) - days * 864e5).toISOString().slice(0, 10);
  const old = [...dirs].reverse().find((d) => d <= limit);
  if (!old) return null;
  const read = (d) => JSON.parse(readFileSync(join(historyDir, d, 'inspection.json'), 'utf8')).filter((r) => r.url && !r.error);
  const before = new Set(read(old).map((r) => r.url));
  const fresh = read(last).filter((r) => !before.has(r.url));
  if (!fresh.length) return null;
  const indexed = fresh.filter((r) => r.verdict === 'PASS').length;
  return { from: old, to: last, pages: fresh.length, indexed, share: +(indexed / fresh.length).toFixed(2) };
}

export function latestSummary(historyDir) {
  if (!historyDir || !existsSync(historyDir)) return null;
  const d = readdirSync(historyDir).filter((d) => existsSync(join(historyDir, d, 'summary.json'))).sort().at(-1);
  return d ? { date: d, ...JSON.parse(readFileSync(join(historyDir, d, 'summary.json'), 'utf8')) } : null;
}

// ---------- Decisión ----------
// facts: lo de arriba más { sha, branch, author, buildOk, validateOk, measurement, indexation, pages }
// state: { sha, labels[], lastCommitAt, vercel: 'success'|'pending'|'failure'|null }
// opts:  { now, branchPrefix, authors[], weeklyLimits, limits }
export function decide(facts, state, opts) {
  const L = { ...DEFAULT_LIMITS, ...opts.limits };
  const W = opts.weeklyLimits ?? { newPages: 1, optimizations: 2 };
  const no = [];
  const wait = [];
  const classes = state.labels.filter((l) => CLASSES.includes(l));
  const cls = classes.length === 1 ? classes[0] : null;

  if (!state.branch?.startsWith(opts.branchPrefix ?? 'seo/')) return { action: 'ignore', cls, reasons: ['no es una rama del agente'] };
  if (!facts || facts.sha !== state.sha) return { action: 'wait', cls, reasons: ['la puerta aún no ha evaluado el último commit'] };
  if (!cls) no.push(classes.length ? `varias etiquetas de clase (${classes.join(', ')})` : 'sin etiqueta de clase');
  if (cls === 'seo:decision') no.push('seo:decision: la decide una persona, nunca se fusiona sola');
  if (state.labels.includes(VETO)) no.push('vetado (seo:veto)');
  if (!(opts.authors ?? []).includes(facts.author)) no.push(`autor ${facts.author} no es la cuenta de las rutinas`);

  const P = facts.paths;
  if (P.gateHits.length) no.push(`toca la puerta o su configuración: ${P.gateHits.join(', ')}`);
  if (P.protectedHits.length) no.push(`rutas protegidas: ${P.protectedHits.join(', ')}`);
  if (P.deletedFiles.length) no.push(`borra ficheros: ${P.deletedFiles.join(', ')}`);
  if (P.filesOutsideSeo > L.maxFiles) no.push(`${P.filesOutsideSeo} ficheros fuera de seo/ (máx. ${L.maxFiles})`);
  if (P.addedOutsideSeo > L.maxAddedLines) no.push(`${P.addedOutsideSeo} líneas añadidas fuera de seo/ (máx. ${L.maxAddedLines})`);
  if (!facts.validateOk) no.push('validate.mjs con errores');
  if (!facts.buildOk) no.push('el build falla');
  if (facts.audit.newErrors.length) no.push(`errores nuevos de auditoría: ${facts.audit.newErrors.join(' | ')}`);
  if (facts.audit.warningsDelta > 0) no.push(`${facts.audit.warningsDelta} avisos de auditoría más que en la base`);
  if (facts.claims.length) no.push(`promesas o importes prohibidos: ${facts.claims.join(' | ')}`);
  const pg = facts.pages;
  if (pg.removed.length) no.push(`desaparecen páginas (podar o redirigir es seo:decision): ${pg.removed.join(', ')}`);
  if (pg.changed.length > W.optimizations) no.push(`${pg.changed.length} páginas cambiadas (máx. ${W.optimizations} optimizaciones)`);

  if (cls === 'seo:datos' && !P.onlySeo) no.push('seo:datos solo puede tocar seo/');
  if (cls === 'seo:tecnico') {
    if (pg.textChanged.length) no.push(`seo:tecnico cambia texto visible en ${pg.textChanged.join(', ')}`);
    if (pg.added.length) no.push('seo:tecnico no crea páginas (es seo:contenido)');
  }
  if (cls === 'seo:tecnico' || cls === 'seo:contenido') {
    if (facts.measurement !== 'ok') no.push(`sin medición completa esta semana (${facts.measurement ?? 'sin summary.json'}): solo se publican datos`);
    if (pg.added.length > W.newPages) no.push(`${pg.added.length} páginas nuevas (máx. ${W.newPages})`);
    if (pg.added.length && facts.indexation && facts.indexation.share < L.minIndexedShare)
      no.push(`indexación de lo publicado en ${L.indexWindowDays} días: ${Math.round(facts.indexation.share * 100)} % (< ${L.minIndexedShare * 100} %): páginas nuevas en pausa`);
    if (state.vercel === 'failure') no.push('la vista previa de Vercel falla');
    else if (state.vercel !== 'success') wait.push('esperando la vista previa de Vercel');
  }
  if (cls === 'seo:contenido' && !no.length) {
    const hours = (Date.parse(opts.now) - Date.parse(state.lastCommitAt)) / 36e5;
    if (hours < L.vetoHours) wait.push(`ventana de veto: faltan ${Math.ceil(L.vetoHours - hours)} h (pon seo:veto para pararlo)`);
  }
  if (no.length) return { action: 'block', cls, reasons: no };
  if (wait.length) return { action: 'wait', cls, reasons: wait };
  return { action: 'merge', cls, reasons: ['pasa la puerta'] };
}

// Tras desplegar: ¿hay más errores en vivo que justo antes de fusionar?
export const regressed = (baseline, errors) => Number.isInteger(baseline) && errors.length > baseline;

// ---------- Comentario fijo en el PR ----------
export function renderComment(facts, decision, { mode, vetoHours }) {
  const icon = { merge: '✅', wait: '⏳', block: '⛔', ignore: '·' }[decision.action];
  const verb =
    decision.action === 'merge'
      ? mode === 'activo'
        ? 'Se fusiona ahora'
        : 'Fusionaría ahora'
      : decision.action === 'wait'
        ? mode === 'activo'
          ? 'Fusionará cuando se cumpla'
          : 'Fusionaría cuando se cumpla'
        : 'No se fusiona sola';
  const pg = facts?.pages;
  const lines = [
    `<!-- ${MARKER} ${JSON.stringify(facts ?? {}).replace(/-->/g, '--\\u003e')} -->`,
    `### Puerta SEO · ${mode === 'activo' ? 'activa' : 'modo sombra (no fusiona nada)'}`,
    '',
    `${icon} **${verb}** · clase ${decision.cls ?? '—'}`,
    ...decision.reasons.map((r) => `- ${r}`),
  ];
  if (facts?.sha)
    lines.push(
      '',
      `<sub>Commit ${facts.sha.slice(0, 7)} · páginas: +${pg.added.length} −${pg.removed.length}, ${pg.changed.length} cambiadas (${pg.textChanged.length} con texto visible) · auditoría: ${facts.audit.newErrors.length} errores nuevos, avisos ${facts.audit.warningsDelta >= 0 ? '+' : ''}${facts.audit.warningsDelta} · medición: ${facts.measurement ?? '—'} · veto: ${vetoHours} h con seo:veto</sub>`,
    );
  return lines.join('\n');
}

export function parseComment(body = '') {
  const m = body.match(new RegExp(`<!-- ${MARKER} (\\{[\\s\\S]*?\\}) -->`));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}
