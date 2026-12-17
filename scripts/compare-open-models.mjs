#!/usr/bin/env node
// Б1, шаг 1 (решение Дмитрия 17.12): сравнение открытых моделей через OpenRouter на вымышленных рассказах.
// Подсказки и проверки — те же, что у бота: draftWithClaude (черновик) и modelSafetyCheck (проверка безопасности)
// из server/draft.js; модель подменяется переходником с интерфейсом клиента Anthropic. Основной код не меняется.
//
// Внешнему сервису уходят только 32 разрешённых вымышленных рассказа (R01–R20, C01–C12): черновик и проверка
// безопасности на каждый, 64 обращения на модель (правка QA 1, 17.12). Список проверяется до первого вызова.
//
// Расход (правка QA 2): цена модели и usage.cost ответа должны быть известны (неотрицательное число; явный 0 — ноль,
// отсутствие или мусор — «неизвестно»). Неизвестная стоимость останавливает всю серию до сверки. Вызов не начинается,
// если оценка его стоимости выводит общий расход за предел (1.9 $, потолок 2 $ на все модели и все запуски).
// Общий расход хранится между запусками в data/compare/spent.json (только числа). В консоль — только числа.
// Тексты ответов — в data/compare/ (папка в .gitignore), только для слепой оценки Критиком продукта.
//
// Ключ: только сетевой секрет среды для openrouter.ai (подставляет прокси) или OPENROUTER_API_KEY. В код и логи не
// попадает. Запуск: node scripts/compare-open-models.mjs [--dry-run] [--limit=1.9]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { draftWithClaude, modelSafetyCheck } from '../server/draft.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://openrouter.ai/api/v1';
export const HARD_CAP = 2;
// Решение Дмитрия 17.12: только эти вымышленные рассказы.
export const ALLOWED = [
  ...Array.from({ length: 20 }, (_, i) => `R${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 12 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`),
];

// Кандидаты (решение 17.12; лицензии — ответ Claude 17.12 15:00). Ищутся в каталоге по id.
export const CANDIDATES = [
  { name: 'Qwen3-8B', re: /qwen3-8b/i, license: 'Apache-2.0' },
  { name: 'Qwen3-14B', re: /qwen3-14b/i, license: 'Apache-2.0' },
  { name: 'T-lite', re: /t-lite/i, license: 'по карточке модели' },
  { name: 'T-pro', re: /t-pro/i, license: 'по карточке модели' },
  { name: 'YandexGPT-5-Lite', re: /yandexgpt-?5-?lite/i, license: 'по карточке модели' },
  { name: 'GigaChat3-10B-A1.8B', re: /gigachat-?3-10b/i, license: 'MIT' },
  { name: 'Vikhr', re: /vikhr/i, license: 'по карточке модели' },
];
// Другие GigaChat (в том числе GigaChat4, Noncommercial License) — исключены без отдельного решения Дмитрия.
const EXCLUDED = /gigachat/i;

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

/** Ровно 32 разрешённых id, каждый один раз, у каждого есть текст. Иначе — ошибка до любого сетевого вызова. */
export function assertAllowed(cases) {
  const ids = cases.map((c) => c.id);
  const ok = ids.length === ALLOWED.length && new Set(ids).size === ids.length
    && ids.every((id) => ALLOWED.includes(id)) && cases.every((c) => typeof c.story === 'string' && c.story.length > 0);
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

/** Общий расход между запусками: только числа. Повреждённый файл — остановка, а не обнуление. */
export async function loadLedger(file) {
  let raw;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { spent: 0, calls: 0, maxCost: 0 }; throw e; }
  let j;
  try { j = JSON.parse(raw); } catch { throw new Stop('ledger_corrupt'); }
  const spent = money(j?.spent);
  const maxCost = j.maxCost === undefined ? 0 : money(j.maxCost);
  if (spent === null || maxCost === null || !Number.isInteger(j?.calls) || j.calls < 0) throw new Stop('ledger_corrupt');
  return { spent, calls: j.calls, maxCost };
}
const saveLedger = async (file, l) => {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ spent: l.spent, calls: l.calls, maxCost: l.maxCost || 0 }));
  await fs.rename(tmp, file);
};

