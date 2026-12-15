#!/usr/bin/env node
// Recoge los datos de la semana de un proyecto y los guarda en
// <proyecto>/seo/history/AAAA-MM-DD/. Cada fuente es opcional: si falta su
// credencial, se salta y queda anotado en summary.json.
//
//   GSC_SERVICE_ACCOUNT  JSON (o JSON en base64) de la cuenta de servicio con
//                        acceso restringido a la propiedad de config.gsc.property
//   APIFY_TOKEN          token de Apify (SERPs, respuestas de IA y volúmenes)
//
// summary.json lleva status (ok | parcial | sin-datos | dry-run) y problems[]
// (fuente, tipo, detalle). Se escribe al empezar y tras cada paso, y también si
// el proceso recibe SIGTERM/SIGINT: nunca queda una ejecución sin summary.json.
// Search Console y Apify corren a la vez; en Apify, SERPs, cada motor GEO y cada
// mercado de volúmenes son ejecuciones separadas y paralelas. Todo tiene una hora
// límite (--max-minutes, 25 por defecto: la rutina corta a los 30). Sin datos, sale con 3.
//
// Uso: node bin/collect.mjs --project <ruta> [--dry-run] [--volumes] [--no-gsc] [--max-minutes=25]
//   --volumes  fuerza la actualización de volúmenes (por defecto, 1.ª ejecución del mes)
//   --dry-run  no escribe nada ni llama a Apify; muestra el plan y su coste estimado
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_INPUT, PRICE, runActor } from '../lib/apify.mjs';
import { loadProject, parseArgs } from '../lib/config.mjs';
import { googleToken, gscClient, loadServiceAccount } from '../lib/gsc.mjs';
import { sitemapUrls } from '../lib/http.mjs';
import { EXIT_NO_DATA, runStatus } from '../lib/status.mjs';

const args = parseArgs();
const { seoDir, config, keywords, geo } = loadProject(args);
const dryRun = args.flags.has('dry-run');
const startedAt = Date.now();
const maxMinutes = Number(args.values['max-minutes']) || 25;
const deadline = startedAt + maxMinutes * 60_000;
const today = new Date().toISOString().slice(0, 10);
const histDir = join(seoDir, 'history');
const outDir = join(histDir, today);
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const save = (name, data) => (dryRun ? null : writeFileSync(join(outDir, `${name}.json`), JSON.stringify(data, null, 2) + '\n'));
const summary = {
  project: config.project,
  date: today,
  dryRun,
  startedAt: new Date(startedAt).toISOString(),
  maxMinutes,
  sources: { gsc: 'interrumpido: en curso', apify: 'interrumpido: en curso' },
  steps: {}, // estado de cada paso: gsc.*, serp, geo.<motor>, volumes.<mercado>
  apifyRuns: [], // cada ejecución de Apify: paso, id, estado, gasto real, segundos
  estimatedCostUsd: 0,
  costUsd: 0, // gasto real según Apify (usageTotalUsd)
  notes: [],
};

// Escribe summary.json con el estado del momento. Se llama al empezar, tras cada paso y al final.
function flush({ final = false } = {}) {
  Object.assign(summary, runStatus(summary.sources, { dryRun }));
  summary.costUsd = +summary.apifyRuns.reduce((s, r) => s + (r.usd || 0), 0).toFixed(3);
  summary.estimatedCostUsd = +summary.estimatedCostUsd.toFixed(3);
  summary.finished = final;
  summary.seconds = Math.round((Date.now() - startedAt) / 1000);
  save('summary', summary);
}
const step = (name, state) => {
  summary.steps[name] = state;
  flush();
};
const errText = (e) => String(e?.message ?? e).slice(0, 300);

const mentionRe = new RegExp(config.brand.mentionPatterns.join('|'), 'i');
const mentionsBrand = (v) => mentionRe.test(JSON.stringify(v ?? ''));
const isOwnUrl = (u = '') => {
  try {
    return new URL(u).host.replace(/^www\./, '') === config.siteHost.replace(/^www\./, '');
  } catch {
    return false;
  }
};

// ---------- Presupuesto (por proyecto, sumando sus summary.json del mes) ----------
const monthDirs = () =>
  existsSync(histDir) ? readdirSync(histDir).filter((d) => d.startsWith(today.slice(0, 7)) && d !== today) : [];
