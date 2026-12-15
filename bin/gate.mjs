#!/usr/bin/env node
// Puerta del agente SEO: decide si un PR de una rutina se fusiona solo.
// La ejecuta el Action .github/workflows/seo-gate.yml de cada web (plantilla en templates/).
//
//   evaluate   --head <dir> --base <dir> --pr N --repo owner/name [--build-ok 0|1]
//              mide el commit (rutas, diff, páginas, auditoría, medición) y decide
//   decide     --pr N --repo owner/name       vuelve a decidir con lo ya medido (etiquetas, Vercel, hora)
//   sweep      --repo owner/name              decide en todos los PR abiertos del agente (cron)
//   (--dry en cualquiera: imprime la decisión sin comentar, poner estados ni fusionar)
//   postdeploy --repo owner/name --sha S --project <dir>
//              tras desplegar main: si la fusión de la puerta trajo errores en vivo, la revierte
//
// Modo (SEO_GATE_MODE): «sombra» (por defecto) solo comenta; «activo» fusiona y revierte.
// Necesita gh autenticado (GH_TOKEN). Nunca fusiona seo:decision ni nada fuera de ramas seo/.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KIT_ROOT, loadProject } from '../lib/config.mjs';
import {
  MARKER,
  addedLines,
  auditDelta,
  buildPages,
  claimHits,
  comparePages,
  decide,
  deletedFiles,
  indexation,
  latestSummary,
  parseComment,
  pathFacts,
  regressed,
  renderComment,
} from '../lib/gate.mjs';
import { runStatus } from '../lib/status.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const DRY = argv.includes('--dry'); // solo imprime: ni comenta, ni estados, ni fusiona
const MODE = process.env.SEO_GATE_MODE === 'activo' ? 'activo' : 'sombra';
const REPO = opt('repo', process.env.GITHUB_REPOSITORY);
const BOT = { name: 'CtoConnectattoo', email: '96078129+CtoConnectattoo@users.noreply.github.com' };

const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20 });
const ghJson = (...a) => JSON.parse(gh(...a));
const node = (script, ...a) => spawnSync(process.execPath, [join(KIT_ROOT, 'bin', script), ...a], { encoding: 'utf8', maxBuffer: 64 << 20 });

const portfolio = JSON.parse(readFileSync(join(KIT_ROOT, 'portfolio.json'), 'utf8'));
const entry = portfolio.projects.find((p) => p.repo === REPO) ?? {};
const gateCfg = { authors: ['CtoConnectattoo'], vetoHours: 48, forbidAmounts: false, ...portfolio.gate, ...entry.gate };

function outDir(root, config) {
  return config.build.outputDirs.map((d) => join(root, d)).find((d) => existsSync(join(d, 'index.html')));
}

