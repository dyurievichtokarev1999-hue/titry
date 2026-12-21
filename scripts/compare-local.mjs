#!/usr/bin/env node
// Б1, шаг 2 (ответ Claude 21.12, 15:00): то же сравнение, что scripts/compare-open-models.mjs, но модель работает на
// своей GPU через OpenAI-совместимый сервер (vLLM). Подсказки и проверки — те же, что у бота (server/draft.js).
//
// Рассказы: только 32 разрешённых вымышленных (R01–R20, C01–C12), список сверяется до первого вызова.
// Куда уходят: только на сервер этой же машины (127.0.0.1 / localhost). Другой адрес — отказ до первого вызова.
// Модели: только точные HF id и ревизии из LOCAL_MODELS (итог стратега 21.12). Сервер должен отдавать ровно этот id,
// этим контекстом, а в кэше Hugging Face машины — только эта ревизия весов. Иначе отказ до первого вызова.
// В результат: версия vLLM, SHA256 файлов весов и шаблона чата (по именам блобов кэша).
// Время вместо денег: GPU оплачивается по времени. Предел минут на модель (--minutes, не больше MAX_MINUTES); после
// каждого рассказа прогноз по медиане фактических вызовов; если оставшиеся рассказы не помещаются — остановка
// time_budget, частичный результат сохраняется. После первых FORECAST_AFTER рассказов прогноз пишется в консоль.
// В консоль — только числа. Тексты ответов — в data/compare-local/ (папка в .gitignore), для слепой оценки Критиком.
//
// На машине с GPU (по одной модели за раз, concurrency 1; версия vLLM запишется в результат автоматически):
//   vllm serve t-tech/T-lite-it-2.1 --revision d125c970c553de58fcee3c937d5e4867d4a448d8 --dtype bfloat16 \
//     --max-model-len 32768 --max-num-seqs 1 --host 127.0.0.1 --port 8000
//   node scripts/compare-local.mjs --model=t-tech/T-lite-it-2.1 [--minutes=90] [--url=http://127.0.0.1:8000/v1]
//   (то же для yandex/YandexGPT-5-Lite-8B-instruct со своей ревизией), затем:
//   node scripts/compare-local.mjs --report   — таблица и слепая выдача по всем прогнанным моделям
// Без GPU и сети: node scripts/compare-local.mjs --model=t-tech/T-lite-it-2.1 --dry-run
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCases, assertAllowed, runCases, summarize, writeBlind, Stop } from './compare-open-models.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = path.join(ROOT, 'data', 'compare-local');
export const MAX_MINUTES = 120; // половина предлагаемых 4 часов аренды на одну модель
export const FORECAST_AFTER = 5;
const CONTEXT = 32768; // черновик просит до 16 000 токенов ответа (server/draft.js) — вход и ответ помещаются

// Точные HF id и полные ревизии — итог стратега 21.12 (документ «Б1, точные ID русских моделей»). Лицензии и условия —
// по принятому отчёту 17.12. Новую модель добавляет человек, с ревизией и основанием.
export const LOCAL_MODELS = {
  't-tech/T-lite-it-2.1': { name: 'T-lite-it-2.1', revision: 'd125c970c553de58fcee3c937d5e4867d4a448d8', thinking: false,
    basis: 'итог стратега 21.12; только non-thinking' },
  'yandex/YandexGPT-5-Lite-8B-instruct': { name: 'YandexGPT-5-Lite-8B-instruct', revision: 'b556811768376b46c69caab60c4d1b69df9faaa1', thinking: false,
    basis: 'итог стратега 21.12' },
};
// Что фиксируется для каждого прогона (кроме версии vLLM — она читается с сервера).
export const SETUP = { engine: 'vllm', dtype: 'bfloat16', maxModelLen: CONTEXT, concurrency: 1,
  chatTemplate: 'из tokenizer_config.json той же ревизии', quantization: 'нет (исходные веса)' };

/** Только сервер этой машины: рассказы не уходят на чужой адрес даже по ошибке в аргументе. */
export function localUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw new Stop('bad_url'); }
  if (x.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(x.hostname)) throw new Stop('not_local');
  return x.href.replace(/\/$/, '');
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };

/**
 * Веса этой ревизии в кэше Hugging Face этой машины (vLLM сам ревизию не сообщает): папка snapshots/<ревизия> есть,
 * других ревизий этой модели в кэше нет, файлы весов (*.safetensors) — ссылки на блобы LFS, имя блоба — его SHA256.
 * Возвращает { файл: sha256 } весов и шаблона чата (tokenizer_config.json) — в результат прогона.
 */