const spentThisMonth = () =>
  monthDirs()
    .filter((d) => existsSync(join(histDir, d, 'summary.json')))
    .map((d) => readJson(join(histDir, d, 'summary.json')))
    // Gasto real si existe (desde dic 2026); si no, el estimado.
    .reduce((sum, s) => sum + (s.costUsd || s.estimatedCostUsd || 0), 0);
const volumesDoneThisMonth = () => monthDirs().some((d) => existsSync(join(histDir, d, 'volumes.json')));

// ---------- Search Console ----------
const isoDaysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

async function collectGsc() {
  const { urls, sitemaps } = await sitemapUrls(config.site, config.sitemaps);
  summary.sitemap = { sitemaps, urls: urls.length };
  if (args.flags.has('no-gsc')) {
    summary.sources.gsc = 'omitido: --no-gsc';
    return;
  }
  const sa = loadServiceAccount();
  if (!sa) {
    summary.sources.gsc = 'omitido: falta GSC_SERVICE_ACCOUNT';
    return;
  }
  step('gsc.credencial', 'ok (JSON legible)');
  const token = await googleToken(sa).catch((e) => {
    throw new Error(`token de Google rechazado (credencial caducada o revocada): ${errText(e)}`);
  });
  step('gsc.token', 'ok');
  const gsc = gscClient(token);
  const property = config.gsc.property;
  // Search Console publica con 2-3 días de retraso: ventana de 28 días terminada hace 3.
  const range = { startDate: isoDaysAgo(30), endDate: isoDaysAgo(3) };
  const query = (dimensions) => gsc.queryAll(property, { ...range, dimensions, dataState: 'final' });
  let byQueryPage, byPage, byCountry, byDevice, byDate;
  try {
    [byQueryPage, byPage, byCountry, byDevice, byDate] = await Promise.all([
      query(['query', 'page']),
      query(['page']),
      query(['country']),
      query(['device']),
      query(['date']),
    ]);
  } catch (e) {
    // Con 403/404, la propiedad no es visible para la cuenta: se anota qué propiedades ve (sin secretos).
    const seen = await gsc.sites().then((r) => (r.siteEntry ?? []).map((x) => `${x.siteUrl} (${x.permissionLevel})`)).catch(() => null);
    if (seen) summary.gscVisibleProperties = seen;
    throw new Error(`consulta a ${property}: ${errText(e)}${seen ? ` · la cuenta ve: ${seen.join(', ') || 'ninguna propiedad'}` : ''}`);
  }
  const totals = byDate.reduce((t, r) => ({ clicks: t.clicks + r.clicks, impressions: t.impressions + r.impressions }), { clicks: 0, impressions: 0 });
  save('gsc', { property, ...range, totals, byQueryPage, byPage, byCountry, byDevice, byDate });
  summary.gsc = { ...range, ...totals, rows: { queryPage: byQueryPage.length, page: byPage.length, country: byCountry.length } };
  step('gsc.rendimiento', `ok: ${byQueryPage.length} filas consulta/página, ${totals.clicks} clics, ${totals.impressions} impresiones`);

  const sm = await gsc.sitemaps(property).catch((e) => ({ error: errText(e) }));
  save('gsc-sitemaps', sm);

  // Estado de indexación de las URLs del sitemap (URL Inspection API, gratis, cuota 2000/día), 5 a la vez.
  const list = urls.slice(0, config.gsc.inspectMax);
  const inspection = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length && Date.now() < deadline) {
      const i = next++;
      const url = list[i];
      try {
        const r = await gsc.inspect(property, url, config.language);
        const s = r.inspectionResult?.indexStatusResult ?? {};
        inspection[i] = { url, verdict: s.verdict, coverageState: s.coverageState, indexingState: s.indexingState, robotsTxtState: s.robotsTxtState, pageFetchState: s.pageFetchState, lastCrawlTime: s.lastCrawlTime, googleCanonical: s.googleCanonical, userCanonical: s.userCanonical };
      } catch (e) {
        inspection[i] = { url, error: errText(e).slice(0, 200) };
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  const done = inspection.filter(Boolean);
  save('inspection', done);
  const indexed = done.filter((r) => r.verdict === 'PASS').length;
  summary.indexation = { inspected: done.length, indexed, errors: done.filter((r) => r.error).length };
  if (urls.length > config.gsc.inspectMax) summary.notes.push(`Inspeccionadas ${config.gsc.inspectMax} de ${urls.length} URLs (gsc.inspectMax).`);
  if (done.length < list.length) summary.notes.push(`Inspección cortada por la hora límite: ${done.length} de ${list.length} URLs.`);
  step('gsc.inspeccion', `ok: ${done.length} URLs, ${indexed} indexadas`);
  summary.sources.gsc = `${byQueryPage.length} filas consulta/página, ${totals.clicks} clics, ${done.length} URLs inspeccionadas (${indexed} indexadas)`;
}

// ---------- Apify ----------
const strip = ({ html, htmlSnapshotUrl, ...rest }) => rest;

function plan() {
  const serpQueries = keywords.filter((k) => k.role === 'primary' || k.role === 'backlog').map((k) => k.kw);
  const engines = config.apify.geoEngines;
  const serpCost = serpQueries.length * (PRICE.serpPage + PRICE.aiOverview);
  const geoQueries = geo.queries ?? [];
  // Cada motor va en su propia ejecución: cada una paga también su página de resultados.
  const geoCost = geoQueries.length * engines.reduce((s, e) => s + PRICE.serpPage + PRICE[e], 0);
  const doVolumes = args.flags.has('volumes') || !volumesDoneThisMonth();
  const volumeList = keywords.filter((k) => k.role !== 'discard').map((k) => k.kw);
  const seeds = keywords.filter((k) => k.role === 'primary').map((k) => k.kw).slice(0, 20);
  const ideasMax = seeds.length ? config.ideas.max : 0;
  const volCost =
    doVolumes && volumeList.length
      ? config.volumeMarkets.length * (PRICE.kwRequest + volumeList.length * PRICE.kwRow) + (ideasMax ? PRICE.kwRequest + ideasMax * PRICE.kwRow : 0)
      : 0;
  return { serpQueries, geoQueries, engines, serpCost, geoCost, doVolumes: doVolumes && volumeList.length > 0, volumeList, seeds, ideasMax, volCost };
}

// Una ejecución de Apify con su hora límite; deja constancia de su id, estado y gasto real.
async function apifyStep(name, actor, input, maxUsd) {
  const rec = { step: name, actor, id: null, status: 'LANZANDO', usd: 0, seconds: 0 };
  summary.apifyRuns.push(rec);
  step(name, 'en curso');
  const t0 = Date.now();
  try {
    const items = await runActor(actor, input, maxUsd, process.env.APIFY_TOKEN, {
      deadline,
      runTimeoutSecs: Math.max(120, Math.floor((deadline - Date.now()) / 1000)),
      onRun: (r) => {
        Object.assign(rec, { id: r.id ?? rec.id, status: r.status ?? rec.status, usd: +(r.usageTotalUsd ?? rec.usd) });
        rec.seconds = Math.round((Date.now() - t0) / 1000);
      },
    });
    rec.items = items.length;
    step(name, `ok: ${items.length} resultados en ${rec.seconds} s`);
    return items;
  } catch (e) {
    rec.error = errText(e);
    rec.seconds = Math.round((Date.now() - t0) / 1000);
    step(name, `error: ${rec.error}`);
    return null;
  }
}

async function collectApify() {
  const p = plan();
  const spent = spentThisMonth();
  const budget = config.apify.monthlyBudgetUsd;
  const planned = p.serpCost + p.geoCost + p.volCost;
  summary.budget = {
    monthlyUsd: budget,
    spentBeforeUsd: +spent.toFixed(3),
    plannedUsd: +planned.toFixed(3),
    breakdown: { serp: +p.serpCost.toFixed(3), geo: +p.geoCost.toFixed(3), volumes: +p.volCost.toFixed(3) },
  };
  if (dryRun) {
    summary.sources.apify = `dry-run: ${p.serpQueries.length} SERPs, ${p.geoQueries.length} preguntas GEO × [${p.engines.join(', ')}], volúmenes=${p.doVolumes} (${p.volumeList.length} kw × ${config.volumeMarkets.map((m) => m.key).join('+')}, ${p.ideasMax} ideas)`;
    if (planned > budget - spent) summary.notes.push(`Con el gasto actual, la ejecución real se saltaría Apify: plan ${planned.toFixed(2)} $ > quedan ${(budget - spent).toFixed(2)} $.`);
    return;
  }
  if (!process.env.APIFY_TOKEN) {
    summary.sources.apify = 'omitido: falta APIFY_TOKEN';
    return;
  }
  if (planned > budget - spent) {
    summary.sources.apify = `omitido: presupuesto (quedan ${(budget - spent).toFixed(2)} $ de ${budget} $ este mes)`;
    return;
  }

  const tasks = [];
  const parts = {}; // qué salió bien y qué no, para el texto de la fuente

  // 1) SERPs de las keywords atacadas y del backlog, con AI Overview.
  if (p.serpQueries.length) {
    tasks.push(
      apifyStep(
        'serp',
        'apify/google-search-scraper',
        { queries: p.serpQueries.join('\n'), maxPagesPerQuery: 1, countryCode: config.serp.country, languageCode: config.serp.language, ...ENGINE_INPUT.aiOverview, saveHtmlToKeyValueStore: false },
        +(p.serpCost * 1.5 + 0.01).toFixed(2),
      ).then((items) => {
        if (!items) return (parts.serp = 'error');
        const rows = items.map((it) => {
          const organic = (it.organicResults ?? []).map((r) => ({ position: r.position, title: r.title, url: r.url, description: r.description }));
          const own = organic.find((r) => isOwnUrl(r.url));
          return {
            query: it.searchQuery?.term,
            resultsTotal: it.resultsTotal ?? null,
            ownPosition: own?.position ?? null,
            ownUrl: own?.url ?? null,
            aiOverviewMentionsBrand: mentionsBrand(it.aiOverview),
            organic,
            paid: (it.paidResults ?? []).map((r) => ({ title: r.title, url: r.url })),
            aiOverview: it.aiOverview ?? null,
            peopleAlsoAsk: (it.peopleAlsoAsk ?? []).map((q) => q.question ?? q.title),
            relatedQueries: (it.relatedQueries ?? []).map((q) => q.title ?? q.query),
          };
        });
        save('serp', rows);
        summary.estimatedCostUsd += p.serpCost;
        summary.brand = { ...summary.brand, serpRanked: rows.filter((r) => r.ownPosition).map((r) => ({ query: r.query, position: r.ownPosition, url: r.ownUrl })), aiOverviewMentions: rows.filter((r) => r.aiOverviewMentionsBrand).map((r) => r.query) };
        parts.serp = `${rows.length} SERPs`;
      }),
    );
  }

  // 2) GEO: cada motor en su propia ejecución, en paralelo; geo.json se rehace al terminar cada uno.
  const geoByQuery = new Map();
  const saveGeo = () => {
    const rows = [...geoByQuery.values()];
    save('geo', rows);
    summary.brand = { ...summary.brand, geoMentions: rows.flatMap((r) => Object.entries(r.engines).filter(([, v]) => v.mentionsBrand).map(([engine]) => `${engine}: ${r.query}`)) };
  };
  for (const engine of p.geoQueries.length ? p.engines : []) {
    tasks.push(
      apifyStep(
        `geo.${engine}`,
        'apify/google-search-scraper',
        { queries: p.geoQueries.join('\n'), maxPagesPerQuery: 1, countryCode: geo.country ?? config.serp.country, languageCode: config.serp.language, ...ENGINE_INPUT[engine], saveHtmlToKeyValueStore: false },
        +(p.geoQueries.length * (PRICE.serpPage + PRICE[engine]) * 1.5 + 0.01).toFixed(2),
      ).then((items) => {
        if (!items) return (parts[`geo.${engine}`] = 'error');
        for (const it of items) {
          const q = it.searchQuery?.term;
          const row = geoByQuery.get(q) ?? { query: q, organicOwnPosition: null, engines: {} };
          row.organicOwnPosition ??= (it.organicResults ?? []).find((r) => isOwnUrl(r.url))?.position ?? null;
          for (const [k, v] of Object.entries(strip(it))) if (/aiOverview|aiMode|chatGpt|perplexity/i.test(k)) row.engines[k] = { mentionsBrand: mentionsBrand(v), answer: v };
          geoByQuery.set(q, row);
        }
        saveGeo();
        summary.estimatedCostUsd += p.geoQueries.length * (PRICE.serpPage + PRICE[engine]);
        parts[`geo.${engine}`] = `${items.length}`;
      }),
    );
  }

  // 3) Volúmenes (mensual): cada mercado y las ideas, en paralelo.
  const volumes = {};
  if (p.doVolumes) {
    const jobs = config.volumeMarkets.map((m) => [
      m.key,
      { keywords: p.volumeList, mode: 'search_volume', location: m.location, language: m.language, includeMonthlySearches: true },
      +(PRICE.kwRequest + p.volumeList.length * PRICE.kwRow + 0.1).toFixed(2),
    ]);
    if (p.ideasMax) {
      const im = config.volumeMarkets[0];
      jobs.push([
        `ideas_${im.key}`,
        { keywords: p.seeds, mode: 'keyword_ideas', location: config.ideas.location ?? im.location, language: config.ideas.language ?? im.language, maxIdeas: p.ideasMax, minSearchVolume: config.ideas.minSearchVolume, includeMonthlySearches: false },
        +(PRICE.kwRequest + p.ideasMax * PRICE.kwRow + 0.1).toFixed(2),
      ]);
    }
    for (const [key, input, cap] of jobs) {
      tasks.push(
        apifyStep(`volumes.${key}`, 'wrenfield-data/keyword-search-volume', input, cap).then((items) => {
          if (!items) return (parts[`volumes.${key}`] = 'error');
          volumes[key] = items;
          parts[`volumes.${key}`] = `${items.length}`;
        }),
      );
    }
  }

  await Promise.all(tasks);
  // volumes.json solo con todos los mercados: si falta alguno, la próxima ejecución del mes lo repite.
  if (p.doVolumes && Object.keys(volumes).length) {
    const complete = Object.keys(volumes).length === config.volumeMarkets.length + (p.ideasMax ? 1 : 0);
    save(complete ? 'volumes' : 'volumes-parcial', volumes);
    if (!complete) summary.notes.push('Volúmenes incompletos (volumes-parcial.json): se repetirán en la próxima ejecución del mes.');
    else summary.estimatedCostUsd += p.volCost;
  }
  const failed = Object.entries(parts).filter(([, v]) => v === 'error').map(([k]) => k);
  const okParts = Object.entries(parts).filter(([, v]) => v !== 'error');
  const desc = `${parts.serp ?? '0 SERPs'}; GEO ${p.engines.filter((e) => parts[`geo.${e}`] && parts[`geo.${e}`] !== 'error').join('+') || 'ninguno'} (${p.geoQueries.length} preguntas); volúmenes=${p.doVolumes ? Object.keys(volumes).join('+') || 'ninguno' : 'no toca'}`;
  if (!failed.length) summary.sources.apify = desc;
  else if (okParts.length) summary.sources.apify = `parcial: ${desc} · fallaron ${failed.join(', ')}`;
  else {
    const reasons = [...new Set(summary.apifyRuns.filter((r) => r.error).map((r) => r.error.replace(/\s+/g, ' ').slice(0, 160)))];
    summary.sources.apify = `error: fallaron ${failed.join(', ')} · ${reasons.slice(0, 2).join(' | ')}`;
  }
}

// ---------- Ejecución ----------
if (!dryRun) mkdirSync(outDir, { recursive: true });
flush();
// Si la rutina mata el proceso, queda escrito qué se midió y qué no.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    for (const k of Object.keys(summary.sources)) if (summary.sources[k].startsWith('interrumpido')) summary.sources[k] = `interrumpido: ${sig} a los ${Math.round((Date.now() - startedAt) / 1000)} s`;
    summary.notes.push(`Proceso detenido por ${sig} antes de terminar.`);
    flush({ final: true });
    process.exit(EXIT_NO_DATA);
  });
}
await Promise.all(
  [
    ['gsc', collectGsc],
    ['apify', collectApify],
  ].map(async ([name, fn]) => {
    try {
      await fn();
    } catch (e) {
      summary.sources[name] = `error: ${errText(e)}`;
      summary.notes.push(`${name} falló; el resto de fuentes sigue.`);
    }
    flush();
  }),
);
flush({ final: true });
if (summary.status === 'sin-datos') {
  summary.notes.push('Sin datos de ninguna fuente: no se decide nada con esta ejecución.');
  flush({ final: true });
}
console.log(JSON.stringify(summary, null, 2));
if (summary.status === 'sin-datos') {
  console.error(`collect: SIN DATOS · ${summary.problems.map((p) => `${p.source} (${p.kind}: ${p.detail})`).join(', ')}`);
  process.exitCode = EXIT_NO_DATA;
}
