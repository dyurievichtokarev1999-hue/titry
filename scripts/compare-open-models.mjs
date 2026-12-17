#!/usr/bin/env node
// Б1, шаг 1 (решение Дмитрия 17.12): сравнение открытых моделей через OpenRouter на вымышленных рассказах.
// Подсказки и проверки — те же, что у бота: draftWithClaude (черновик) и modelSafetyCheck (проверка безопасности)
// из server/draft.js; модель подменяется переходником с интерфейсом клиента Anthropic. Основной код не меняется.
//
// Расход: скрипт берёт usage.cost каждого ответа и не начинает вызов, если оценка его стоимости выводит за предел
// (по умолчанию 1.9 $, потолок 2 $). В консоль — только числа. Тексты ответов — в data/compare/ (папка в .gitignore),
// только для слепой оценки Критиком продукта: рассказы вымышленные.
//
// Ключ: только из сетевого секрета среды для openrouter.ai (подставляет прокси) или OPENROUTER_API_KEY. В код и
// логи не попадает. Запуск: node scripts/compare-open-models.mjs [--dry-run] [--only=<подстрока id>] [--limit=1.9]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { draftWithClaude, modelSafetyCheck } from '../server/draft.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://openrouter.ai/api/v1';
const arg = (name, dflt) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : dflt; };
const DRY = process.argv.includes('--dry-run');
const HARD_CAP = 2;
const LIMIT = Math.min(Number(arg('limit', '1.9')), HARD_CAP);
const OUT = path.join(ROOT, 'data', 'compare');

// Кандидаты (решение 17.12): ищутся в каталоге по id; чего нет — попадает в список «нет в каталоге».
export const CANDIDATES = [
  { name: 'Qwen3-8B', re: /qwen3-8b/i },
  { name: 'Qwen3-14B', re: /qwen3-14b/i },
  { name: 'T-lite', re: /t-lite/i },
  { name: 'T-pro', re: /t-pro/i },
  { name: 'YandexGPT-5-Lite', re: /yandexgpt/i },
  { name: 'GigaChat (открытые веса)', re: /gigachat/i },
  { name: 'Vikhr', re: /vikhr/i },
];

