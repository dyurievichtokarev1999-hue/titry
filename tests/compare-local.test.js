// Б1, шаг 2: локальный режим сравнения (своя GPU, vLLM). Только автономные проверки: подменные vLLM, процесс и кэш весов.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runLocal, report, fakeVllm, fakeSpawn, weightsOf, VLLM_ARGS, LOCAL_MODELS, MAX_MINUTES, MAX_TOTAL_MINUTES, FAKE_VERSION } from '../scripts/compare-local.mjs';
import { loadCases, Stop } from '../scripts/compare-open-models.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'cmpl-'));
const quiet = () => {};
const TL = 't-tech/T-lite-it-2.1';
const YA = 'yandex/YandexGPT-5-Lite-8B-instruct';
const W = async () => ({ 'model.safetensors': 'a'.repeat(64) });
const go = async (o) => runLocal({ model: TL, vllmVersion: FAKE_VERSION, log: quiet, weights: W, spawnImpl: fakeSpawn(), pollMs: 1, outDir: await tmp(), ...o });
const codeOf = (p) => p.then((r) => r.stopped ?? null, (e) => e.code);
const chats = (sent) => sent.filter((x) => x.url.endsWith('/chat/completions'));

test('ровно 32 разрешённых рассказа, черновик и проверка на каждый; только 127.0.0.1, без перенаправлений', async () => {
  const sent = [];
  const out = await tmp();
  const spawned = [];
  const r = await go({ outDir: out, spawnImpl: fakeSpawn(spawned), fetchImpl: fakeVllm({ onRequest: (x) => sent.push(x) }) });
  const cases = await loadCases();
  assert.equal(r.stopped, null);
  assert.equal(chats(sent).filter((x) => !x.safety).length, 32);
  assert.equal(chats(sent).filter((x) => x.safety).length, 32);
  assert.deepEqual(new Set(sent.map((x) => x.story)), new Set(cases.map((c) => c.story)));
  assert.ok(sent.every((x) => x.url === 'http://127.0.0.1:8000/v1/chat/completions' && x.init.redirect === 'error'));
  assert.ok(sent.every((x) => x.model === TL && x.body.chat_template_kwargs.enable_thinking === false), 'T-lite — только non-thinking');
  assert.ok(sent.every((x) => x.body.response_format?.type === 'json_schema'), 'ответ — по схеме бота');
  // vLLM запущен скриптом: ревизия, bfloat16, контекст, один запрос, только 127.0.0.1, вывод отключён, без квантования
  const [c] = spawned;
  assert.equal(c.cmd, 'vllm');
  assert.deepEqual(c.args, VLLM_ARGS(TL));
  const a = c.args.join(' ');
  for (const x of [`--revision ${LOCAL_MODELS[TL].revision}`, `--tokenizer-revision ${LOCAL_MODELS[TL].revision}`, '--dtype bfloat16', '--max-model-len 32768', '--max-num-seqs 1', '--host 127.0.0.1']) assert.ok(a.includes(x), x);
  assert.ok(!/quantiz|kv-cache-dtype|enable-log-requests/.test(a));
  assert.equal(c.opts.stdio, 'ignore', 'журнал запросов vLLM с рассказами никуда не пишется');
  assert.ok(c.killed, 'сервер остановлен после прогона');
  const saved = JSON.parse(await fs.readFile(path.join(out, 'runs', 't-tech__T-lite-it-2.1.json'), 'utf8'));
  assert.equal(saved.model.revision, LOCAL_MODELS[TL].revision);
  assert.equal(saved.server.engineVersion, FAKE_VERSION);
  assert.equal(saved.command, ['vllm', ...VLLM_ARGS(TL)].join(' '));
  assert.deepEqual(saved.files, { 'model.safetensors': 'a'.repeat(64) });
});

