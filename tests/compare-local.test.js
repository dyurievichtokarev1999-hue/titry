// Б1, шаг 2: локальный режим сравнения (своя GPU, vLLM). Только автономные проверки: подменный сервер и подменный кэш весов.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runLocal, report, fakeVllm, weightsOf, localUrl, LOCAL_MODELS, MAX_MINUTES } from '../scripts/compare-local.mjs';
import { loadCases } from '../scripts/compare-open-models.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'cmpl-'));
const quiet = () => {};
const TL = 't-tech/T-lite-it-2.1';
const YA = 'yandex/YandexGPT-5-Lite-8B-instruct';
const W = async () => ({ 'model.safetensors': 'a'.repeat(64) });
const go = (o) => runLocal({ model: TL, log: quiet, weights: W, ...o });
const fail = (o) => go(o).then(() => null, (e) => e.code);

test('локально: ровно 32 разрешённых рассказа, черновик и проверка на каждый, только на сервер этой машины', async () => {
  const sent = [];
  const out = await tmp();
  const r = await go({ outDir: out, fetchImpl: fakeVllm({ onRequest: (x) => sent.push(x) }) });
  const cases = await loadCases();
  assert.equal(r.stopped, null);
  assert.equal(sent.filter((x) => !x.safety).length, 32);
  assert.equal(sent.filter((x) => x.safety).length, 32);
  assert.deepEqual(new Set(sent.map((x) => x.story)), new Set(cases.map((c) => c.story)));
  assert.ok(sent.every((x) => x.url === 'http://127.0.0.1:8000/v1/chat/completions'));
  assert.ok(sent.every((x) => x.model === TL && x.body.chat_template_kwargs.enable_thinking === false), 'T-lite — только non-thinking');
  assert.ok(sent.every((x) => x.body.response_format?.type === 'json_schema'), 'ответ — по схеме бота');
  const saved = JSON.parse(await fs.readFile(path.join(out, 'runs', 't-tech__T-lite-it-2.1.json'), 'utf8'));
  assert.equal(saved.model.revision, LOCAL_MODELS[TL].revision);
  assert.equal(saved.server.engineVersion, '0.0.0-fake');
  assert.deepEqual(saved.files, { 'model.safetensors': 'a'.repeat(64) });
});

test('чужой адрес, https и мусор — отказ до первого вызова', async () => {
  for (const url of ['http://example.com/v1', 'https://127.0.0.1:8000/v1', 'http://10.0.0.5:8000/v1', 'http://127.0.0.1.example.com/v1', 'не адрес']) {
    let n = 0;
    assert.ok(['not_local', 'bad_url'].includes(await fail({ url, outDir: await tmp(), fetchImpl: async () => { n++; } })), url);
    assert.equal(n, 0, url);
  }
  assert.equal(localUrl('http://localhost:8000/v1/'), 'http://localhost:8000/v1');
});

test('модель без допуска, не та модель на сервере, другой контекст, неизвестная версия vLLM — ни одного рассказа', async () => {
  const cases = [
    [{ model: 'qwen/qwen3-8b' }, 'model_not_allowed'],
    [{ model: 't-tech/T-pro-it-2.0' }, 'model_not_allowed'],
    [{ fetchImpl: fakeVllm({ models: [YA] }) }, 'model_not_served'],
    [{ fetchImpl: fakeVllm({ maxModelLen: 8192 }) }, 'context_mismatch'],
    [{ fetchImpl: fakeVllm({ version: '' }) }, 'engine_version_unknown'],
    [{ weights: async () => { throw Object.assign(new Error(), { code: 'weights_not_found' }); } }, null],
  ];
  for (const [o, code] of cases) {
    const sent = [];
    const got = await fail({ outDir: await tmp(), fetchImpl: fakeVllm({ onRequest: (x) => sent.push(x) }), ...o });
    if (code) assert.equal(got, code);
    else assert.ok(got, 'ошибка проверки весов останавливает');
    assert.equal(sent.length, 0, JSON.stringify(o.model || code));
  }
  assert.ok(Number(MAX_MINUTES) <= 120);
});

