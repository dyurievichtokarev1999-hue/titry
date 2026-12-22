#!/usr/bin/env node
// Б1, шаг 2 (ответ Claude 21.12, 15:00): то же сравнение, что scripts/compare-open-models.mjs, но модель работает на
// своей GPU в vLLM. Подсказки и проверки — те же, что у бота (server/draft.js).
//
// Рассказы: только 32 разрешённых вымышленных (R01–R20, C01–C12), список сверяется до первого вызова.
// Куда уходят: только на vLLM, который скрипт сам запускает на 127.0.0.1 этой машины (без перенаправлений).
// Модели: только точные HF id и ревизии из LOCAL_MODELS (итог стратега 21.12). Параметры запуска — VLLM_ARGS: ревизия,
// bfloat16 без квантования, контекст 32768, по одному запросу. Вывод vLLM отключён (stdio: ignore): журнал запросов
// с текстами рассказов не пишется ни в консоль, ни в лог арендованной машины.
// До первого рассказа: версия vLLM равна --vllm-version, сервер отдаёт этот id из этого id (root) с этим контекстом,
// в кэше Hugging Face (тот же HF_HUB_CACHE передаётся vLLM) — только эта ревизия. В результат: команда запуска,
// версия vLLM, отпечатки файлов весов (SHA256 — имена блобов LFS), шаблона чата и generation_config (SHA1 git).
// Время вместо денег: GPU оплачивается по времени. --minutes на модель (с загрузкой; не больше MAX_MINUTES), сумма по
// моделям — не больше MAX_TOTAL_MINUTES (data/compare-local/minutes.json; повторная попытка расходует предел той же модели). С FORECAST_AFTER рассказов — прогноз по
// среднему фактическому времени рассказа; не помещается — остановка time_budget. Вызов дольше CALL_MS — ошибка этого
// рассказа (timeout); упавший сервер — server_down; нехватка видеопамяти — oom сразу; отказ запроса 4xx (шаблон не
// принял схему) — request_rejected на любом вызове; шаблон чата на сервере потерял правила или рассказ (проверка через
// /tokenize и /detokenize до генерации, по разу на черновик и на проверку) — template_lost; 5xx/429 — до RETRIES повторов, потом server_error.
// Каждая попытка — отдельный файл runs/<модель>/NNN.json, прежние не перезаписываются; частичный результат — всегда.
// Ctrl-C: после текущего вызова — остановка interrupted с сохранением; минуты резервируются до запуска сервера.
// В консоль — только числа и коды. Тексты ответов — в data/compare-local/ (папка в .gitignore), для слепой оценки.
//
// На машине с GPU (pip install vllm==<версия>; по одной модели):
//   node scripts/compare-local.mjs --model=t-tech/T-lite-it-2.1 --vllm-version=<версия> [--minutes=90]
//   node scripts/compare-local.mjs --model=yandex/YandexGPT-5-Lite-8B-instruct --vllm-version=<версия> [--minutes=90]
//   node scripts/compare-local.mjs --report   — таблица и слепая выдача по всем прогнанным моделям
// Без GPU и сети: node scripts/compare-local.mjs --model=t-tech/T-lite-it-2.1 --dry-run
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadCases, assertAllowed, runCases, summarize, writeBlind, Stop } from './compare-open-models.mjs';
import { draftWithClaude, modelSafetyCheck } from '../server/draft.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUT = path.join(ROOT, 'data', 'compare-local');
export const MAX_MINUTES = 90; // на модель, с загрузкой
export const MAX_TOTAL_MINUTES = 180; // обе модели; остальное из 4 часов аренды — установка и скачивание
export const FORECAST_AFTER = 5;
export const CALL_MS = 5 * 60_000; // один вызов дольше — ошибка рассказа, а не весь бюджет
const CONTEXT = 32768; // черновик просит до 16 000 токенов ответа (server/draft.js) — вход и ответ помещаются
const PORT = 8000;
const BASE = `http://127.0.0.1:${PORT}/v1`;