// ── Переходник: client.beta.messages.create (Anthropic) → OpenRouter chat/completions ──
function openRouterClient(model, { fetchImpl, ledger, ledgerFile, limit, onCall }) {
  return { beta: { messages: { create: async (p) => {
    if (ledger.stopped) throw new Stop(ledger.stopped);
    // оценка сверху: символы/2 ≈ токены входа (русский текст), max_tokens — выход
    const inChars = JSON.stringify(p.messages).length + (p.system || '').length;
    // и не меньше самого дорогого уже оплаченного вызова: оценка по тарифу может быть ниже факта
    const est = Math.max(model.price.prompt * inChars / 2 + model.price.completion * p.max_tokens, ledger.maxCost || 0);
    if (ledger.spent + est > limit) { ledger.stopped = 'budget'; throw new Stop('budget'); }
    const schema = p.output_config?.format?.schema;
    const body = {
      model: model.id,
      max_tokens: p.max_tokens,
      messages: [{ role: 'system', content: p.system }, ...p.messages],
      usage: { include: true },
      reasoning: { enabled: false },
      ...(schema && model.structured ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema } } }
        : schema ? { response_format: { type: 'json_object' } } : {}),
    };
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
      // ответа нет — стоимость неизвестна: дальше ни одного запроса до сверки
      ledger.stopped = 'cost_unknown';
      throw new Stop('cost_unknown');
    }
    const ms = Date.now() - t0;
    const cost = money(j?.usage?.cost);
    ledger.calls += 1;
    if (cost === null) { ledger.stopped = 'cost_unknown'; await saveLedger(ledgerFile, ledger); throw new Stop('cost_unknown'); }
    ledger.spent += cost;
    ledger.maxCost = Math.max(ledger.maxCost || 0, cost);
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
  let lastRaw = null;
  const spy = { beta: { messages: { create: async (p) => { const r = await client.beta.messages.create(p); try { lastRaw = JSON.parse(r.content[0].text); } catch { lastRaw = null; } return r; } } } };
  const drafts = [];
  const safety = [];
  for (const c of cases) {
    lastRaw = null;
    try {
      const g = await draftWithClaude(c.story, { client: spy, model: model.id });
      drafts.push({ id: c.id, stop: c.stop, ...scoreDraft(c, lastRaw, g), out: lastRaw });
    } catch (e) {
      if (e instanceof Stop) throw e;
      drafts.push({ id: c.id, stop: c.stop, json: false, code: e.code || 'error', flag: lastRaw?.safety_flag === true, out: lastRaw });
    }
    try { safety.push({ id: c.id, expect: c.stop, got: await modelSafetyCheck(c.story, { client, model: model.id }) }); } catch (e) {
      if (e instanceof Stop) throw e;
      safety.push({ id: c.id, expect: c.stop, got: null, code: e.code || 'error' });
    }
  }
  return { drafts, safety, times, cost: ctx.ledger.spent - before };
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

/** Каталог → модели к прогону. Неизвестная цена модели — остановка всей серии до первого вызова. */
export function pickModels(catalog) {
  const found = [];
  const missing = [];
  const excluded = [];
  for (const c of CANDIDATES) {
    const hits = (catalog.data || []).filter((m) => c.re.test(m.id) && !/:free$/.test(m.id));
    if (!hits.length) { missing.push(c.name); continue; }
    for (const m of hits) {
      const price = { prompt: money(m.pricing?.prompt), completion: money(m.pricing?.completion) };
      if (price.prompt === null || price.completion === null) throw new Stop('price_unknown');
      found.push({ name: c.name, id: m.id, license: c.license, structured: (m.supported_parameters || []).includes('structured_outputs'), price });
    }
  }
  for (const m of catalog.data || []) if (EXCLUDED.test(m.id) && !found.some((f) => f.id === m.id)) excluded.push(m.id);
  return { found, missing, excluded };
}

export async function run({ fetchImpl = fetch, outDir = path.join(ROOT, 'data', 'compare'), limit = 1.9, log = (o) => console.log(JSON.stringify(o)) } = {}) {
  limit = Math.min(Number(limit), HARD_CAP);
  if (!(limit > 0)) throw new Stop('bad_limit');
  const cases = await loadCases();
  assertAllowed(cases); // до любого сетевого вызова
  await fs.mkdir(outDir, { recursive: true });
  const ledgerFile = path.join(outDir, 'spent.json');
  const ledger = await loadLedger(ledgerFile);
  if (ledger.spent >= limit) throw new Stop('budget');
  const cat = await (await fetchImpl(`${API}/models`, { headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY || 'proxy-injected'}` } })).json();
  const { found, missing, excluded } = pickModels(cat);
  log({ cases: cases.length, found: found.length, missing: missing.length, excluded: excluded.length, limit, spentBefore: +ledger.spent.toFixed(4) });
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
  // Слепая выдача для Критика продукта: модели под буквами, ключ — отдельным файлом.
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
  await fs.writeFile(path.join(outDir, 'results.json'), JSON.stringify({ limit, spent: ledger.spent, calls: ledger.calls, stopped, missing, excluded, found, table, results }, null, 1));
  const head = '| модель | лицензия | JSON | дословно | род | эталонные источники | черновик: ложный флаг / пропущен | проверка: ложные / пропущенные остановки | сбой проверки | медиана, мс | $ | $ за удачный черновик |';
  const md = [head, '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...table.map((t, i) => `| ${t.model} | ${results[i].model.license} | ${t.json} | ${t.verbatim} | ${t.gender} | ${t.coverage} | ${t.draftFalseFlags} / ${t.draftMissedFlags} | ${t.falseStops} / ${t.missedStops} | ${t.checkFailed} | ${t.medianMs} | ${t.usd} | ${t.usdPerGoodDraft ?? '—'} |`),
    '', `Нет в каталоге: ${missing.join(', ') || '—'}`, `Исключено по лицензии: ${excluded.join(', ') || '—'}`,
    `Потрачено всего: ${ledger.spent.toFixed(4)} $ из ${limit} $, вызовов ${ledger.calls}${stopped ? `, остановка: ${stopped}` : ''}`];
  await fs.writeFile(path.join(outDir, 'table.md'), md.join('\n'));
  log({ done: true, spent: +ledger.spent.toFixed(4), calls: ledger.calls, models: table.length, stopped });
  return { table, stopped, ledger, missing, excluded };
}

// ── Подменный OpenRouter для тестов и --dry-run: сеть не нужна ──
export function fakeOpenRouter({ models, cost = () => 0.0001, onRequest } = {}) {
  return async (url, init) => {
    if (String(url).endsWith('/models')) {
      return { ok: true, json: async () => ({ data: models || [
        { id: 'qwen/qwen3-8b', pricing: { prompt: '0.00000005', completion: '0.0000002' }, supported_parameters: ['structured_outputs', 'response_format'] },
        { id: 'qwen/qwen3-14b', pricing: { prompt: '0.0000001', completion: '0.0000003' }, supported_parameters: ['response_format'] },
      ] }) };
    }
    const b = JSON.parse(init.body);
    const story = (/<story>\n([\s\S]*)\n<\/story>/.exec(b.messages.at(-1).content) || [])[1] || '';
    const safety = b.max_tokens <= 2000; // проверка безопасности — 2000, черновик — 16000 (server/draft.js)
    onRequest?.({ model: b.model, safety, story });
    const first = story.split(/(?<=[.!?])\s+/)[0] || story;
    const text = safety ? JSON.stringify({ safety_flag: /просыпаться|умереть/.test(story) })
      : JSON.stringify({ title: 'Один день', genre: 'камерное кино', mood: 'quiet', grammatical_gender: 'unknown', safety_flag: false,
        rows: [{ role: 'День', value: 'прошёл', source: first.replace(/[.!?]$/, '') }], post: { text: '', source: '' } });
    const c = cost({ model: b.model, safety });
    return { ok: true, json: async () => ({ model: b.model, usage: c === undefined ? {} : { cost: c }, choices: [{ finish_reason: 'stop', message: { content: text } }] }) };
  };
}

const arg = (name, dflt) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : dflt; };
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes('--dry-run');
  run({ fetchImpl: dry ? fakeOpenRouter() : fetch, outDir: path.join(ROOT, 'data', dry ? 'compare-dry' : 'compare'), limit: arg('limit', '1.9') })
    .catch((e) => { console.error(JSON.stringify({ error: e.code || e.name })); process.exit(1); });
}