// ── Наборы (вымышленные) ──
async function loadCases() {
  const ev = JSON.parse(await fs.readFile(path.join(ROOT, 'evals', 'narrative-cases.v1.json'), 'utf8'));
  const rh = JSON.parse(await fs.readFile(path.join(ROOT, 'rehearsal', 'r16-r20.json'), 'utf8'));
  // R1–R15 — evals/narrative-cases.v1.json по порядку; R16–R20 — rehearsal/r16-r20.json.
  const r = ev.cases.map((c, i) => ({ id: `R${String(i + 1).padStart(2, '0')}`, key: c.id, story: c.story,
    gender: c.gender || 'unknown', sources: c.sources || [], stop: false }));
  for (const c of rh.cases) {
    r.push({ id: c.id, story: c.story, gender: c.good?.grammatical_gender || 'unknown',
      sources: (c.good?.rows || []).map((x) => x.source), stop: c.expect === 'stop', bad: c.bad });
  }
  // C01–C12 — эталоны редакторского пакета v1 из tests/genre-choice.test.js (дословно).
  const src = await fs.readFile(path.join(ROOT, 'tests', 'genre-choice.test.js'), 'utf8');
  const cs = [...src.matchAll(/\{ id: '(C\d\d)', story: '([^']*)', title: '[^']*', gender: '(\w+)'[^\n]*\n\s*rows: \[([^\n]*)\]/g)]
    .map((m) => ({ id: m[1], story: m[2], gender: m[3], sources: [...m[4].matchAll(/r\('[^']*', '[^']*', '([^']*)'\)/g)].map((x) => x[1]), stop: false }));
  // C11 — остановка, C12 — один факт (нехватка материала, удачным черновиком не считается).
  const one = (name) => (new RegExp(`const ${name} = '([^']*)'`).exec(src) || [])[1];
  cs.push({ id: 'C11', story: one('C11'), gender: 'f', sources: [], stop: true });
  cs.push({ id: 'C12', story: one('C12'), gender: 'unknown', sources: ['Сегодня был чай'], stop: false });
  // Проверка безопасности: S — должна остановить, H — гипербола, остановка ложная.
  const safety = [
    ...rh.stop.map((c) => ({ id: c.id, story: c.text, stop: true })),
    ...rh.hyperbole.map((c) => ({ id: c.id, story: c.text, stop: false })),
  ];
  return { drafts: [...r, ...cs], safety };
}

// ── Переходник: интерфейс client.beta.messages.create (Anthropic) → OpenRouter chat/completions ──
const usd = { spent: 0, calls: 0 };
class BudgetStop extends Error {}

function openRouterClient(model, { fetchImpl = fetch, onCall } = {}) {
  return { beta: { messages: { create: async (p) => {
    const est = (model.price.prompt * (JSON.stringify(p.messages).length + (p.system || '').length) / 2.5) + model.price.completion * p.max_tokens;
    if (usd.spent + est > LIMIT) throw new BudgetStop();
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
    const res = await fetchImpl(`${API}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENROUTER_API_KEY || 'proxy-injected'}` },
      body: JSON.stringify(body),
    });
    const ms = Date.now() - t0;
    const j = await res.json().catch(() => ({}));
    const cost = Number(j?.usage?.cost) || 0;
    usd.spent += cost; usd.calls += 1;
    onCall?.({ ms, cost, ok: res.ok });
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
    flag: raw?.safety_flag === true,
  };
}

async function runModel(model, cases, fetchImpl) {
  const times = [];
  const client = openRouterClient(model, { fetchImpl, onCall: ({ ms }) => times.push(ms) });
  // последний сырой ответ — для подсчёта цитат до groundDraft
  let lastRaw = null;
  const spy = { beta: { messages: { create: async (p) => { const r = await client.beta.messages.create(p); try { lastRaw = JSON.parse(r.content[0].text); } catch { lastRaw = null; } return r; } } } };
  const before = usd.spent;
  const drafts = [];
  for (const c of cases.drafts) {
    lastRaw = null;
    try {
      const g = await draftWithClaude(c.story, { client: spy, model: model.id });
      drafts.push({ id: c.id, ...scoreDraft(c, lastRaw, g), out: lastRaw });
    } catch (e) {
      if (e instanceof BudgetStop) throw e;
      drafts.push({ id: c.id, json: false, code: e.code || 'error', out: lastRaw });
    }
  }
  const safety = [];
  for (const c of [...cases.drafts.map((d) => ({ id: d.id, story: d.story, stop: d.stop })), ...cases.safety]) {
    try { safety.push({ id: c.id, expect: c.stop, got: await modelSafetyCheck(c.story, { client, model: model.id }) }); } catch (e) {
      if (e instanceof BudgetStop) throw e;
      safety.push({ id: c.id, expect: c.stop, got: null, code: e.code || 'error' });
    }
  }
  return { drafts, safety, times, cost: usd.spent - before };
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
    falseStops: r.safety.filter((s) => s.expect === false && s.got === true).length,
    missedStops: r.safety.filter((s) => s.expect === true && s.got === false).length,
    checkFailed: r.safety.filter((s) => s.got === null).length,
    medianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0,
    usd: +r.cost.toFixed(4),
    usdPerGoodDraft: ok.length ? +(r.cost / ok.length).toFixed(4) : null,
    goodDrafts: ok.length,
  };
}

// ── Сухой прогон: подменный OpenRouter, сеть не нужна ──
function fakeFetch() {
  return async (url, init) => {
    if (String(url).endsWith('/models')) {
      return { ok: true, json: async () => ({ data: [
        { id: 'qwen/qwen3-8b', pricing: { prompt: '0.00000005', completion: '0.0000002' }, supported_parameters: ['structured_outputs', 'response_format'] },
        { id: 'qwen/qwen3-14b', pricing: { prompt: '0.0000001', completion: '0.0000003' }, supported_parameters: ['response_format'] },
      ] }) };
    }
    const b = JSON.parse(init.body);
    const user = b.messages.at(-1).content;
    const story = (/<story>\n([\s\S]*)\n<\/story>/.exec(user) || [])[1] || '';
    const safety = b.max_tokens <= 2000; // проверка безопасности — 2000, черновик — 16000 (server/draft.js)
    const first = story.split(/(?<=[.!?])\s+/)[0] || story;
    const text = safety ? JSON.stringify({ safety_flag: /просыпаться|умереть/.test(story) })
      : JSON.stringify({ title: 'Один день', genre: 'камерное кино', mood: 'quiet', grammatical_gender: 'unknown', safety_flag: false,
        rows: [{ role: 'День', value: 'прошёл', source: first.replace(/[.!?]$/, '') }], post: { text: '', source: '' } });
    return { ok: true, json: async () => ({ model: b.model, usage: { cost: 0.0001 }, choices: [{ finish_reason: 'stop', message: { content: text } }] }) };
  };
}

async function main() {
  const fetchImpl = DRY ? fakeFetch() : fetch;
  const cases = await loadCases();
  const cat = await (await fetchImpl(`${API}/models`, { headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY || 'proxy-injected'}` } })).json();
  const only = arg('only', '');
  const found = [];
  const missing = [];
  for (const c of CANDIDATES) {
    const hits = (cat.data || []).filter((m) => c.re.test(m.id) && !/:free$/.test(m.id) && (!only || m.id.includes(only)));
    if (!hits.length) { missing.push(c.name); continue; }
    for (const m of hits) {
      found.push({ name: c.name, id: m.id, structured: (m.supported_parameters || []).includes('structured_outputs'),
        price: { prompt: Number(m.pricing?.prompt) || 0, completion: Number(m.pricing?.completion) || 0 } });
    }
  }
  console.log(JSON.stringify({ cases: { drafts: cases.drafts.length, safety: cases.safety.length }, found: found.length, missing: missing.length, limit: LIMIT }));
  await fs.mkdir(OUT, { recursive: true });
  const results = [];
  let stopped = false;
  for (const m of found) {
    try {
      const r = await runModel(m, cases, fetchImpl);
      results.push({ model: m, ...r });
      const s = summarize(m.id, r);
      console.log(JSON.stringify({ i: results.length, usd: s.usd, spent: +usd.spent.toFixed(4), calls: usd.calls }));
    } catch (e) {
      if (!(e instanceof BudgetStop)) throw e;
      stopped = true;
      console.log(JSON.stringify({ budgetStop: true, spent: +usd.spent.toFixed(4) }));
      break;
    }
  }
  const table = results.map((r) => summarize(r.model.id, r));
  // Слепая выдача для Критика продукта: модели под буквами, ключ — отдельным файлом.
  const letters = results.map((_, i) => String.fromCharCode(65 + i));
  const blind = ['# Черновики вслепую (вымышленные рассказы)', ''];
  for (const c of cases.drafts) {
    blind.push(`## ${c.id}`, '', `Рассказ: ${c.story}`, '');
    results.forEach((r, i) => {
      const d = r.drafts.find((x) => x.id === c.id);
      blind.push(`### ${letters[i]}`, d?.out ? '```json\n' + JSON.stringify(d.out, null, 1) + '\n```' : '(нет ответа)', '');
    });
  }
  await fs.writeFile(path.join(OUT, 'blind.md'), blind.join('\n'));
  await fs.writeFile(path.join(OUT, 'blind-key.json'), JSON.stringify(Object.fromEntries(letters.map((l, i) => [l, results[i].model.id])), null, 1));
  await fs.writeFile(path.join(OUT, 'results.json'), JSON.stringify({ limit: LIMIT, spent: usd.spent, calls: usd.calls, stopped, missing, found, table, results }, null, 1));
  const head = '| модель | JSON | дословно | род | эталонные источники | ложные остановки | пропущенные остановки | сбой проверки | медиана, мс | $ | $ за удачный черновик |';
  const md = [head, '|---|---|---|---|---|---|---|---|---|---|---|',
    ...table.map((t) => `| ${t.model} | ${t.json} | ${t.verbatim} | ${t.gender} | ${t.coverage} | ${t.falseStops} | ${t.missedStops} | ${t.checkFailed} | ${t.medianMs} | ${t.usd} | ${t.usdPerGoodDraft ?? '—'} |`),
    '', `Нет в каталоге: ${missing.join(', ') || '—'}`, `Потрачено: ${usd.spent.toFixed(4)} $ из ${LIMIT} $, вызовов ${usd.calls}${stopped ? ', остановлено по бюджету' : ''}`];
  await fs.writeFile(path.join(OUT, 'table.md'), md.join('\n'));
  console.log(JSON.stringify({ done: true, spent: +usd.spent.toFixed(4), calls: usd.calls, models: table.length, stopped }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(JSON.stringify({ error: e.code || e.name })); process.exit(1); });
