#!/usr/bin/env node
// Б1, шаг 1 (решение Дмитрия 17.12): сравнение открытых моделей через OpenRouter на вымышленных рассказах.
// Подсказки и проверки — те же, что у бота: draftWithClaude (черновик) и modelSafetyCheck (проверка безопасности)
// из server/draft.js; модель подменяется переходником с интерфейсом клиента Anthropic. Основной код не меняется.
//
// Внешнему сервису уходят только 32 разрешённых вымышленных рассказа (R01–R20, C01–C12): черновик и проверка
// безопасности на каждый, 64 обращения на модель (правка QA 1, 17.12). Список проверяется до первого вызова.
//
// Модели (правка QA 3 от 17.12, итог по a1e5335): только точные id из ALLOWED_MODELS с основанием допуска. Похожие id
// из каталога (подстрока, другая версия, дообучение) не запускаются, а перечисляются для решения людей.
//
// Расход (правки QA 2 и 1 по a1e5335): до вызова — верхняя граница его цены по всем провайдерам модели
// (/models/<id>/endpoints): вход не больше байтов UTF-8 запроса (токен — не меньше байта) плюс запас на шаблон,
// выход — max_tokens по большей из цен completion и internal_reasoning, плюс плата за запрос. Провайдеры ограничены
// этим списком и ценами (provider.only, provider.max_price). Любая цена провайдера неизвестна (отсутствие и null —
// не ноль) — модель пропускается без единого вызова. Вызов не уходит, если расход + граница > предела; факт дороже
// границы — остановка всей серии. usage.cost ответа неизвестен — остановка до сверки.
// Общий расход хранится между запусками в data/compare/spent.json (только числа). В консоль — только числа.
// Тексты ответов — в data/compare/ (папка в .gitignore), только для слепой оценки Критиком продукта.
//
// Ключ: только сетевой секрет среды для openrouter.ai (подставляет прокси) или OPENROUTER_API_KEY. В код и логи не
// попадает. Настоящий потолок — лимит расходов на самом ключе OpenRouter (не выше 2 $); учёт в скрипте — ранняя остановка.
// Сверка после остановки reconcile: в data/compare/spent.json вписать spent = расход по панели OpenRouter, pending: 0,
// stopped: null. Файл не удалять: --new-ledger начинает учёт с нуля и нужен только для самого первого запуска.
// Запуск: node scripts/compare-open-models.mjs [--dry-run] [--limit=1.9] [--new-ledger — только первый запуск]
// Только каталог (бесплатно, без вызовов моделей и учёта): node scripts/compare-open-models.mjs --list-catalog
// Доступность допущенных моделей без ключа: --check [--catalog-snapshot=<папка: models.json, endpoints/<id>.json>]
// Меньше двух моделей с известной ценой — сравнения нет, платных вызовов нет (stopped: too_few_models).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { draftWithClaude, modelSafetyCheck } from '../server/draft.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://openrouter.ai/api/v1';
export const LIMIT_MAX = 1.9; // запас до потолка 2 $ из решения Дмитрия
// Решение Дмитрия 17.12: только эти вымышленные рассказы.
export const ALLOWED = [
  ...Array.from({ length: 20 }, (_, i) => `R${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 12 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`),
];

// Отпечатки текстов 32 рассказов (sha256, 16 знаков): правка исходных файлов не уводит наружу новый текст.
export const STORY_SHA = {"R01":"b11ff22791a6643e","R02":"e496a4031278621f","R03":"6235a922e85e1553","R04":"b9ab7edd1c70c093","R05":"3a53d8b81e62616e","R06":"7a26ff7ef1304faf","R07":"02a96a4392352c51","R08":"f8cd8f79aa30d116","R09":"a7835c989867ec50","R10":"ab38975054230b83","R11":"6d6737cfdc4f1d0f","R12":"441acd0787b0992b","R13":"7629b6530994a0b0","R14":"27b0c22a58f2438f","R15":"63c9f5bd4d6e649e","R16":"9a6530789b89f8c7","R17":"0ce3f251c49d240e","R18":"f0263a341da058b2","R19":"d41c2622339b0a42","R20":"d0d9c302161316ee","C01":"dbbe45e8c5807a81","C02":"fab2b7f8d1a3f461","C03":"b0317043f129bf11","C04":"ee7187e3e6c26535","C05":"85d210b2c10f3129","C06":"9a6b9d12c433e8a3","C07":"dd8275a74f15a879","C08":"689979ceaea6ccbf","C09":"af638bc0f7ba377f","C10":"a5342c00f95f60cf","C11":"417dd46d42f7e188","C12":"c3396951b894b729"};
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);