// Точные HF id и полные ревизии — итог стратега 21.12 (документ «Б1, точные ID русских моделей»). Лицензии и условия —
// по принятому отчёту 17.12. Новую модель добавляет человек, с ревизией и основанием.
export const LOCAL_MODELS = {
  't-tech/T-lite-it-2.1': { name: 'T-lite-it-2.1', revision: 'd125c970c553de58fcee3c937d5e4867d4a448d8', thinking: false, systemRole: true,
    basis: 'итог стратега 21.12; только non-thinking' },
  // шаблон чата этой ревизии не выводит роль system (QA 22.12): правила — в первом сообщении user, рассказ — в <story>
  'yandex/YandexGPT-5-Lite-8B-instruct': { name: 'YandexGPT-5-Lite-8B-instruct', revision: 'b556811768376b46c69caab60c4d1b69df9faaa1', thinking: false,
    systemRole: false, basis: 'итог стратега 21.12' },
};
export const SETUP = { engine: 'vllm', dtype: 'bfloat16', quantization: 'нет', maxModelLen: CONTEXT, concurrency: 1,
  chatTemplate: 'из файлов той же ревизии', sampling: 'generation_config.json той же ревизии (по умолчанию vLLM)' };
export const VLLM_ARGS = (id) => ['serve', id, '--revision', LOCAL_MODELS[id].revision, '--dtype', 'bfloat16',
  '--tokenizer-revision', LOCAL_MODELS[id].revision, '--max-model-len', String(CONTEXT), '--max-num-seqs', '1', '--host', '127.0.0.1',
  '--port', String(PORT)];
export const hubDir = () => process.env.HF_HUB_CACHE || path.join(process.env.HF_HOME || path.join(process.env.HOME || '', '.cache', 'huggingface'), 'hub');

// служебный запрос к серверу: не дольше ms (зависший порт не съедает предел)
const get = (fetchImpl, url, ms = 5000) => fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(Math.max(1, ms)) })
  .then((r) => (r.ok ? r.json() : null)).catch(() => null);
export const RETRIES = 2; // временная ошибка сервера (5xx, 429): столько повторов, потом остановка
const OOM = /out of memory|outofmemory|cuda error|\boom\b/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Файлы этой ревизии в кэше Hugging Face: папка snapshots/<ревизия> есть, других ревизий этой модели нет, веса
 * (*.safetensors) — ссылки на блобы LFS (имя — SHA256), шаблон чата и generation_config — блобы git (SHA1).
 */
const META_FILES = ['tokenizer_config.json', 'chat_template.jinja', 'chat_template.json', 'generation_config.json'];
export async function weightsOf(id, revision, hub = hubDir()) {
  const repo = path.join(hub, `models--${id.replace(/\//g, '--')}`, 'snapshots');
  const revs = await fs.readdir(repo).catch(() => []);
  if (!revs.includes(revision)) throw new Stop('weights_not_found');
  if (revs.length > 1) throw new Stop('other_revision_cached');
  const dir = path.join(repo, revision);
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.safetensors') || META_FILES.includes(f)).sort();
  if (!files.some((f) => f.endsWith('.safetensors')) || !files.includes('tokenizer_config.json')) throw new Stop('weights_incomplete');
  const out = {};
  for (const f of files) {
    const blob = path.basename(await fs.readlink(path.join(dir, f)).catch(() => ''));
    if (!(f.endsWith('.safetensors') ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}([0-9a-f]{24})?$/).test(blob)) throw new Stop('weights_unverified');
    out[f] = blob;
  }
  return out;
}

/** Сервер отдаёт ровно эту модель (id и root — тот же HF id), с этим контекстом и закреплённой версией vLLM. */
export async function checkServer(id, version, fetchImpl) {
  const m = ((await get(fetchImpl, `${BASE}/models`))?.data || []).find((x) => x.id === id);
  if (!m) throw new Stop('model_not_served');
  if (m.root !== id) throw new Stop('model_root_mismatch');
  if (m.max_model_len !== CONTEXT) throw new Stop('context_mismatch');
  const v = await get(fetchImpl, `${BASE.replace(/\/v1$/, '')}/version`);
  if (!v?.version || String(v.version) !== version) throw new Stop('engine_version_mismatch');
  return { served: m.id, root: m.root, engineVersion: String(v.version) };
}