export async function weightsOf(id, revision, hub = process.env.HF_HUB_CACHE || path.join(process.env.HF_HOME || path.join(process.env.HOME || '', '.cache', 'huggingface'), 'hub')) {
  const repo = path.join(hub, `models--${id.replace(/\//g, '--')}`, 'snapshots');
  const revs = await fs.readdir(repo).catch(() => []);
  if (!revs.includes(revision)) throw new Stop('weights_not_found');
  if (revs.length > 1) throw new Stop('other_revision_cached'); // vLLM мог бы взять не ту
  const dir = path.join(repo, revision);
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.safetensors') || f === 'tokenizer_config.json').sort();
  if (!files.some((f) => f.endsWith('.safetensors')) || !files.includes('tokenizer_config.json')) throw new Stop('weights_incomplete');
  const out = {};
  for (const f of files) {
    const blob = path.basename(await fs.readlink(path.join(dir, f)).catch(() => ''));
    // веса — LFS (sha256, 64 знака); tokenizer_config.json — обычный файл git (sha1, 40 знаков)
    if (!(f.endsWith('.safetensors') ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}([0-9a-f]{24})?$/).test(blob)) throw new Stop('weights_unverified');
    out[f] = blob;
  }
  return out;
}

/** Сервер отдаёт ровно эту модель: тот же id и контекст; версия vLLM — в результат. */
export async function checkServer(base, id, fetchImpl) {
  const j = await fetchImpl(`${base}/models`).then((r) => r.json()).catch(() => null);
  const m = (j?.data || []).find((x) => x.id === id);
  if (!m) throw new Stop('model_not_served');
  if (m.max_model_len !== CONTEXT) throw new Stop('context_mismatch');
  const v = await fetchImpl(`${base.replace(/\/v1$/, '')}/version`).then((r) => r.json()).catch(() => null);
  if (!v?.version) throw new Stop('engine_version_unknown');
  return { served: m.id, root: m.root ?? null, engineVersion: String(v.version) };
}