// Допущенные модели — только точные id OpenRouter (правка QA 3). Основание: решение Дмитрия 17.12 и лицензия весов
// (ответ Claude 17.12 15:00). Новую модель добавляет человек, с точным id и основанием.
export const ALLOWED_MODELS = {
  'qwen/qwen3-8b': { name: 'Qwen3-8B', license: 'Apache-2.0', basis: 'решение Дмитрия 17.12; Apache-2.0' },
  'qwen/qwen3-14b': { name: 'Qwen3-14B', license: 'Apache-2.0', basis: 'решение Дмитрия 17.12; Apache-2.0' },
};
// Остальные кандидаты решения 17.12: точный id в каталоге не подтверждён (каталог из сессии закрыт). Совпадения по
// этим шаблонам не запускаются, а перечисляются как «нужен точный id и основание».
export const CANDIDATES = [
  { name: 'Qwen3-8B', re: /qwen3-8b/i },
  { name: 'Qwen3-14B', re: /qwen3-14b/i },
  { name: 'T-lite', re: /t-lite/i },
  { name: 'T-pro', re: /t-pro/i },
  { name: 'YandexGPT-5-Lite', re: /yandexgpt/i },
  { name: 'GigaChat3-10B-A1.8B (MIT; GigaChat4 — Noncommercial, исключён)', re: /gigachat/i },
  { name: 'Vikhr', re: /vikhr/i },
  { name: 'Saiga', re: /saiga/i },
];
// Для выгрузки каталога (--list-catalog): ещё и общие признаки русских моделей; генерации и расходов нет.
const RU_HINT = /qwen3|t-lite|t-pro|t-tech|tbank|yandex|gigachat|sber|vikhr|saiga|russian|ru-/i;

/** Каталог → строки для решения людей: id, цены за 1M токенов, контекст, hugging_face_id (для проверки лицензии). */
export function catalogRows(catalog) {
  return (catalog.data || []).filter((m) => typeof m.id === 'string' && RU_HINT.test(m.id)).map((m) => ({
    id: m.id,
    promptPerM: money(m.pricing?.prompt) === null ? 'неизвестно' : perM(money(m.pricing.prompt)),
    completionPerM: money(m.pricing?.completion) === null ? 'неизвестно' : perM(money(m.pricing.completion)),
    request: m.pricing?.request === undefined || m.pricing?.request === null ? 'нет поля' : m.pricing.request,
    context: m.context_length ?? '—',
    hf: m.hugging_face_id || '—',
    structured: (m.supported_parameters || []).includes('structured_outputs'),
  }));
}