test('сверки до первого рассказа: допуск модели, версия vLLM, id и root, контекст, веса — иначе ни одного рассказа', async () => {
  const failW = async () => { throw new Stop('weights_not_found'); };
  const cases = [
    [{ model: 'qwen/qwen3-8b' }, 'model_not_allowed'],
    [{ model: 't-tech/T-pro-it-2.0' }, 'model_not_allowed'],
    [{ vllmVersion: '' }, 'vllm_version_required'],
    [{ vllmVersion: '9.9.9' }, 'engine_version_mismatch'],
    [{ fetch: { models: [YA] } }, 'model_not_served'],
    [{ fetch: { root: '/any/other/weights' } }, 'model_root_mismatch'],
    [{ fetch: { maxModelLen: 8192 } }, 'context_mismatch'],
    [{ weights: failW }, 'weights_not_found'],
  ];
  for (const [o, code] of cases) {
    const sent = [];
    const spawned = [];
    const { fetch: f, ...rest } = o;
    assert.equal(await codeOf(go({ spawnImpl: fakeSpawn(spawned), fetchImpl: fakeVllm({ ...f, onRequest: (x) => sent.push(x) }), ...rest })), code);
    assert.equal(chats(sent).length, 0, code);
    assert.ok(spawned.every((c) => c.killed), `${code}: сервер остановлен`);
  }
});

test('предел минут: на модель не больше MAX_MINUTES, сумма — не больше MAX_TOTAL_MINUTES; резерв до запуска', async () => {
  assert.ok(MAX_MINUTES <= 90 && MAX_TOTAL_MINUTES <= 180);
  const out = await tmp();
  const setUsed = (used) => fs.writeFile(path.join(out, 'minutes.json'), JSON.stringify({ used }));
  const usedNow = async () => JSON.parse(await fs.readFile(path.join(out, 'minutes.json'), 'utf8')).used;
  await fs.mkdir(path.join(out, 'runs'), { recursive: true });
  // остаток 80 мин при --minutes=90 — прогон урезан до остатка, а не отказ; учёт — по факту
  await setUsed(100);
  const clock = { t: 0 };
  const r = await go({ outDir: out, minutes: 90, now: () => clock.t, fetchImpl: fakeVllm({ ms: 1000, now: clock }) });
  assert.equal(r.minutes, 80);
  assert.equal(r.stopped, null);
  const used = await usedNow();
  assert.ok(used > 100 && used <= 102, String(used));
  // общий предел исчерпан — отказ без запуска сервера
  await setUsed(180);
  const spawned = [];
  assert.equal(await codeOf(go({ outDir: out, spawnImpl: fakeSpawn(spawned), fetchImpl: fakeVllm() })), 'total_budget');
  assert.equal(spawned.length, 0);
  // процесс упал посреди прогона (ошибка не Stop) — резерв на всё время уже записан до запуска
  await setUsed(0);
  await assert.rejects(go({ outDir: out, minutes: 30, fetchImpl: fakeVllm(), weights: async () => { throw new Error('crash'); } }));
  assert.equal(await usedNow(), 30);
});

async function hub(id, revs, { blob = 'b'.repeat(64), tok = 'c'.repeat(40), weightsFile = true, extra = [] } = {}) {
  const root = await tmp();
  const repo = path.join(root, `models--${id.replace('/', '--')}`);
  for (const rev of revs) {
    const d = path.join(repo, 'snapshots', rev);
    await fs.mkdir(d, { recursive: true });
    if (weightsFile) await fs.symlink(`../../blobs/${blob}`, path.join(d, 'model-00001-of-00002.safetensors'));
    for (const f of ['tokenizer_config.json', ...extra]) await fs.symlink(`../../blobs/${tok}`, path.join(d, f));
  }
  return root;
}

