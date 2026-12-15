// Llamadas a Apify por REST con tope de gasto por ejecución (maxTotalChargeUsd, mínimo 0,50 $) y espera asíncrona.
// Precios de Apify (tier BRONZE, nov 2026): solo para estimar y poner topes.
export const PRICE = {
  serpPage: 0.0025,
  aiOverview: 0.002,
  aiMode: 0.005,
  chatGpt: 0.005,
  perplexity: 0.013,
  kwRequest: 0.25,
  kwRow: 0.0036,
};

// Opciones de apify/google-search-scraper para cada motor GEO.
export const ENGINE_INPUT = {
  aiOverview: { aiOverview: { scrapeFullAiOverview: true } },
  aiMode: { aiModeSearch: { enableAiMode: true } },
  chatGpt: { chatGptSearch: { enableChatGpt: true } },
  perplexity: { perplexitySearch: { enablePerplexity: true, returnImages: false, returnRelatedQuestions: false } },
};

// Apify rechaza una ejecución con maxTotalChargeUsd por debajo de 0,50 $. Es un máximo: se cobra lo consumido.
export const MIN_CHARGE_USD = 0.5;

const API = 'https://api.apify.com/v2';
const FINISHED = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);
const PAGE = 1000;

// Lanza el Actor sin esperar en la misma petición (la síncrona se corta a los 300 s), espera a que
// termine con el long-poll de la API (waitForFinish, máx. 60 s por petición) y devuelve los items de
// su dataset por defecto. Misma firma y mismo retorno (array de items) que la versión síncrona.
export async function runActor(actor, input, maxUsd, token = process.env.APIFY_TOKEN, opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
    runTimeoutSecs = 3600, // tope de la propia ejecución en Apify
    deadline = Infinity, // hora límite (ms) de este proceso: la rutina tiene su propio tope
    onRun = () => {}, // recibe la ejecución de Apify cada vez que cambia (id, estado, gasto real)
    pollPauseMs = 1000,
  } = opts;
  const waitMs = opts.waitMs ?? (runTimeoutSecs + 300) * 1000; // tope de espera de este proceso
  const cap = Math.max(MIN_CHARGE_USD, Number(maxUsd) || 0);
  const headers = { authorization: `Bearer ${token}` };
  const call = async (path, init = {}) => {
    const res = await fetchImpl(`${API}${path}`, { ...init, headers: { ...headers, ...init.headers } });
    if (!res.ok) throw new Error(`${actor}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };

  const started = await call(
    `/acts/${actor.replace('/', '~')}/runs?timeout=${runTimeoutSecs}&maxTotalChargeUsd=${cap}&waitForFinish=60`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) },
  );
  const t0 = now();
  let run = started.data;
  onRun(run);
  const limit = Math.min(now() + waitMs, deadline);
  while (!FINISHED.has(run.status)) {
    if (now() > limit) {
      // Se aborta para que no siga gastando sin que nadie recoja el resultado; se anota lo cobrado.
      const aborted = await call(`/actor-runs/${run.id}/abort`, { method: 'POST' }).catch(() => null);
      if (aborted?.data) onRun(aborted.data);
      const secs = Math.round((now() - t0) / 1000);
      throw new Error(`${actor}: sin terminar a tiempo (ejecución ${run.id} abortada; ${run.status} tras ~${secs} s)`);
    }
    await sleep(pollPauseMs);
    run = (await call(`/actor-runs/${run.id}?waitForFinish=${Math.max(1, Math.min(60, Math.floor((limit - now()) / 1000)))}`)).data;
    onRun(run);
  }
  if (run.status !== 'SUCCEEDED') {
    throw new Error(`${actor}: la ejecución ${run.id} terminó en ${run.status}${run.statusMessage ? ` (${String(run.statusMessage).slice(0, 200)})` : ''}`);
  }

  const items = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await call(`/datasets/${run.defaultDatasetId}/items?format=json&clean=true&offset=${offset}&limit=${PAGE}`);
    items.push(...page);
    if (page.length < PAGE) return items;
  }
}