function audit(root, source = 'build') {
  const r = node('audit.mjs', '--project', root, '--source', source, '--json');
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

function prState(n) {
  const pr = ghJson('pr', 'view', String(n), '-R', REPO, '--json', 'number,state,isDraft,title,headRefName,headRefOid,labels,commits,author,baseRefName');
  return {
    ...pr,
    sha: pr.headRefOid,
    branch: pr.headRefName,
    labels: pr.labels.map((l) => l.name),
    lastCommitAt: pr.commits.at(-1)?.committedDate,
  };
}

function vercelState(sha) {
  const s = ghJson('api', `repos/${REPO}/commits/${sha}/status`).statuses.find((x) => x.context === 'Vercel');
  if (!s) return null;
  return s.state === 'error' ? 'failure' : s.state;
}

function stickyComment(n) {
  const comments = ghJson('api', `repos/${REPO}/issues/${n}/comments?per_page=100`);
  return comments.find((c) => c.body.includes(`<!-- ${MARKER} `));
}

function upsertComment(n, body, existing) {
  if (existing?.body === body) return;
  if (existing) gh('api', '-X', 'PATCH', `repos/${REPO}/issues/comments/${existing.id}`, '-f', `body=${body}`);
  else gh('api', '-X', 'POST', `repos/${REPO}/issues/${n}/comments`, '-f', `body=${body}`);
}

function setStatus(sha, state, description) {
  gh('api', '-X', 'POST', `repos/${REPO}/statuses/${sha}`, '-f', `state=${state}`, '-f', 'context=seo-gate', '-f', `description=${description.slice(0, 139)}`);
}

// Decide con lo medido y actúa según el modo.
function act(n, facts, root) {
  const pr = prState(n);
  if (pr.state !== 'OPEN') return console.log(`#${n}: ${pr.state}, nada que hacer`);
  const isAgent = pr.branch.startsWith('seo/');
  if (!isAgent) {
    if (DRY) return console.log(`#${n}: no es del agente`);
    setStatus(pr.sha, 'success', 'No es un PR del agente: la puerta no aplica');
    return console.log(`#${n}: no es del agente`);
  }
  const existing = stickyComment(n);
  const fromComment = !facts;
  facts ??= parseComment(existing?.body);
  const state = { ...pr, vercel: vercelState(pr.sha) };
  const d = pr.isDraft
    ? { action: 'wait', cls: null, reasons: ['el PR está en borrador'] }
    : decide(facts, state, {
        now: new Date().toISOString(),
        branchPrefix: 'seo/',
        authors: gateCfg.authors,
        weeklyLimits: facts?.weeklyLimits,
        limits: { vetoHours: gateCfg.vetoHours },
      });
  console.log(`#${n} · ${d.action} · ${d.cls ?? 'sin clase'} · ${d.reasons.join(' | ')}`);
  if (DRY) return console.log(renderComment(facts, d, { mode: MODE, vetoHours: gateCfg.vetoHours }).replace(/^<!--.*-->\n/, ''));
  // Si mientras tanto la evaluación de otro commit reescribió el comentario, manda la suya.
  if (fromComment && stickyComment(n)?.body !== existing?.body) return console.log(`#${n}: hay una evaluación más nueva; no toco nada`);
  upsertComment(n, renderComment(facts, d, { mode: MODE, vetoHours: gateCfg.vetoHours }), existing);

  if (MODE !== 'activo') return setStatus(pr.sha, 'success', `Sombra: ${d.action === 'merge' ? 'fusionaría' : d.action === 'wait' ? 'esperaría' : 'no fusionaría'}`);
  if (d.action === 'block') return setStatus(pr.sha, 'failure', d.reasons[0]);
  if (d.action === 'wait') return setStatus(pr.sha, 'pending', d.reasons[0]);
  setStatus(pr.sha, 'success', 'Pasa la puerta');
  if (d.action !== 'merge') return;
  // Línea base en vivo justo antes de fusionar, para la comprobación tras desplegar.
  const live = root ? audit(root, 'live') : null;
  const baseline = live ? live.errors.length : 'NA';
  gh('pr', 'merge', String(n), '-R', REPO, '--squash', '--match-head-commit', pr.sha, '--subject', `${pr.title} (#${n})`, '--body', `${MARKER}: live-errors=${baseline} · clase ${d.cls}`);
  console.log(`#${n} fusionado (línea base en vivo: ${baseline} errores)`);
}

if (cmd === 'evaluate') {
  const head = opt('head');
  const base = opt('base');
  const n = opt('pr');
  const buildOk = opt('build-ok', '1') === '1';
  const { config } = loadProject({ values: { project: head }, flags: new Set() });
  const pr = prState(n);
  const diff = gh('pr', 'diff', String(n), '-R', REPO);
  const files = ghJson('pr', 'view', String(n), '-R', REPO, '--json', 'files').files;
  const headAudit = buildOk ? audit(head) : null;
  const baseAudit = audit(base);
  const summary = latestSummary(join(head, 'seo/history'));
  const measurement = summary ? (summary.status ?? runStatus(summary.sources ?? {}).status) : null;
  const pages = comparePages(buildPages(outDir(base, config), config.audit), buildOk ? buildPages(outDir(head, config), config.audit) : {});
  const cap = (l) => l.slice(0, 20);
  const facts = {
    sha: pr.sha,
    author: pr.author.login,
    buildOk,
    validateOk: node('validate.mjs', '--project', head).status === 0,
    paths: pathFacts(files, config.protectedPaths, deletedFiles(diff)),
    claims: claimHits(addedLines(diff), { forbiddenClaims: config.forbiddenClaims, negationWords: config.negationWords, forbidAmounts: gateCfg.forbidAmounts }),
    audit: auditDelta(baseAudit, headAudit),
    pages: { added: cap(pages.added), removed: cap(pages.removed), changed: cap(pages.changed), textChanged: cap(pages.textChanged) },
    measurement,
    summaryDate: summary?.date ?? null,
    indexation: indexation(join(head, 'seo/history')),
    weeklyLimits: config.thresholds.weeklyLimits,
  };
  act(n, facts, head);
} else if (cmd === 'decide') {
  act(opt('pr'), null, opt('project'));
} else if (cmd === 'sweep') {
  const prs = ghJson('pr', 'list', '-R', REPO, '--state', 'open', '--json', 'number,headRefName');
  for (const p of prs.filter((p) => p.headRefName.startsWith('seo/'))) {
    try {
      act(p.number, null, opt('project'));
    } catch (e) {
      console.error(`#${p.number}: ${e.message}`);
    }
  }
} else if (cmd === 'postdeploy') {
  const sha = opt('sha');
  const root = opt('project');
  const main = ghJson('api', `repos/${REPO}/commits/${entry.base ?? 'main'}`);
  if (main.sha !== sha) process.exit(0); // solo el último commit de main
  const m = main.commit.message.match(new RegExp(`${MARKER}: live-errors=(\\d+)`));
  if (!m) process.exit(0); // no lo fusionó la puerta
  const live = audit(root, 'live');
  if (!live) process.exit(0);
  const baseline = Number(m[1]);
  console.log(`Tras desplegar ${sha.slice(0, 7)}: ${live.errors.length} errores en vivo (antes ${baseline})`);
  if (!regressed(baseline, live.errors)) process.exit(0);
  const prNum = main.commit.message.match(/\(#(\d+)\)/)?.[1];
  const note = `La auditoría en vivo tras desplegar ${sha.slice(0, 7)} da ${live.errors.length} errores (antes ${baseline}):\n${live.errors.slice(0, 15).map((e) => `- ${e}`).join('\n')}`;
  if (MODE !== 'activo') {
    if (prNum) gh('pr', 'comment', prNum, '-R', REPO, '--body', `Puerta SEO (sombra): revertiría.\n\n${note}`);
    process.exit(0);
  }
  const branch = `seo-revert/${sha.slice(0, 7)}`;
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  git('config', 'user.name', BOT.name);
  git('config', 'user.email', BOT.email);
  git('checkout', '-B', branch, sha);
  git('revert', '--no-edit', sha);
  git('push', 'origin', branch); // sin forzar: si la rama ya existe, falla y no revierte dos veces
  const url = gh('pr', 'create', '-R', REPO, '--head', branch, '--base', entry.base ?? 'main', '--title', `Revertir: ${main.commit.message.split('\n')[0]}`, '--body', `Reversión automática de la puerta SEO.\n\n${note}`).trim();
  const head = ghJson('pr', 'view', url, '-R', REPO, '--json', 'headRefOid,number');
  setStatus(head.headRefOid, 'success', 'Reversión automática');
  gh('pr', 'merge', String(head.number), '-R', REPO, '--rebase', '--match-head-commit', head.headRefOid);
  if (prNum) gh('pr', 'comment', prNum, '-R', REPO, '--body', `Puerta SEO: revertido en #${head.number}.\n\n${note}`);
  console.log(`Revertido en #${head.number}`);
} else {
  console.error('Uso: gate.mjs evaluate|decide|sweep|postdeploy (ver cabecera)');
  process.exit(2);
}