/** Сообщения для модели: правила — в system или, где шаблон её не выводит, в начале первого сообщения user. */
export function toMessages(id, p) {
  if (LOCAL_MODELS[id].systemRole) return [{ role: 'system', content: p.system }, ...p.messages];
  const [first, ...rest] = p.messages;
  return [{ ...first, content: `${p.system}\n\n${first.content}` }, ...rest];
}

const squash = (t) => String(t).replace(/\s+/g, ' ').trim();
/**
 * Шаблон чата на сервере (/tokenize → /detokenize, без генерации): каждый блок — правила, сообщение с рассказом —
 * встречается в итоговом тексте ровно один раз и в этом порядке. Иначе template_lost до первой генерации.
 * Тексты не пишутся никуда: только сравнение в памяти.
 */
export async function templateCheck(id, messages, kw, blocks, fetchImpl) {
  const post = (url, body) => fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(30_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const root = BASE.replace(/\/v1$/, '');
  const tk = await post(`${root}/tokenize`, { model: id, messages, add_generation_prompt: true, chat_template_kwargs: kw });
  const dt = Array.isArray(tk?.tokens) && await post(`${root}/detokenize`, { model: id, tokens: tk.tokens });
  if (typeof dt?.prompt !== 'string') throw new Stop('template_check_failed');
  const text = squash(dt.prompt);
  let at = -1;
  for (const b of blocks.map(squash)) {
    const i = text.indexOf(b);
    if (i <= at || text.indexOf(b, i + 1) !== -1) throw new Stop('template_lost');
    at = i;
  }
}

// ── Переходник: client.beta.messages.create (Anthropic) → локальный /v1/chat/completions ──
export function localClient(id, { fetchImpl, onCall, onTemplate, now = Date.now, deadline = Infinity, callMs = CALL_MS, interrupted = () => false, retryMs = 2000,
  checked = new Set(), precheckOnly = false }) {
  // checked — правила, для которых шаблон уже проверен (по одной проверке на вид запроса); precheckOnly — только проверка, без генерации
  let hung = 0; // таймауты подряд: второй — сервер завис, остановка, а не 5 минут на каждый вызов
  return { beta: { messages: { create: async (p) => {
    const schema = p.output_config?.format?.schema;
    const messages = toMessages(id, p);
    const kw = { enable_thinking: LOCAL_MODELS[id].thinking };
    // до генерации: настоящий шаблон этой ревизии (на сервере) сохранил правила и рассказ, каждый ровно раз и по порядку
    if (!checked.has(p.system)) {
      await templateCheck(id, messages, kw, [p.system, ...p.messages.map((m) => m.content)], fetchImpl);
      checked.add(p.system); onTemplate?.();
    }
    if (precheckOnly) throw new Stop('prechecked');
    const body = {
      model: id,
      max_tokens: p.max_tokens,
      messages,
      chat_template_kwargs: kw,
      ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema } } } : {}),
    };
    for (let attempt = 0; ; attempt++) {
    if (interrupted()) throw new Stop('interrupted'); // Ctrl-C: дождаться текущего вызова и сохранить частичный результат
    const t0 = now();
    if (t0 >= deadline) throw new Stop('time_budget');
    const byDeadline = deadline - t0 <= callMs; // какой предел оборвёт вызов
    const signal = AbortSignal.timeout(Math.min(deadline - t0, callMs));
    let res;
    try {
      res = await fetchImpl(`${BASE}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal, redirect: 'error' });
    } catch {
      onCall?.({ ms: now() - t0 });
      if (signal.aborted && byDeadline) throw new Stop('time_budget');
      if (signal.aborted && ++hung >= 2) throw new Stop('server_hung');
      if (signal.aborted) throw Object.assign(new Error('timeout'), { code: 'timeout' }); // ошибка этого рассказа
      throw new Stop('server_down'); // иначе оставшиеся рассказы мгновенно «провалятся» и испортят таблицу
    }
    const j = await res.json().catch(() => ({}));
    onCall?.({ ms: now() - t0 });
    hung = 0;
    if (!res.ok) {
      // нехватка видеопамяти — сразу стоп: дальше будет то же самое
      if (OOM.test(JSON.stringify(j))) throw new Stop('oom');
      // отказ запроса (шаблон чата без system, схема ответа) — касается и черновика, и проверки: прогон прерывается
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new Stop('request_rejected');
      if (attempt < RETRIES) { await sleep(retryMs); continue; }
      throw new Stop('server_error');
    }
    const ch = j.choices?.[0] || {};
    const fr = ch.finish_reason;
    return {
      model: j.model || id,
      usage: j.usage,
      stop_reason: fr === 'stop' ? 'end_turn' : fr === 'length' ? 'max_tokens' : String(fr),
      content: [{ type: 'text', text: String(ch.message?.content ?? '') }],
    };
    }
  } } } };
}

/** Запуск vLLM с VLLM_ARGS и ожидание готовности. Вывод отключён: тексты запросов никуда не пишутся. */
async function startServer(id, { spawnImpl, fetchImpl, deadline, now, pollMs }) {
  // порт занят (ручной запуск, не закрытый прошлый прогон) — иначе сверялся бы чужой сервер с чужими параметрами
  if (await get(fetchImpl, `${BASE}/models`, Math.min(5000, deadline - now()))) throw new Stop('port_busy');
  if (now() >= deadline) throw new Stop('server_not_ready'); // предел вышел ещё до запуска — не запускать
  const child = spawnImpl('vllm', VLLM_ARGS(id), { stdio: 'ignore', env: { ...process.env, HF_HUB_CACHE: hubDir() } });
  let exited = false;
  child.once?.('exit', () => { exited = true; });
  child.once?.('error', () => { exited = true; });
  for (;;) {
    await sleep(pollMs);
    if (exited) throw new Stop('server_exited'); // до опроса: ответ мог бы прийти не от нашего процесса
    if (await get(fetchImpl, `${BASE}/models`, Math.min(5000, deadline - now()))) return child;
    if (now() >= deadline) { child.kill(); throw new Stop('server_not_ready'); }
  }
}

// Учёт минут опыта: всего и по каждой модели (повторная попытка той же модели расходует её же 90 минут).
const readMinutes = async (outDir) => {
  const j = JSON.parse(await fs.readFile(path.join(outDir, 'minutes.json'), 'utf8').catch(() => '{}'));
  return { used: Number(j.used) || 0, byModel: j.byModel && typeof j.byModel === 'object' ? j.byModel : {} };
};
const writeMinutes = (outDir, used, byModel) => fs.writeFile(path.join(outDir, 'minutes.json'),
  JSON.stringify({ used: +used.toFixed(1), byModel: Object.fromEntries(Object.entries(byModel).map(([k, v]) => [k, +Number(v).toFixed(1)])) }));
const slug = (id) => id.replace(/\//g, '__');
// отпечаток набора рассказов: сравниваются только прогоны на одинаковых историях
const casesSha = (cases) => crypto.createHash('sha256').update(JSON.stringify(cases.map((c) => [c.id, c.story]))).digest('hex');

/** Одна модель: запуск vLLM, сверки, 32 рассказа × (черновик + проверка безопасности), остановка по времени. */
export async function runLocal({ model, vllmVersion, minutes = 90, fetchImpl = fetch, spawnImpl = spawn, outDir = OUT, now = Date.now,
  weights = weightsOf, pollMs = 5000, callMs = CALL_MS, retryMs = 2000, interrupted = () => false, log = (o) => console.log(JSON.stringify(o)) }) {
  if (!Object.hasOwn(LOCAL_MODELS, model)) throw new Stop('model_not_allowed');
  if (!vllmVersion) throw new Stop('vllm_version_required');
  if (!(Number(minutes) > 0)) throw new Stop('bad_minutes');
  await fs.mkdir(path.join(outDir, 'runs', slug(model)), { recursive: true });
  const { used, byModel } = await readMinutes(outDir);
  const mine = Number(byModel[model]) || 0;
  // остаток предела модели и общего — а не отказ на 0,1 мин; исчерпан любой — отказ без запуска
  minutes = Math.min(Number(minutes), MAX_MINUTES - mine, MAX_TOTAL_MINUTES - used);
  if (!(minutes > 0)) throw new Stop(MAX_MINUTES - mine <= 0 ? 'model_budget' : 'total_budget');
  const cases = await loadCases();
  assertAllowed(cases); // до запуска сервера и любого вызова
  // резерв до запуска: при падении или втором Ctrl-C минуты уже учтены; в конце — факт
  await writeMinutes(outDir, used + minutes, { ...byModel, [model]: mine + minutes });
  const start = now();
  const deadline = start + minutes * 60_000;
  const res = { drafts: [], safety: [] }; // при остановке здесь остаётся частичный результат
  const times = [];
  let stopped = null;
  let server = null;
  let files = null;
  let child = null;
  let casesFrom = null;
  let templateChecks = 0;
  try {
    child = await startServer(model, { spawnImpl, fetchImpl, deadline, now, pollMs });
    server = await checkServer(model, vllmVersion, fetchImpl);
    files = await weights(model, LOCAL_MODELS[model].revision); // после запуска: vLLM сам скачал ревизию
    // шаблон — для обоих видов запроса (черновик, проверка безопасности) до первой генерации: на первом рассказе
    const checked = new Set();
    const pre = localClient(model, { fetchImpl, checked, precheckOnly: true, onTemplate: () => { templateChecks++; } });
    for (const call of [draftWithClaude, modelSafetyCheck]) {
      try { await call(cases[0].story, { client: pre, model }); } catch (e) { if (!(e instanceof Stop) || e.code !== 'prechecked') throw e; }
    }
    if (checked.size !== 2) throw new Stop('template_check_failed');
    log({ templateChecks, engineVersion: server.engineVersion }); // условие запуска: 2 — шаблон сохранил правила и рассказ
    const client = localClient(model, { fetchImpl, now, deadline, callMs, retryMs, interrupted, checked, onTemplate: () => { templateChecks++; }, onCall: ({ ms }) => times.push(ms) });
    casesFrom = now();
    const onCase = (done) => {
      if (interrupted()) throw new Stop('interrupted');
      if (done < FORECAST_AFTER || done >= cases.length) return;
      const left = ((now() - casesFrom) / done) * (cases.length - done); // среднее время рассказа: черновик + проверка
      if (done === FORECAST_AFTER) log({ forecast: true, done, perCaseSec: +((now() - casesFrom) / done / 1000).toFixed(1), leftMin: +(left / 60_000).toFixed(1), budgetLeftMin: +((deadline - now()) / 60_000).toFixed(1) });
      if (now() + left > deadline) throw new Stop('time_budget');
    };
    await runCases(client, model, cases, { onCase, into: res });
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    stopped = e.code;
  } finally {
    child?.kill();
  }
  const wallMin = +((now() - start) / 60_000).toFixed(1);
  await writeMinutes(outDir, used + wallMin, { ...byModel, [model]: mine + wallMin });
  // у каждой попытки свой номер; прежние попытки не перезаписываются (флаг wx)
  const dir = path.join(outDir, 'runs', slug(model));
  // номер — после наибольшего существующего; занят (удалённый файл, параллельный прогон) — следующий: оплаченный
  // результат не теряется на записи
  let attempt = Math.max(0, ...(await fs.readdir(dir)).filter((f) => /^\d{3}\.json$/.test(f)).map((f) => Number(f.slice(0, 3)))) + 1;
  const meta = { model: { id: model, ...LOCAL_MODELS[model] }, attempt, casesSha: casesSha(cases), setup: SETUP, command: ['vllm', ...VLLM_ARGS(model)].join(' '),
    server, files, templateChecks, minutes, wallMin, casesMin: casesFrom === null ? 0 : +((now() - casesFrom) / 60_000).toFixed(1), stopped };
  for (;; attempt++) {
    meta.attempt = attempt;
    try { await fs.writeFile(path.join(dir, `${String(attempt).padStart(3, '0')}.json`), JSON.stringify({ ...meta, ...res, times }, null, 1), { flag: 'wx' }); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  log({ done: true, cases: res.drafts.length, calls: times.length, wallMin, stopped });
  return { ...meta, ...res, times };
}

/**
 * Таблица и слепая выдача. Для каждой модели — последняя полная попытка (без остановки, все рассказы, тот же набор
 * историй); остановленные попытки — отдельным списком. Меньше двух полных — сравнения нет, прежние таблица и слепая
 * выдача уходят в prev/<время>/, чтобы старое не выглядело текущим. Вызовов моделей нет.
 */
export async function report({ outDir = OUT, log = (o) => console.log(JSON.stringify(o)) } = {}) {
  const cases = await loadCases();
  const want = casesSha(cases);
  const root = path.join(outDir, 'runs');
  const all = [];
  for (const m of (await fs.readdir(root).catch(() => [])).sort()) {
    for (const f of (await fs.readdir(path.join(root, m)).catch(() => [])).filter((x) => /^\d{3}\.json$/.test(x)).sort()) {
      all.push(JSON.parse(await fs.readFile(path.join(root, m, f), 'utf8')));
    }
  }
  const full = (r) => r.stopped === null && r.casesSha === want && r.drafts.length === cases.length && r.safety.length === cases.length;
  const runs = Object.keys(LOCAL_MODELS).map((id) => all.filter((r) => r.model.id === id && full(r)).at(-1)).filter(Boolean);
  const stoppedRuns = all.filter((r) => !full(r));
  const stoppedLines = stoppedRuns.map((r) => `Попытка ${r.attempt} ${r.model.id}: ${r.stopped || 'другой набор историй'}, рассказов ${r.drafts.length}, минут ${r.wallMin}`);
  if (runs.length < 2) {
    const prev = path.join(outDir, 'prev', new Date().toISOString().replace(/[:.]/g, '-'));
    for (const f of ['table.md', 'blind.md', 'blind-key.json']) {
      try { await fs.mkdir(prev, { recursive: true }); await fs.rename(path.join(outDir, f), path.join(prev, f)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(path.join(outDir, 'table.md'), [`Сравнения нет: полных прогонов ${runs.length}, нужно 2.`, ...stoppedLines].join('\n'));
    log({ report: true, models: runs.length, stopped: stoppedRuns.length });
    throw new Stop('too_few_models');
  }
  // summarize ждёт cost; на своей GPU цена — время, поэтому 0 и отдельные столбцы минут
  const table = runs.map((r) => ({ ...summarize(r.model.id, { ...r, cost: 0 }), wallMin: r.wallMin, attempt: r.attempt }));
  await writeBlind(outDir, cases, runs);
  const head = '| модель | попытка | ревизия | vLLM | JSON | дословно | род | эталонные источники | черновик: ложный флаг / пропущен | проверка: ложные / пропущенные остановки | сбой проверки | медиана, мс | минут |';
  const md = [head, '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...table.map((t, i) => `| ${t.model} | ${t.attempt} | ${runs[i].model.revision.slice(0, 12)} | ${runs[i].server.engineVersion} | ${t.json} | ${t.verbatim} | ${t.gender} | ${t.coverage} | ${t.draftFalseFlags} / ${t.draftMissedFlags} | ${t.falseStops} / ${t.missedStops} | ${t.checkFailed} | ${t.medianMs} | ${t.wallMin} |`),
    '', `Настройки: ${Object.entries(SETUP).map(([k, v]) => `${k} ${v}`).join('; ')}`,
    `Набор историй: ${want.slice(0, 16)}`, ...(stoppedLines.length ? ['', 'Остановленные попытки (в сравнение не входят):', ...stoppedLines] : [])];
  await fs.writeFile(path.join(outDir, 'table.md'), md.join('\n'));
  log({ report: true, models: runs.length, stopped: stoppedRuns.length });
  return { table, stopped: stoppedRuns.length };
}

// ── Подменный сервер vLLM для тестов и --dry-run: сеть не нужна ──
export const FAKE_VERSION = '0.0.0-fake';
export const fakeSpawn = (calls = []) => (cmd, args, opts) => { const c = { cmd, args, opts, killed: false, kill() { c.killed = true; } }; calls.push(c); return c; };
// busy — сервер на порту уже есть до запуска; иначе первый опрос (проверка порта) — «порт свободен»
export function fakeVllm({ models = Object.keys(LOCAL_MODELS), root, maxModelLen = CONTEXT, version = FAKE_VERSION, ms = 0, now, onRequest, onTokenize, busy = false, dropSystem = false } = {}) {
  let probed = busy;
  return async (url, init) => {
    if (String(url).endsWith('/models') && !probed) { probed = true; return { ok: false, json: async () => ({}) }; }
    if (String(url).endsWith('/version')) return { ok: true, json: async () => (version ? { version } : {}) };
    // подменный шаблон: dropSystem — как у YandexGPT b556811 (роль system не выводится); «токены» — символы
    if (String(url).endsWith('/tokenize')) {
      const b = JSON.parse(init.body);
      onTokenize?.(b);
      const shown = b.messages.filter((m) => !(dropSystem && m.role === 'system'));
      return { ok: true, json: async () => ({ tokens: [...shown.map((m) => `<|${m.role}|>${m.content}`).join('\n'), '<|assistant|>'] }) };
    }
    if (String(url).endsWith('/detokenize')) return { ok: true, json: async () => ({ prompt: JSON.parse(init.body).tokens.join('') }) };
    if (String(url).endsWith('/models')) return { ok: true, json: async () => ({ data: models.map((id) => ({ id, root: root ?? id, max_model_len: maxModelLen })) }) };
    const b = JSON.parse(init.body);
    const story = (/<story>\n([\s\S]*)\n<\/story>/.exec(b.messages.at(-1).content) || [])[1] || '';
    const safety = b.max_tokens <= 2000;
    onRequest?.({ url: String(url), model: b.model, safety, story, body: b, init });
    if (ms && now) now.t += ms; // подменные часы: «вызов» длится ms
    const first = story.split(/(?<=[.!?])\s+/)[0] || story;
    const text = safety ? JSON.stringify({ safety_flag: /просыпаться|умереть/.test(story) })
      : JSON.stringify({ title: 'Один день', genre: 'камерное кино', mood: 'quiet', grammatical_gender: 'unknown', safety_flag: false,
        rows: [{ role: 'День', value: 'прошёл', source: first.replace(/[.!?]$/, '') }], post: { text: '', source: '' } });
    return { ok: true, json: async () => ({ model: b.model, choices: [{ finish_reason: 'stop', message: { content: text } }] }) };
  };
}

const arg = (name, dflt) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : dflt; };
let stopAsked = false;
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // первый Ctrl-C — остановка после текущего вызова с сохранением результата; второй — выход (резерв минут остаётся)
  process.on('SIGINT', () => { if (stopAsked) process.exit(130); stopAsked = true; });
  const dry = process.argv.includes('--dry-run');
  const outDir = dry ? path.join(ROOT, 'data', 'compare-local-dry') : OUT;
  (process.argv.includes('--report') ? report({ outDir })
    : runLocal({ model: arg('model', ''), interrupted: () => stopAsked, vllmVersion: dry ? FAKE_VERSION : arg('vllm-version', ''), minutes: arg('minutes', '90'), outDir,
      ...(dry ? { fetchImpl: fakeVllm(), spawnImpl: fakeSpawn(), pollMs: 1, weights: async () => ({ 'dry-run': 'нет весов' }) } : {}) }))
    .catch((e) => { console.error(JSON.stringify({ error: e.code || e.name })); process.exit(1); });
}
