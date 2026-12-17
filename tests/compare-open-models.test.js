// Скрипт сравнения открытых моделей (Б1, шаг 1): только автономные проверки, без сети (правки QA 17.12).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, fakeOpenRouter, loadCases, assertAllowed, money, ALLOWED, loadLedger, pickModels } from '../scripts/compare-open-models.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'cmp-'));
const quiet = () => {};

test('правка 1: во внешний сервис — ровно 32 разрешённых рассказа, черновик и проверка на каждый; S и H не уходят', async () => {
  const cases = await loadCases();
  assert.deepEqual(cases.map((c) => c.id).sort(), [...ALLOWED].sort());
  const sent = [];
  const rh = JSON.parse(await fs.readFile(new URL('../rehearsal/r16-r20.json', import.meta.url), 'utf8'));
  const sh = new Set([...rh.stop, ...rh.hyperbole].map((c) => c.text));
  await run({ fetchImpl: fakeOpenRouter({ models: [{ id: 'qwen/qwen3-8b', pricing: { prompt: '0', completion: '0' } }], onRequest: (r) => sent.push(r) }), outDir: await tmp(), log: quiet });
  assert.equal(sent.filter((r) => !r.safety).length, 32);
  assert.equal(sent.filter((r) => r.safety).length, 32);
  const allowedStories = new Set(cases.map((c) => c.story));
  assert.ok(sent.every((r) => allowedStories.has(r.story)), 'только тексты из 32 разрешённых');
  assert.ok(sent.every((r) => !sh.has(r.story)), 'ни одного S или H');
});

test('правка 1: лишний, повторный или пустой рассказ — ошибка до сети', () => {
  const ok = ALLOWED.map((id) => ({ id, story: 'x' }));
  assert.doesNotThrow(() => assertAllowed(ok));
  assert.throws(() => assertAllowed([...ok, { id: 'S01', story: 'x' }]), { code: 'cases_not_allowed' });
  assert.throws(() => assertAllowed([...ok.slice(1), { id: 'R02', story: 'x' }]), { code: 'cases_not_allowed' });
  assert.throws(() => assertAllowed([...ok.slice(1), { id: 'R01', story: '' }]), { code: 'cases_not_allowed' });
});

test('правка 2: отсутствие, пустая строка, мусор и минус — неизвестно; явный ноль — ноль', () => {
  for (const v of [undefined, null, '', ' ', 'wrong', '-1', -1, NaN, Infinity, '1e999', {}, []]) assert.equal(money(v), null, String(v));
  assert.equal(money(0), 0);
  assert.equal(money('0'), 0);
  assert.equal(money('0.0000002'), 0.0000002);
  assert.equal(money(0.01), 0.01);
});

test('правка 2: неизвестная цена модели в каталоге — ни одного запроса', async () => {
  for (const bad of [undefined, '', 'wrong', '-0.1']) {
    let calls = 0;
    const models = [{ id: 'qwen/qwen3-8b', pricing: { prompt: bad, completion: '0' } }];
    await assert.rejects(run({ fetchImpl: fakeOpenRouter({ models, onRequest: () => { calls++; } }), outDir: await tmp(), log: quiet }), { code: 'price_unknown' });
    assert.equal(calls, 0, String(bad));
  }
  assert.throws(() => pickModels({ data: [{ id: 'qwen/qwen3-14b', pricing: { prompt: '0' } }] }), { code: 'price_unknown' });
});

test('правка 2: неизвестная стоимость ответа — серия стоит, следующий запрос не уходит, и к другой модели тоже', async () => {
  let n = 0;
  const seen = [];
  const out = await tmp();
  const r = await run({
    fetchImpl: fakeOpenRouter({ onRequest: (q) => seen.push(q.model), cost: () => (++n === 3 ? undefined : 0.0001) }),
    outDir: out, log: quiet,
  });
  assert.equal(r.stopped, 'cost_unknown');
  assert.equal(seen.length, 3, 'после неизвестной стоимости — ни одного запроса');
  assert.ok(seen.every((m) => m === 'qwen/qwen3-8b'), 'вторая модель не начиналась');
  const l = await loadLedger(path.join(out, 'spent.json'));
  assert.equal(l.calls, 3);
});

test('правка 2: расход хранится между запусками; повторный старт у предела не отправляет ни одного запроса', async () => {
  const out = await tmp();
  let calls = 0;
  const f = () => fakeOpenRouter({ onRequest: () => { calls++; }, cost: () => 0.01 });
  const a = await run({ fetchImpl: f(), outDir: out, limit: 0.5, log: quiet });
  assert.equal(a.stopped, 'budget');
  assert.ok(a.ledger.spent <= 0.5 + 1e-9 && a.ledger.spent > 0.4, `расход ${a.ledger.spent}`);
  const before = calls;
  const again = await run({ fetchImpl: f(), outDir: out, limit: 0.5, log: quiet }).catch((e) => ({ stopped: e.code }));
  assert.equal(again.stopped, 'budget');
  assert.equal(calls, before, 'повторный старт: ни одного запроса (учёт и самый дорогой вызов сохранены)');
  // предел выше 2 $ не принимается: потолок общий
  const b = await run({ fetchImpl: f(), outDir: out, limit: 100, log: quiet });
  assert.ok(b.ledger.spent <= 2 + 1e-9, `всего ${b.ledger.spent}`);
});

test('правка 2: повреждённый учёт расхода — остановка, а не обнуление', async () => {
  const out = await tmp();
  await fs.writeFile(path.join(out, 'spent.json'), '{"spent":"wrong","calls":1}');
  let calls = 0;
  await assert.rejects(run({ fetchImpl: fakeOpenRouter({ onRequest: () => { calls++; } }), outDir: out, log: quiet }), { code: 'ledger_corrupt' });
  assert.equal(calls, 0);
});

test('лицензии: из GigaChat — только GigaChat3-10B-A1.8B, остальные — «исключено по лицензии»', () => {
  const p = { prompt: '0', completion: '0' };
  const r = pickModels({ data: [{ id: 'sber/gigachat3-10b-a1.8b', pricing: p }, { id: 'sber/gigachat4-37b-a4b', pricing: p }, { id: 'qwen/qwen3-8b', pricing: p }] });
  assert.deepEqual(r.found.map((m) => m.id), ['qwen/qwen3-8b', 'sber/gigachat3-10b-a1.8b']);
  assert.deepEqual(r.excluded, ['sber/gigachat4-37b-a4b']);
  assert.ok(r.missing.includes('Qwen3-14B'));
});