test('веса: только нужная ревизия в кэше; отпечатки весов, шаблона чата и generation_config; иначе отказ', async () => {
  const rev = LOCAL_MODELS[TL].revision;
  assert.deepEqual(Object.keys(await weightsOf(TL, rev, await hub(TL, [rev], { extra: ['chat_template.jinja', 'generation_config.json', 'README.md'] }))),
    ['chat_template.jinja', 'generation_config.json', 'model-00001-of-00002.safetensors', 'tokenizer_config.json']);
  const code = (p) => p.then(() => null, (e) => e.code);
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, ['0'.repeat(40)]))), 'weights_not_found');
  assert.equal(await code(weightsOf(TL, rev, await tmp())), 'weights_not_found');
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, [rev, '0'.repeat(40)]))), 'other_revision_cached');
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, [rev], { blob: 'not-a-hash' }))), 'weights_unverified');
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, [rev], { weightsFile: false }))), 'weights_incomplete');
});

// подменные часы: черновик — draftMs, проверка — safetyMs
function timed(clock, { draftMs, safetyMs } = {}) {
  const base = fakeVllm();
  return async (url, init) => {
    if (init?.body) clock.t += JSON.parse(init.body).max_tokens <= 2000 ? safetyMs : draftMs;
    return base(url, init);
  };
}

test('прогноз: по среднему времени рассказа и не раньше пятого; черновик 60 с + проверка 5 с в 60 минут помещаются', async () => {
  const clock = { t: 0 };
  const logs = [];
  const r = await go({ minutes: 60, now: () => clock.t, log: (o) => logs.push(o), fetchImpl: timed(clock, { draftMs: 60_000, safetyMs: 5_000 }) });
  assert.equal(r.stopped, null, '32 × 65 с ≈ 35 мин — без ложной остановки');
  assert.equal(r.drafts.length, 32);
  const f = logs.find((o) => o.forecast);
  assert.equal(f.done, 5);
  assert.equal(f.perCaseSec, 65);
  assert.ok(!JSON.stringify(logs).match(/[а-яё]{4,}/i), 'в консоль — только числа и коды');
});

test('прогноз не помещается — time_budget после пятого рассказа, частичный результат сохранён', async () => {
  const clock = { t: 0 };
  const out = await tmp();
  // 32 × 65 с ≈ 35 мин в предел 20 мин не помещаются
  const r = await go({ outDir: out, minutes: 20, now: () => clock.t, fetchImpl: timed(clock, { draftMs: 60_000, safetyMs: 5_000 }) });
  assert.equal(r.stopped, 'time_budget');
  assert.equal(r.drafts.length, 5);
  const saved = JSON.parse(await fs.readFile(path.join(out, 'runs', 't-tech__T-lite-it-2.1.json'), 'utf8'));
  assert.equal(saved.stopped, 'time_budget');
  assert.equal(saved.drafts.length, 5);
});

const hanging = (base, which) => async (url, init) => {
  if (!String(url).endsWith('/chat/completions') || !which(JSON.parse(init.body))) return base(url, init);
  const alive = setTimeout(() => {}, 5000); // таймер AbortSignal.timeout не держит процесс: держит «сеть», как настоящий fetch
  return new Promise((_, rej) => init.signal.addEventListener('abort', () => { clearTimeout(alive); rej(init.signal.reason); }));
};

test('зависший вызов: дольше CALL_MS — ошибка рассказа и дальше; упирается в общий предел — time_budget', async () => {
  let first = true;
  const r = await go({ callMs: 30, fetchImpl: hanging(fakeVllm(), (b) => b.max_tokens > 2000 && first && !(first = false)) });
  assert.equal(r.stopped, null);
  assert.equal(r.drafts.length, 32);
  assert.equal(r.drafts[0].code, 'timeout');
  // общий предел: 50 мс реального времени
  const clock = { t: 0 };
  const r2 = await go({ minutes: 50 / 60_000, now: () => clock.t, fetchImpl: hanging(fakeVllm(), () => true) });
  assert.equal(r2.stopped, 'time_budget');
  assert.equal(r2.drafts.length, 0, 'оборванный рассказ не засчитан');
});