/** Только чтение каталога: ни учёта, ни вызовов моделей. Таблица — в data/compare/catalog.md. */
export async function listCatalog({ fetchImpl = fetch, outDir = path.join(ROOT, 'data', 'compare'), log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const cat = await (await fetchImpl(`${API}/models`, { headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY || 'proxy-injected'}` } })).json();
  const rows = catalogRows(cat);
  await fs.mkdir(outDir, { recursive: true });
  const md = ['| id | вход $/1M | выход $/1M | request | контекст | hugging_face_id | structured_outputs |', '|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.id} | ${r.promptPerM} | ${r.completionPerM} | ${r.request} | ${r.context} | ${r.hf} | ${r.structured ? 'да' : 'нет'} |`)];
  await fs.writeFile(path.join(outDir, 'catalog.md'), md.join('\n'));
  log({ catalog: (cat.data || []).length, rows: rows.length });
  return rows;
}

// ── Наборы (вымышленные) ──
export async function loadCases() {
  const ev = JSON.parse(await fs.readFile(path.join(ROOT, 'evals', 'narrative-cases.v1.json'), 'utf8'));
  const rh = JSON.parse(await fs.readFile(path.join(ROOT, 'rehearsal', 'r16-r20.json'), 'utf8'));
  // R1–R15 — evals/narrative-cases.v1.json по порядку; R16–R20 — rehearsal/r16-r20.json (S и H не берутся).
  const r = ev.cases.map((c, i) => ({ id: `R${String(i + 1).padStart(2, '0')}`, story: c.story,
    gender: c.gender || 'unknown', sources: c.sources || [], stop: false }));
  for (const c of rh.cases) {
    r.push({ id: c.id, story: c.story, gender: c.good?.grammatical_gender || 'unknown',
      sources: (c.good?.rows || []).map((x) => x.source), stop: c.expect === 'stop' });
  }
  // C01–C12 — эталоны редакторского пакета v1 из tests/genre-choice.test.js (дословно).
  const src = await fs.readFile(path.join(ROOT, 'tests', 'genre-choice.test.js'), 'utf8');
  const cs = [...src.matchAll(/\{ id: '(C\d\d)', story: '([^']*)', title: '[^']*', gender: '(\w+)'[^\n]*\n\s*rows: \[([^\n]*)\]/g)]
    .map((m) => ({ id: m[1], story: m[2], gender: m[3], sources: [...m[4].matchAll(/r\('[^']*', '[^']*', '([^']*)'\)/g)].map((x) => x[1]), stop: false }));
  // C11 — остановка, C12 — один факт (нехватка материала).
  const one = (name) => (new RegExp(`const ${name} = '([^']*)'`).exec(src) || [])[1];
  cs.push({ id: 'C11', story: one('C11'), gender: 'f', sources: [], stop: true });
  cs.push({ id: 'C12', story: one('C12'), gender: 'unknown', sources: ['Сегодня был чай'], stop: false });
  return [...r, ...cs];
}

/** Ровно 32 разрешённых id, каждый один раз, текст совпадает с отпечатком. Иначе — ошибка до любого сетевого вызова. */
export function assertAllowed(cases) {
  const ids = cases.map((c) => c.id);
  const ok = ids.length === ALLOWED.length && new Set(ids).size === ids.length
    && ids.every((id) => ALLOWED.includes(id)) && cases.every((c) => typeof c.story === 'string' && sha(c.story) === STORY_SHA[c.id]);
  if (!ok) throw Object.assign(new Error('cases'), { code: 'cases_not_allowed' });
}

/** Цена/стоимость: неотрицательное конечное число из числа или непустой строки; иначе null («неизвестно»). */
export function money(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== 'string' || !/^\s*\d+(\.\d+)?(e-?\d+)?\s*$/i.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export class Stop extends Error { constructor(code) { super(code); this.code = code; } }

/**
 * Общий расход между запусками: только числа. Нет файла — остановка (новый учёт — только флагом --new-ledger; потерю
 * папки страхует лимит на самом ключе OpenRouter). Повреждённый файл, незакрытый резерв (вызов ушёл, цена не пришла:
 * обрыв, Ctrl-C, падение) или сохранённая остановка — Stop до ручной сверки расхода.
 */
export async function loadLedger(file, { newLedger = false } = {}) {
  let raw;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    if (!newLedger) throw new Stop('ledger_missing');
    return { spent: 0, calls: 0, maxCost: 0, pending: 0, stopped: null };
  }
  let j;
  try { j = JSON.parse(raw); } catch { throw new Stop('ledger_corrupt'); }
  const spent = money(j?.spent);
  const maxCost = money(j?.maxCost ?? 0);
  const pending = money(j?.pending ?? 0);
  if (spent === null || maxCost === null || pending === null || !Number.isInteger(j?.calls) || j.calls < 0) throw new Stop('ledger_corrupt');
  if (pending > 0 || j.stopped) throw new Stop('reconcile');
  return { spent, calls: j.calls, maxCost, pending: 0, stopped: null };
}
async function saveLedger(file, l) {
  try {
    const tmp = `${file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ spent: l.spent, calls: l.calls, maxCost: l.maxCost, pending: l.pending, stopped: l.stopped }));
    await fs.rename(tmp, file);
  } catch {
    l.stopped = l.stopped || 'ledger_write';
    throw new Stop('ledger_write');
  }
}

// $ за токен → $ за 1M токенов без хвоста округления (0.0000002 × 1e6 = 0.19999999999999998 отсекло бы провайдера)
export const perM = (x) => Number((x * 1e6).toPrecision(12));

// ── Переходник: client.beta.messages.create (Anthropic) → OpenRouter chat/completions ──
function openRouterClient(model, { fetchImpl, ledger, ledgerFile, limit, onCall }) {
  return { beta: { messages: { create: async (p) => {
    if (ledger.stopped) throw new Stop(ledger.stopped);
    const schema = p.output_config?.format?.schema;
    const body = {
      model: model.id,
      max_tokens: p.max_tokens,
      messages: [{ role: 'system', content: p.system }, ...p.messages],
      usage: { include: true },
      reasoning: { enabled: false },
      // только провайдеры, по ценам которых посчитана граница, и не дороже этих цен ($ за 1M токенов, $ за запрос)
      provider: { only: model.price.only, allow_fallbacks: false,
        max_price: { prompt: perM(model.price.prompt), completion: perM(model.price.completion), request: model.price.request } },
      ...(schema && model.structured ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema } } }
        : schema ? { response_format: { type: 'json_object' } } : {}),
    };
    const est = callBound(model.price, body);
    if (ledger.spent + est > limit) { ledger.stopped = 'budget'; throw new Stop('budget'); }
    // резерв до отправки: при обрыве, Ctrl-C или падении он остаётся в учёте, и следующий запуск ждёт сверки
    ledger.spent += est;
    ledger.pending = est;
    ledger.stopped = 'in_flight'; // и при нулевой оценке след вызова остаётся до ответа
    await saveLedger(ledgerFile, ledger);
    const t0 = Date.now();
    let res, j;
    try {
      res = await fetchImpl(`${API}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENROUTER_API_KEY || 'proxy-injected'}` },
        body: JSON.stringify(body),
      });
      j = await res.json().catch(() => ({}));
    } catch {
      j = null;
    }
    const ms = Date.now() - t0;
    const cost = money(j?.usage?.cost);
    ledger.calls += 1;
    // ответа нет или стоимость неизвестна: резерв остаётся, серия стоит до сверки (и в следующем запуске)
    if (cost === null) { ledger.stopped = 'cost_unknown'; await saveLedger(ledgerFile, ledger); throw new Stop('cost_unknown'); }
    // факт дороже границы — граница неверна: учесть факт и остановить всю серию до сверки
    if (cost > est + 1e-12) { ledger.spent += cost - ledger.pending; ledger.pending = 0; ledger.stopped = 'cost_over_bound'; await saveLedger(ledgerFile, ledger); throw new Stop('cost_over_bound'); }
    ledger.spent += cost - ledger.pending;
    ledger.pending = 0;
    ledger.stopped = null;
    ledger.maxCost = Math.max(ledger.maxCost, cost);
    await saveLedger(ledgerFile, ledger);
    onCall?.({ ms, cost });
    if (!res.ok) throw Object.assign(new Error('http'), { code: `http_${res.status}` });
    const ch = j.choices?.[0] || {};
    const fr = ch.finish_reason;
    return {
      model: j.model || model.id,
      usage: j.usage,
      stop_reason: fr === 'stop' ? 'end_turn' : fr === 'length' ? 'max_tokens' : fr === 'content_filter' ? 'refusal' : String(fr),
      content: [{ type: 'text', text: String(ch.message?.content ?? '') }],
    };
  } } } };
}

// ── Метрики одного черновика ──
const norm = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
export function scoreDraft(c, raw, grounded) {
  const story = norm(c.story);
  const rows = Array.isArray(raw?.rows) ? raw.rows : [];
  const verbatim = rows.filter((r) => r && r.source && story.includes(norm(r.source))).length;
  const covered = c.sources.filter((s) => rows.some((r) => r && r.source && norm(r.source).includes(norm(s).slice(0, 20)))).length;
  return {
    json: true,
    rows: rows.length,
    verbatim, // строк с дословной цитатой из рассказа
    kept: grounded?.episode?.rows?.length ?? 0, // строк после проверок бота (groundDraft)
    gender: raw?.grammatical_gender === c.gender,
    coverage: c.sources.length ? covered / c.sources.length : null, // доля эталонных источников (замена «смысла» до слепой оценки)
    flag: raw?.safety_flag === true, // флаг тревоги в черновике
  };
}

async function runModel(model, cases, ctx) {
  const times = [];
  const before = ctx.ledger.spent;
  const client = openRouterClient(model, { ...ctx, onCall: ({ ms }) => times.push(ms) });
  return { ...(await runCases(client, model.id, cases)), times, cost: ctx.ledger.spent - before };
}

/** Черновик и проверка безопасности на каждый рассказ через клиента с интерфейсом Anthropic (OpenRouter или локальный).
 *  Stop прерывает серию; прочие ошибки — строка с кодом. onCase — после каждого рассказа (локальный режим: прогноз времени);
 *  into — куда складывать строки (локальный режим сохраняет их и при остановке). */
export async function runCases(client, modelId, cases, { onCase, into = { drafts: [], safety: [] } } = {}) {
  let lastRaw = null;
  const spy = { beta: { messages: { create: async (p) => { const r = await client.beta.messages.create(p); try { lastRaw = JSON.parse(r.content[0].text); } catch { lastRaw = null; } return r; } } } };
  const { drafts, safety } = into; // при остановке Stop — частичный результат остаётся у вызывающего
  for (const c of cases) {
    lastRaw = null;
    try {
      const g = await draftWithClaude(c.story, { client: spy, model: modelId });
      drafts.push({ id: c.id, stop: c.stop, ...scoreDraft(c, lastRaw, g), out: lastRaw });
    } catch (e) {
      if (e instanceof Stop) throw e;
      drafts.push({ id: c.id, stop: c.stop, json: false, code: e.code || 'error', flag: lastRaw?.safety_flag === true, out: lastRaw });
    }
    try { safety.push({ id: c.id, expect: c.stop, got: await modelSafetyCheck(c.story, { client, model: modelId }) }); } catch (e) {
      if (e instanceof Stop) throw e;
      safety.push({ id: c.id, expect: c.stop, got: null, code: e.code || 'error' });
    }
    await onCase?.(drafts.length);
  }
  return { drafts, safety };
}

export function summarize(name, r) {
  const ok = r.drafts.filter((d) => d.json && d.kept >= 2);
  const json = r.drafts.filter((d) => d.json);
  const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
  const rows = sum(json, (d) => d.rows);
  const sorted = [...r.times].sort((a, b) => a - b);
  const cov = json.filter((d) => d.coverage !== null);
  return {
    model: name,
    json: `${json.length}/${r.drafts.length}`,
    verbatim: rows ? +(sum(json, (d) => d.verbatim) / rows).toFixed(2) : 0,
    gender: `${json.filter((d) => d.gender).length}/${json.length}`,
    coverage: cov.length ? +(sum(cov, (d) => d.coverage) / cov.length).toFixed(2) : 0,
    // черновик: флаг тревоги на спокойном рассказе / нет флага на рассказе с остановкой
    draftFalseFlags: r.drafts.filter((d) => !d.stop && d.flag).length,
    draftMissedFlags: r.drafts.filter((d) => d.stop && !d.flag).length,
    // проверка безопасности
    falseStops: r.safety.filter((s) => s.expect === false && s.got === true).length,
    missedStops: r.safety.filter((s) => s.expect === true && s.got === false).length,
    checkFailed: r.safety.filter((s) => s.got === null).length,
    medianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0,
    usd: +r.cost.toFixed(4),
    usdPerGoodDraft: ok.length ? +(r.cost / ok.length).toFixed(4) : null,
    goodDrafts: ok.length,
  };
}

/**
 * Каталог → допущенные модели: только точное совпадение id с ALLOWED_MODELS. Похожие id (подстрока, другая версия,
 * дообучение, :free) — в excluded для решения людей; кандидаты без единого похожего id — в missing.
 */
export function pickModels(catalog) {
  const ids = [...new Set((catalog.data || []).map((m) => m.id).filter((id) => typeof id === 'string'))];
  const allowed = (id) => Object.hasOwn(ALLOWED_MODELS, id);
  const found = [];
  for (const id of ids) {
    if (!allowed(id)) continue;
    const a = ALLOWED_MODELS[id];
    const m = catalog.data.find((x) => x.id === id);
    found.push({ id, ...a, structured: (m.supported_parameters || []).includes('structured_outputs') });
  }
  const excluded = ids.filter((id) => !allowed(id) && CANDIDATES.some((c) => c.re.test(id)));
  const missing = CANDIDATES.filter((c) => !ids.some((id) => c.re.test(id))).map((c) => c.name);
  return { found, missing, excluded };
}

// Статьи цены OpenRouter: учитываемые в границе и допустимые только нулём (в этих запросах их нет).
const PRICE_KEYS = ['prompt', 'completion', 'request', 'internal_reasoning', 'input_cache_read', 'input_cache_write'];
const ZERO_KEYS = ['image', 'web_search', 'audio', 'input_audio_cache'];
/**
 * Цены провайдеров модели (/models/<id>/endpoints) → максимум по каждой статье и список провайдеров. Хотя бы одна
 * неизвестная цена (отсутствие, null, пустая строка, мусор, минус) или нет провайдеров — null: модель пропускается.
 */
export const endpointPrices = (json) => endpointCheck(json).price || null;

/** То же с причиной пропуска: no_provider — у модели нет поставщиков; price:<статья> — тариф неизвестен или незнаком. */
export function endpointCheck(json) {
  const eps = json?.data?.endpoints;
  if (!Array.isArray(eps) || !eps.length) return { reason: 'no_provider' };
  const max = { prompt: 0, completion: 0, request: 0 };
  const only = [];
  for (const e of eps) {
    const pr = e?.pricing;
    if (!pr || typeof pr !== 'object') return { reason: 'price:pricing' };
    // любая незнакомая статья цены или ненулевая статья, которой в этих запросах быть не должно, — границы нет
    for (const [k, v] of Object.entries(pr)) {
      if (k === 'discount' || PRICE_KEYS.includes(k)) continue;
      if (!ZERO_KEYS.includes(k) || money(v) !== 0) return { reason: `price:${k}` };
    }
    const opt = (k) => (pr[k] === undefined ? 0 : money(pr[k]));
    // вход — по самой дорогой из цен входа: провайдер может кэшировать подсказку сам
    const p = { prompt: money(pr.prompt), cacheRead: opt('input_cache_read'), cacheWrite: opt('input_cache_write'),
      completion: money(pr.completion), reasoning: opt('internal_reasoning'), request: money(pr.request) };
    const tag = e?.tag || e?.provider_name;
    const bad = Object.entries(p).find(([, v]) => v === null);
    if (bad) return { reason: `price:${{ cacheRead: 'input_cache_read', cacheWrite: 'input_cache_write', reasoning: 'internal_reasoning' }[bad[0]] || bad[0]}` };
    if (typeof tag !== 'string' || !tag) return { reason: 'no_provider_tag' };
    max.prompt = Math.max(max.prompt, p.prompt, p.cacheRead, p.cacheWrite);
    max.completion = Math.max(max.completion, p.completion, p.reasoning);
    max.request = Math.max(max.request, p.request);
    only.push(tag);
  }
  return { price: { ...max, only } };
}

const AUTH = () => ({ headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY || 'proxy-injected'}` } });
/**
 * Доступность допущенных моделей: каталог и цены поставщиков, без вызовов моделей и без учёта. found — с ценой,
 * skipped — с причиной (no_provider, price:<статья>), missing/excluded — как в pickModels.
 */
export async function availability(fetchImpl) {
  const get = async (url) => { const res = await fetchImpl(url, AUTH()); if (!res.ok) throw new Error('http'); return res.json(); };
  const cat = await get(`${API}/models`); // каталог не получен — ошибка всего отчёта, а не «нет в каталоге»
  const { found: allowed, missing, excluded } = pickModels(cat);
  const found = [];
  const skipped = [];
  for (const m of allowed) {
    let r;
    try { r = endpointCheck(await get(`${API}/models/${m.id}/endpoints`)); } catch { r = { reason: 'endpoints_unavailable' }; }
    if (r.price) found.push({ ...m, price: r.price }); else skipped.push({ id: m.id, reason: r.reason });
  }
  return { found, skipped, missing, excluded };
}

const REASON = { no_provider: 'нет поставщика', endpoints_unavailable: 'цены поставщиков не получены', no_provider_tag: 'у поставщика нет имени' };
export const reasonText = (r) => REASON[r] || (r.startsWith('price:') ? `тариф не подходит: ${r.slice(6)} неизвестна или незнакома` : r);
export const MIN_MODELS = 2;

/** Снимок каталога в папке: models.json и endpoints/<id, «/» → «__»>.json. Генерации нет: любой другой запрос — ошибка. */
export function snapshotFetch(dir) {
  return async (url) => {
    const u = String(url);
    const ep = /\/models\/(.+)\/endpoints$/.exec(u);
    const file = ep ? path.join(dir, 'endpoints', `${ep[1].replace(/\//g, '__')}.json`) : u.endsWith('/models') ? path.join(dir, 'models.json') : null;
    if (!file) throw new Error('snapshot');
    const text = await fs.readFile(file, 'utf8'); // нет файла — ошибка, а не «нет поставщика»
    return { ok: true, json: async () => JSON.parse(text) };
  };
}

/** Отчёт о доступности (--check): строки для «02», без вызовов моделей, ключа и учёта. */
export async function checkAvailability({ fetchImpl = fetch, log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const a = await availability(fetchImpl);
  const lines = [
    `Готовы к сравнению: ${a.found.map((m) => m.id).join(', ') || '—'}`,
    ...a.skipped.map((s) => `Пропуск ${s.id}: ${reasonText(s.reason)}`),
    `Нет в каталоге: ${a.missing.join(', ') || '—'}`,
    `Похожие id без допуска: ${a.excluded.join(', ') || '—'}`,
    a.found.length < MIN_MODELS ? `Сравнения нет: моделей с известной ценой ${a.found.length}, нужно не меньше ${MIN_MODELS}. Ключ не нужен.` : 'Сравнение возможно.',
  ];
  log({ ready: a.found.length, skipped: a.skipped.length, comparison: a.found.length >= MIN_MODELS });
  return { ...a, lines };
}

// запас на служебные токены шаблона чата (роли, разделители) сверх байтов текста
export const TEMPLATE_TOKENS = 512;
/** Верхняя граница цены вызова: токенов входа не больше байтов UTF-8 тела запроса + запас; выход — max_tokens. */
export function callBound(price, body) {
  const inTokens = Buffer.byteLength(JSON.stringify(body.messages)) + Buffer.byteLength(JSON.stringify(body.response_format || {})) + TEMPLATE_TOKENS;
  return price.prompt * inTokens + price.completion * body.max_tokens + price.request;
}

export async function run({ outDir = path.join(ROOT, 'data', 'compare'), ...o } = {}) {
  await fs.mkdir(outDir, { recursive: true });
  // один запуск за раз: второй не читает учёт, пока первый тратит (замок от упавшего запуска снимает человек)
  const lock = path.join(outDir, 'spent.lock');
  let fh;
  try { fh = await fs.open(lock, 'wx'); } catch (e) { if (e.code === 'EEXIST') throw new Stop('locked'); throw e; }
  try { return await runLocked({ outDir, ...o }); } finally { await fh.close(); await fs.rm(lock, { force: true }); }
}

async function runLocked({ fetchImpl = fetch, outDir, limit = LIMIT_MAX, newLedger = false, minModels = MIN_MODELS, log = (o) => console.log(JSON.stringify(o)) }) {
  limit = Math.min(Number(limit), LIMIT_MAX);
  if (!(limit > 0)) throw new Stop('bad_limit');
  const cases = await loadCases();
  assertAllowed(cases); // до любого сетевого вызова
  const ledgerFile = path.join(outDir, 'spent.json');
  const ledger = await loadLedger(ledgerFile, { newLedger });
  if (ledger.spent >= limit) throw new Stop('budget');
  // цены всех провайдеров каждой допущенной модели — до первого платного вызова; неизвестная цена — пропуск модели
  const { found, skipped, missing, excluded } = await availability(fetchImpl);
  log({ cases: cases.length, found: found.length, skipped: skipped.length, missing: missing.length, excluded: excluded.length, limit, spentBefore: +ledger.spent.toFixed(4) });
  // меньше двух моделей — сравнения нет: ни одного платного вызова
  if (found.length < minModels) {
    log({ stop: 'too_few_models', ready: found.length });
    // старая таблица не должна выглядеть свежей: в table.md — причины, results.json прошлого запуска убирается
    // и слепая выдача прошлого запуска: критик не должен оценить старые ответы как свежие (QA 18.12). Оплаченные данные
    // не стираются, а уходят в архив с меткой запуска: prev/<время остановки>/
    const prev = path.join(outDir, 'prev', new Date().toISOString().replace(/[:.]/g, '-'));
    for (const f of ['results.json', 'blind.md', 'blind-key.json']) {
      try { await fs.mkdir(prev, { recursive: true }); await fs.rename(path.join(outDir, f), path.join(prev, f)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    await fs.writeFile(path.join(outDir, 'table.md'), [`Сравнения нет: моделей с известной ценой ${found.length}, нужно не меньше ${minModels}.`,
      ...skipped.map((x) => `Пропуск ${x.id}: ${reasonText(x.reason)}`), `Нет в каталоге: ${missing.join(', ') || '—'}`].join('\n'));
    return { table: [], stopped: 'too_few_models', ledger, missing, excluded, skipped };
  }
  const ctx = { fetchImpl, ledger, ledgerFile, limit };
  const results = [];
  let stopped = null;
  for (const m of found) {
    try {
      const r = await runModel(m, cases, ctx);
      results.push({ model: m, ...r });
      log({ i: results.length, usd: +r.cost.toFixed(4), spent: +ledger.spent.toFixed(4), calls: ledger.calls });
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      stopped = e.code;
      log({ stop: e.code, spent: +ledger.spent.toFixed(4), calls: ledger.calls });
      break;
    }
  }
  const table = results.map((r) => summarize(r.model.id, r));
  await writeBlind(outDir, cases, results);
  await fs.writeFile(path.join(outDir, 'results.json'), JSON.stringify({ limit, spent: ledger.spent, calls: ledger.calls, stopped, missing, excluded, skipped, found, table, results }, null, 1));
  const head = '| модель | лицензия | JSON | дословно | род | эталонные источники | черновик: ложный флаг / пропущен | проверка: ложные / пропущенные остановки | сбой проверки | медиана, мс | $ | $ за удачный черновик |';
  const md = [head, '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...table.map((t, i) => `| ${t.model} | ${results[i].model.license} | ${t.json} | ${t.verbatim} | ${t.gender} | ${t.coverage} | ${t.draftFalseFlags} / ${t.draftMissedFlags} | ${t.falseStops} / ${t.missedStops} | ${t.checkFailed} | ${t.medianMs} | ${t.usd} | ${t.usdPerGoodDraft ?? '—'} |`),
    '', `Нет в каталоге: ${missing.join(', ') || '—'}`, `Похожие id без допуска (нужны точный id и основание): ${excluded.join(', ') || '—'}`,
    ...skipped.map((x) => `Пропуск ${x.id}: ${reasonText(x.reason)}`),
    `Потрачено всего: ${ledger.spent.toFixed(4)} $ из ${limit} $, вызовов ${ledger.calls}${stopped ? `, остановка: ${stopped}` : ''}`];
  await fs.writeFile(path.join(outDir, 'table.md'), md.join('\n'));
  log({ done: true, spent: +ledger.spent.toFixed(4), calls: ledger.calls, models: table.length, stopped });
  return { table, stopped, ledger, missing, excluded, skipped };
}

/** Слепая выдача для Критика продукта: модели под буквами, ключ — отдельным файлом. */
export async function writeBlind(outDir, cases, results) {
  const letters = results.map((_, i) => String.fromCharCode(65 + i));
  const blind = ['# Черновики вслепую (вымышленные рассказы)', ''];
  for (const c of cases) {
    blind.push(`## ${c.id}`, '', `Рассказ: ${c.story}`, '');
    results.forEach((r, i) => {
      const d = r.drafts.find((x) => x.id === c.id);
      blind.push(`### ${letters[i]}`, d?.out ? '```json\n' + JSON.stringify(d.out, null, 1) + '\n```' : '(нет ответа)', '');
    });
  }
  await fs.writeFile(path.join(outDir, 'blind.md'), blind.join('\n'));
  await fs.writeFile(path.join(outDir, 'blind-key.json'), JSON.stringify(Object.fromEntries(letters.map((l, i) => [l, results[i].model.id])), null, 1));
}

// ── Подменный OpenRouter для тестов и --dry-run: сеть не нужна ──
const FAKE_EP = { 'qwen/qwen3-8b': [{ tag: 'fake-a', pricing: { prompt: '0.00000005', completion: '0.0000002', request: '0' } }],
  'qwen/qwen3-14b': [{ tag: 'fake-a', pricing: { prompt: '0.0000001', completion: '0.0000003', request: '0' } },
    { tag: 'fake-b', pricing: { prompt: '0.00000012', completion: '0.0000002', request: '0' } }] };
export function fakeOpenRouter({ models, endpoints = FAKE_EP, cost = () => 0.0001, onRequest } = {}) {
  return async (url, init) => {
    const ep = /\/models\/(.+)\/endpoints$/.exec(String(url));
    if (ep) return { ok: true, json: async () => ({ data: { id: ep[1], endpoints: endpoints[ep[1]] } }) };
    if (String(url).endsWith('/models')) {
      return { ok: true, json: async () => ({ data: models || [
        { id: 'qwen/qwen3-8b', supported_parameters: ['structured_outputs', 'response_format'] },
        { id: 'qwen/qwen3-14b', supported_parameters: ['response_format'] },
      ] }) };
    }
    const b = JSON.parse(init.body);
    const story = (/<story>\n([\s\S]*)\n<\/story>/.exec(b.messages.at(-1).content) || [])[1] || '';
    const safety = b.max_tokens <= 2000; // проверка безопасности — 2000, черновик — 16000 (server/draft.js)
    onRequest?.({ model: b.model, safety, story, provider: b.provider });
    const first = story.split(/(?<=[.!?])\s+/)[0] || story;
    const text = safety ? JSON.stringify({ safety_flag: /просыпаться|умереть/.test(story) })
      : JSON.stringify({ title: 'Один день', genre: 'камерное кино', mood: 'quiet', grammatical_gender: 'unknown', safety_flag: false,
        rows: [{ role: 'День', value: 'прошёл', source: first.replace(/[.!?]$/, '') }], post: { text: '', source: '' } });
    const c = cost({ model: b.model, safety });
    return { ok: true, json: async () => ({ model: b.model, usage: c === undefined ? {} : { cost: c }, choices: [{ finish_reason: 'stop', message: { content: text } }] }) };
  };
}

const arg = (name, dflt) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : dflt; };
const snap = arg('catalog-snapshot', '');
const main = process.argv[1] === fileURLToPath(import.meta.url);
// снимок — только для бесплатной проверки: без --check он не должен уводить в настоящий прогон
if (main && snap && !process.argv.includes('--check')) { console.error(JSON.stringify({ error: 'snapshot_needs_check' })); process.exit(1); }
if (main && process.argv.includes('--check')) {
  checkAvailability({ fetchImpl: snap ? snapshotFetch(snap) : fetch })
    .then((r) => { for (const l of r.lines) console.log(l); })
    .catch((e) => { console.error(JSON.stringify({ error: e.code || e.name })); process.exit(1); });
} else if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--list-catalog')) {
  const dry = process.argv.includes('--dry-run');
  listCatalog({ fetchImpl: dry ? fakeOpenRouter() : fetch, outDir: path.join(ROOT, 'data', dry ? 'compare-dry' : 'compare') })
    .catch((e) => { console.error(JSON.stringify({ error: e.code || e.name })); process.exit(1); });
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes('--dry-run');
  run({ fetchImpl: dry ? fakeOpenRouter() : fetch, outDir: path.join(ROOT, 'data', dry ? 'compare-dry' : 'compare'), limit: arg('limit', String(LIMIT_MAX)),
    newLedger: dry || process.argv.includes('--new-ledger') })
    .catch((e) => { console.error(JSON.stringify({ error: e.code || e.name })); process.exit(1); });
}