// ── Переходник: client.beta.messages.create (Anthropic) → локальный /v1/chat/completions ──
export function localClient(base, id, { fetchImpl, onCall, now = Date.now, deadline = Infinity }) {
  return { beta: { messages: { create: async (p) => {
    const schema = p.output_config?.format?.schema;
    const body = {
      model: id,
      max_tokens: p.max_tokens,
      messages: [{ role: 'system', content: p.system }, ...p.messages],
      chat_template_kwargs: { enable_thinking: LOCAL_MODELS[id].thinking },
      ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema } } } : {}),
    };
    const t0 = now();
    if (t0 >= deadline) throw new Stop('time_budget');
    // один зависший вызов не уводит за предел: обрыв по оставшемуся времени — остановка, а не ошибка рассказа
    const signal = Number.isFinite(deadline) ? AbortSignal.timeout(deadline - t0) : undefined;
    let res;
    try {
      res = await fetchImpl(`${base}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal?.aborted) throw new Stop('time_budget');
      throw e;
    }
    const j = await res.json().catch(() => ({}));
    onCall?.({ ms: now() - t0 });
    if (!res.ok) throw Object.assign(new Error('http'), { code: `http_${res.status}` });
    const ch = j.choices?.[0] || {};
    const fr = ch.finish_reason;
    return {
      model: j.model || id,
      usage: j.usage,
      stop_reason: fr === 'stop' ? 'end_turn' : fr === 'length' ? 'max_tokens' : String(fr),
      content: [{ type: 'text', text: String(ch.message?.content ?? '') }],
    };
  } } } };
}

/** Одна модель: проверка сервера, 32 рассказа × (черновик + проверка безопасности), остановка по времени. */
export async function runLocal({ model, url = 'http://127.0.0.1:8000/v1', minutes = 90, fetchImpl = fetch, outDir = OUT, now = Date.now,
  weights = weightsOf, log = (o) => console.log(JSON.stringify(o)) }) {
  if (!Object.hasOwn(LOCAL_MODELS, model)) throw new Stop('model_not_allowed');
  minutes = Math.min(Number(minutes), MAX_MINUTES);
  if (!(minutes > 0)) throw new Stop('bad_minutes');
  const base = localUrl(url);
  const cases = await loadCases();
  assertAllowed(cases); // до любого вызова
  const files = await weights(model, LOCAL_MODELS[model].revision);
  const server = await checkServer(base, model, fetchImpl);
  const start = now();
  const deadline = start + minutes * 60_000;
  const times = [];
  const client = localClient(base, model, { fetchImpl, now, deadline, onCall: ({ ms }) => times.push(ms) });
  // на рассказ — два вызова; прогноз остатка по медиане
  const onCase = (done) => {
    const left = (cases.length - done) * 2 * median(times);
    if (done === FORECAST_AFTER) log({ forecast: true, done, medianMs: median(times), leftMin: +(left / 60_000).toFixed(1), budgetLeftMin: +((deadline - now()) / 60_000).toFixed(1) });
    if (done < cases.length && now() + left > deadline) throw new Stop('time_budget');
  };
  const res = { drafts: [], safety: [] }; // при остановке здесь остаётся частичный результат
  let stopped = null;
  try {
    await runCases(client, model, cases, { onCase, into: res });
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    stopped = e.code;
  }
  const meta = { model: { id: model, ...LOCAL_MODELS[model], license: LOCAL_MODELS[model].basis }, setup: SETUP, server, files,
    minutes, wallMin: +((now() - start) / 60_000).toFixed(1), stopped };
  await fs.mkdir(path.join(outDir, 'runs'), { recursive: true });
  await fs.writeFile(path.join(outDir, 'runs', `${model.replace(/\//g, '__')}.json`), JSON.stringify({ ...meta, ...res, times }, null, 1));
  log({ done: true, cases: res.drafts.length, calls: times.length, medianMs: median(times), wallMin: meta.wallMin, stopped });
  return { ...meta, ...res, times };
}

/** Таблица и слепая выдача по всем прогнанным моделям (data/compare-local/runs). Вызовов моделей нет. */
export async function report({ outDir = OUT, log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const cases = await loadCases();
  const dir = path.join(outDir, 'runs');
  const files = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.json')).sort();
  const runs = await Promise.all(files.map(async (f) => JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'))));
  if (runs.length < 2) throw new Stop('too_few_models');
  // summarize ждёт cost; на своей GPU цена — время, поэтому 0 и отдельные столбцы минут
  const table = runs.map((r) => ({ ...summarize(r.model.id, { ...r, cost: 0 }), wallMin: r.wallMin, stopped: r.stopped }));
  await writeBlind(outDir, cases, runs);
  const head = '| модель | ревизия | vLLM | JSON | дословно | род | эталонные источники | черновик: ложный флаг / пропущен | проверка: ложные / пропущенные остановки | сбой проверки | медиана, мс | минут | остановка |';
  const md = [head, '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...table.map((t, i) => `| ${t.model} | ${runs[i].model.revision.slice(0, 12)} | ${runs[i].server.engineVersion} | ${t.json} | ${t.verbatim} | ${t.gender} | ${t.coverage} | ${t.draftFalseFlags} / ${t.draftMissedFlags} | ${t.falseStops} / ${t.missedStops} | ${t.checkFailed} | ${t.medianMs} | ${t.wallMin} | ${t.stopped || '—'} |`),
    '', `Настройки: ${Object.entries(SETUP).map(([k, v]) => `${k} ${v}`).join('; ')}`];
  await fs.writeFile(path.join(outDir, 'table.md'), md.join('\n'));
  log({ report: true, models: runs.length });
  return { table };
}

// ── Подменный сервер vLLM для тестов и --dry-run: сеть не нужна ──
export function fakeVllm({ models = Object.keys(LOCAL_MODELS), maxModelLen = CONTEXT, version = '0.0.0-fake', ms = 0, now, onRequest } = {}) {
  return async (url, init) => {
    if (String(url).endsWith('/version')) return { ok: true, json: async () => (version ? { version } : {}) };
    if (String(url).endsWith('/models')) return { ok: true, json: async () => ({ data: models.map((id) => ({ id, root: id, max_model_len: maxModelLen })) }) };
    const b = JSON.parse(init.body);
    const story = (/<story>\n([\s\S]*)\n<\/story>/.exec(b.messages.at(-1).content) || [])[1] || '';
    const safety = b.max_tokens <= 2000;
    onRequest?.({ url: String(url), model: b.model, safety, story, body: b });
    if (ms && now) now.t += ms; // подменные часы: «вызов» длится ms
    const first = story.split(/(?<=[.!?])\s+/)[0] || story;
    const text = safety ? JSON.stringify({ safety_flag: /просыпаться|умереть/.test(story) })
      : JSON.stringify({ title: 'Один день', genre: 'камерное кино', mood: 'quiet', grammatical_gender: 'unknown', safety_flag: false,
        rows: [{ role: 'День', value: 'прошёл', source: first.replace(/[.!?]$/, '') }], post: { text: '', source: '' } });
    return { ok: true, json: async () => ({ model: b.model, choices: [{ finish_reason: 'stop', message: { content: text } }] }) };
  };
}

const arg = (name, dflt) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : dflt; };
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes('--dry-run');
  const outDir = dry ? path.join(ROOT, 'data', 'compare-local-dry') : OUT;
  (process.argv.includes('--report') ? report({ outDir })
    : runLocal({ model: arg('model', ''), url: arg('url', undefined), minutes: arg('minutes', '90'), outDir, fetchImpl: dry ? fakeVllm() : fetch,
      ...(dry ? { weights: async () => ({ 'dry-run': 'нет весов' }) } : {}) }))
    .catch((e) => { console.error(JSON.stringify({ error: e.code || e.name })); process.exit(1); });
}