test('упавший сервер — остановка server_down, а не «плохая модель»; первый черновик отклонён — request_rejected', async () => {
  let n = 0;
  const base = fakeVllm();
  const down = async (url, init) => { if (String(url).endsWith('/chat/completions') && ++n > 20) throw new TypeError('fetch failed'); return base(url, init); };
  const r = await go({ fetchImpl: down });
  assert.equal(r.stopped, 'server_down');
  assert.equal(r.drafts.length, 10);
  assert.ok(r.drafts.every((d) => d.json), 'в результате только настоящие ответы');
  const base2 = fakeVllm(); // новый «сервер»: у прежнего порт уже занят
  const rejecting = async (url, init) => (String(url).endsWith('/chat/completions') ? { ok: false, status: 400, json: async () => ({}) } : base2(url, init));
  const r2 = await go({ fetchImpl: rejecting });
  assert.equal(r2.stopped, 'request_rejected');
  assert.equal(r2.drafts.length, 1);
});

test('сервер не поднялся или завершился — остановка без рассказов, процесс остановлен', async () => {
  const spawned = [];
  const never = async () => ({ ok: false, json: async () => ({}) });
  const clock = { t: 0 };
  const r = await go({ minutes: 1, now: () => (clock.t += 10_000), spawnImpl: fakeSpawn(spawned), fetchImpl: never });
  assert.equal(r.stopped, 'server_not_ready');
  assert.ok(spawned[0].killed);
  const exiting = () => ({ kill() {}, once(ev, fn) { if (ev === 'exit') setImmediate(fn); } });
  assert.equal((await go({ spawnImpl: exiting, fetchImpl: never, pollMs: 5 })).stopped, 'server_exited');
});

test('отчёт: меньше двух моделей — нет сравнения; две — таблица и слепая выдача с обеими', async () => {
  const out = await tmp();
  await go({ outDir: out, fetchImpl: fakeVllm() });
  assert.equal(await report({ outDir: out, log: quiet }).then(() => null, (e) => e.code), 'too_few_models');
  await go({ model: YA, outDir: out, fetchImpl: fakeVllm() });
  const { table } = await report({ outDir: out, log: quiet });
  assert.deepEqual(table.map((t) => t.model), [TL, YA]);
  const key = JSON.parse(await fs.readFile(path.join(out, 'blind-key.json'), 'utf8'));
  assert.deepEqual(Object.values(key).sort(), [TL, YA].sort());
  const md = await fs.readFile(path.join(out, 'table.md'), 'utf8');
  assert.ok(md.includes(LOCAL_MODELS[YA].revision.slice(0, 12)));
});

test('порт 8000 уже занят чужим сервером — отказ port_busy, свой vLLM не запускается, рассказов нет', async () => {
  const spawned = [];
  const sent = [];
  // fakeVllm отвечает с первого же опроса — как сервер, оставшийся от ручного запуска
  assert.equal(await codeOf(go({ spawnImpl: fakeSpawn(spawned), fetchImpl: fakeVllm({ busy: true, onRequest: (x) => sent.push(x) }) })), 'port_busy');
  assert.equal(spawned.length, 0);
  assert.equal(chats(sent).length, 0);
});

test('Ctrl-C: остановка interrupted после текущего вызова, частичный результат и время сохранены', async () => {
  let stop = false;
  let n = 0;
  const base = fakeVllm();
  const f = async (url, init) => { if (String(url).endsWith('/chat/completions') && ++n === 7) stop = true; return base(url, init); };
  const out = await tmp();
  const r = await go({ outDir: out, interrupted: () => stop, fetchImpl: f });
  assert.equal(r.stopped, 'interrupted');
  assert.ok(r.drafts.length >= 3 && r.drafts.length <= 4, String(r.drafts.length));
  const saved = JSON.parse(await fs.readFile(path.join(out, 'runs', 't-tech__T-lite-it-2.1.json'), 'utf8'));
  assert.equal(saved.stopped, 'interrupted');
});
