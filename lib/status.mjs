// Estado de una ejecución del colector a partir de summary.sources.
// Sirve para que un fallo se vea (status y problems en summary.json, código de
// salida 3 sin datos) en vez de quedar escrito en un informe que nadie lee.

// Clase de una fuente según el texto que deja el colector.
export function sourceKind(text = '') {
  if (!text) return 'sin-ejecutar';
  if (text.startsWith('dry-run')) return 'dry-run';
  if (text.startsWith('omitido: presupuesto')) return 'presupuesto';
  if (text.startsWith('omitido: falta')) return 'credencial';
  if (text.startsWith('omitido')) return 'omitido';
  if (text.startsWith('error')) return 'error';
  return 'ok';
}

// ok: Search Console y Apify con datos (o Apify sin gastar por tope del mes).
// parcial: una de las dos con datos. sin-datos: ninguna.
export function runStatus(sources = {}, { dryRun = false } = {}) {
  const gsc = sourceKind(sources.gsc);
  const apify = sourceKind(sources.apify);
  const problems = Object.entries({ gsc, apify })
    .filter(([, kind]) => kind === 'credencial' || kind === 'error' || kind === 'sin-ejecutar')
    .map(([source, kind]) => ({ source, kind, detail: String(sources[source] ?? 'sin ejecutar').slice(0, 300) }));
  if (dryRun) return { status: 'dry-run', problems };
  const gscOk = gsc === 'ok' || gsc === 'omitido';
  const apifyOk = apify === 'ok' || apify === 'presupuesto';
  const status = gscOk && apifyOk ? 'ok' : gsc === 'ok' || apify === 'ok' ? 'parcial' : 'sin-datos';
  return { status, problems };
}

export const EXIT_NO_DATA = 3;
