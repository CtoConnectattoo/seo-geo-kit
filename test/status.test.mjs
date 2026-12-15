// Pruebas de lib/status.mjs y de la lectura de GSC_SERVICE_ACCOUNT (sin red).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStatus, sourceKind } from '../lib/status.mjs';
import { loadServiceAccount } from '../lib/gsc.mjs';

test('clasifica cada fuente por el texto del colector', () => {
  assert.equal(sourceKind('6 filas consulta/página, 11 URLs inspeccionadas'), 'ok');
  assert.equal(sourceKind('omitido: falta APIFY_TOKEN'), 'credencial');
  assert.equal(sourceKind('omitido: presupuesto (quedan 0.20 $ de 6 $ este mes)'), 'presupuesto');
  assert.equal(sourceKind('omitido: --no-gsc'), 'omitido');
  assert.equal(sourceKind('error: apify: 400'), 'error');
  assert.equal(sourceKind(undefined), 'sin-ejecutar');
});

test('ok, parcial y sin-datos', () => {
  assert.equal(runStatus({ gsc: '6 filas', apify: '3 SERPs' }).status, 'ok');
  assert.equal(runStatus({ gsc: '6 filas', apify: 'omitido: presupuesto (quedan 0 $)' }).status, 'ok');
  const parcial = runStatus({ gsc: '6 filas', apify: 'error: 400' });
  assert.equal(parcial.status, 'parcial');
  assert.deepEqual(parcial.problems.map((p) => [p.source, p.kind]), [['apify', 'error']]);
  const vacio = runStatus({ gsc: 'omitido: falta GSC_SERVICE_ACCOUNT', apify: 'error: 400' });
  assert.equal(vacio.status, 'sin-datos');
  assert.equal(vacio.problems.length, 2);
  assert.equal(runStatus({}, { dryRun: true }).status, 'dry-run');
  const aMedias = runStatus({ gsc: '6 filas', apify: 'parcial: 18 SERPs; GEO chatGpt: error' });
  assert.equal(aMedias.status, 'parcial');
  assert.deepEqual(aMedias.problems.map((p) => [p.source, p.kind]), [['apify', 'parcial']]);
  assert.equal(runStatus({ gsc: 'interrumpido: en curso', apify: 'parcial: 18 SERPs' }).status, 'parcial');
  assert.equal(runStatus({ gsc: 'interrumpido: en curso', apify: 'interrumpido: en curso' }).status, 'sin-datos');
});

test('GSC_SERVICE_ACCOUNT tolera prefijo, comillas y base64, y no filtra el valor', () => {
  const sa = { client_email: 'a@b.iam.gserviceaccount.com', private_key: 'k' };
  const json = JSON.stringify(sa);
  assert.deepEqual(loadServiceAccount(json), sa);
  assert.deepEqual(loadServiceAccount(`GSC_SERVICE_ACCOUNT=${json}`), sa);
  assert.deepEqual(loadServiceAccount(`'${json}'`), sa);
  assert.deepEqual(loadServiceAccount(Buffer.from(json).toString('base64')), sa);
  assert.equal(loadServiceAccount(''), null);
  assert.throws(() => loadServiceAccount('secreto-roto'), (e) => !e.message.includes('secreto-roto'));
  assert.throws(() => loadServiceAccount('{"type":"x"}'), /client_email/);
});