async function hub(id, revs, { blob = 'b'.repeat(64), tok = 'c'.repeat(40), weightsFile = true } = {}) {
  const root = await tmp();
  const repo = path.join(root, `models--${id.replace('/', '--')}`);
  await fs.mkdir(path.join(repo, 'blobs'), { recursive: true });
  for (const rev of revs) {
    const d = path.join(repo, 'snapshots', rev);
    await fs.mkdir(d, { recursive: true });
    if (weightsFile) await fs.symlink(`../../blobs/${blob}`, path.join(d, 'model-00001-of-00002.safetensors'));
    await fs.symlink(`../../blobs/${tok}`, path.join(d, 'tokenizer_config.json'));
  }
  return root;
}

test('веса: только нужная ревизия в кэше, SHA256 — из имён блобов; иначе отказ', async () => {
  const rev = LOCAL_MODELS[TL].revision;
  assert.deepEqual(await weightsOf(TL, rev, await hub(TL, [rev])), { 'model-00001-of-00002.safetensors': 'b'.repeat(64), 'tokenizer_config.json': 'c'.repeat(40) });
  const code = (p) => p.then(() => null, (e) => e.code);
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, ['0'.repeat(40)]))), 'weights_not_found');
  assert.equal(await code(weightsOf(TL, rev, await tmp())), 'weights_not_found');
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, [rev, '0'.repeat(40)]))), 'other_revision_cached');
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, [rev], { blob: 'not-a-hash' }))), 'weights_unverified');
  assert.equal(await code(weightsOf(TL, rev, await hub(TL, [rev], { weightsFile: false }))), 'weights_incomplete');
});

test('время: прогноз не помещается в предел — остановка time_budget, частичный результат сохранён', async () => {
  const clock = { t: 0 };
  const now = () => clock.t;
  const logs = [];
  const out = await tmp();
  // вызов — 20 с; предел 10 минут: после первого рассказа прогноз 31×2×20 с ≈ 20,7 мин — не помещается
  const r = await go({ outDir: out, minutes: 10, now, log: (o) => logs.push(o), fetchImpl: fakeVllm({ ms: 20_000, now: clock }) });
  assert.equal(r.stopped, 'time_budget');
  assert.equal(r.drafts.length, 1);
  assert.equal(r.safety.length, 1);
  const saved = JSON.parse(await fs.readFile(path.join(out, 'runs', 't-tech__T-lite-it-2.1.json'), 'utf8'));
  assert.equal(saved.stopped, 'time_budget');
  assert.equal(saved.drafts.length, 1);
  // с запасом по времени — весь набор и прогноз после пятого рассказа
  const clock2 = { t: 0 };
  const r2 = await go({ outDir: await tmp(), minutes: 60, now: () => clock2.t, log: (o) => logs.push(o), fetchImpl: fakeVllm({ ms: 20_000, now: clock2 }) });
  assert.equal(r2.stopped, null);
  assert.equal(r2.drafts.length, 32);
  const f = logs.find((o) => o.forecast);
  assert.equal(f.done, 5);
  assert.equal(f.medianMs, 20_000);
  assert.ok(!JSON.stringify(logs).match(/[а-яё]{4,}/i), 'в консоль — только числа и коды');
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

test('зависший вызов обрывается по оставшемуся времени — time_budget, а не ошибка рассказа', async () => {
  const clock = { t: 0 };
  const out = await tmp();
  const base = fakeVllm();
  let calls = 0;
  // первый вызов черновика «висит», пока не придёт обрыв; предел — 50 мс реального времени через подменные часы
  const hang = async (url, init) => {
    if (!String(url).endsWith('/chat/completions')) return base(url, init);
    calls++;
    const alive = setTimeout(() => {}, 5000); // таймер AbortSignal.timeout не держит процесс: держит «сеть», как настоящий fetch
    return new Promise((_, rej) => init.signal.addEventListener('abort', () => { clearTimeout(alive); rej(init.signal.reason); }));
  };
  const r = await go({ outDir: out, minutes: 50 / 60_000, now: () => clock.t, fetchImpl: hang });
  assert.equal(r.stopped, 'time_budget');
  assert.equal(calls, 1);
  assert.equal(r.drafts.length, 0, 'оборванный рассказ не засчитан');
});
