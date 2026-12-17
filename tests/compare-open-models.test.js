// Скрипт сравнения открытых моделей (Б1, шаг 1): только автономные проверки, без сети (правки QA 17.12 и разбора).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, fakeOpenRouter, loadCases, assertAllowed, money, ALLOWED, pickModels, LIMIT_MAX } from '../scripts/compare-open-models.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'cmp-'));
const quiet = () => {};
const first = (o) => run({ newLedger: true, log: quiet, ...o }); // первый запуск в новой папке
const again = (o) => run({ log: quiet, ...o }).catch((e) => ({ stopped: e.code }));
const ledgerOf = async (out) => JSON.parse(await fs.readFile(path.join(out, 'spent.json'), 'utf8'));
const isModels = (url) => String(url).endsWith('/models');

test('правка 1: во внешний сервис — ровно 32 разрешённых рассказа, черновик и проверка на каждый; S и H не уходят', async () => {
  const cases = await loadCases();
  assert.deepEqual(cases.map((c) => c.id).sort(), [...ALLOWED].sort());
  const sent = [];
  const rh = JSON.parse(await fs.readFile(new URL('../rehearsal/r16-r20.json', import.meta.url), 'utf8'));
  const sh = new Set([...rh.stop, ...rh.hyperbole].map((c) => c.text));
  const out = await tmp();
  await first({ fetchImpl: fakeOpenRouter({ models: [{ id: 'qwen/qwen3-8b', pricing: { prompt: '0', completion: '0' } }], onRequest: (r) => sent.push(r) }), outDir: out });
  const l = await ledgerOf(out);
  assert.ok(Math.abs(l.spent - 64 * 0.0001) < 1e-9, `резерв заменён фактом: ${l.spent}`);
  assert.equal(l.pending, 0);
  assert.equal(l.stopped, null);
  assert.equal(l.calls, 64);
  assert.equal(sent.filter((r) => !r.safety).length, 32);
  assert.equal(sent.filter((r) => r.safety).length, 32);
  assert.deepEqual(new Set(sent.map((r) => r.story)), new Set(cases.map((c) => c.story)), 'ровно тексты 32 рассказов');
  assert.ok(sent.every((r) => !sh.has(r.story)), 'ни одного S или H');
});

test('правка 1: лишний, повторный или изменённый рассказ — ошибка до сети', async () => {
  const ok = await loadCases();
  assert.doesNotThrow(() => assertAllowed(ok));
  assert.throws(() => assertAllowed([...ok, { id: 'S01', story: 'x' }]), { code: 'cases_not_allowed' });
  assert.throws(() => assertAllowed([...ok.slice(1), { ...ok[1] }]), { code: 'cases_not_allowed' });
  assert.throws(() => assertAllowed([{ ...ok[0], story: `${ok[0].story} ` }, ...ok.slice(1)]), { code: 'cases_not_allowed' }, 'текст сверяется по отпечатку');
});

test('правка 2: отсутствие, пустая строка, мусор и минус — неизвестно; явный ноль — ноль', () => {
  for (const v of [undefined, null, '', ' ', 'wrong', '-1', -1, NaN, Infinity, '1e999', {}, []]) assert.equal(money(v), null, String(v));
  assert.equal(money(0), 0);
  assert.equal(money('0'), 0);
  assert.equal(money('0.0000002'), 0.0000002);
});

test('правка 2: неизвестная цена модели в каталоге (и плата за запрос) — ни одного запроса', async () => {
  for (const pricing of [{ prompt: undefined, completion: '0' }, { prompt: '', completion: '0' }, { prompt: 'wrong', completion: '0' },
    { prompt: '-0.1', completion: '0' }, { prompt: '0', completion: '0', request: 'wrong' }]) {
    let calls = 0;
    await assert.rejects(first({ fetchImpl: fakeOpenRouter({ models: [{ id: 'qwen/qwen3-8b', pricing }], onRequest: () => { calls++; } }), outDir: await tmp() }), { code: 'price_unknown' });
    assert.equal(calls, 0, JSON.stringify(pricing));
  }
  // замок снят и после обычной ошибки
  const out = await tmp();
  await assert.rejects(first({ fetchImpl: fakeOpenRouter({ models: [{ id: 'qwen/qwen3-8b', pricing: {} }] }), outDir: out }), { code: 'price_unknown' });
  await assert.rejects(fs.stat(path.join(out, 'spent.lock')), { code: 'ENOENT' });
});

test('факт дороже оценки: превышение предела — не больше одного вызова, дальше остановка', async () => {
  const out = await tmp();
  const r = await first({ fetchImpl: fakeOpenRouter({ cost: () => 0.2 }), outDir: out, limit: 0.5 });
  assert.equal(r.stopped, 'budget');
  assert.ok(r.ledger.spent <= 0.5 + 0.2 + 1e-9, `расход ${r.ledger.spent}`);
});

test('правка 2: неизвестная стоимость ответа или обрыв — серия стоит, к другой модели не переходит, повторный старт ждёт сверки', async () => {
  for (const bad of [undefined, '', 'wrong', -1, 'throw']) {
    let n = 0;
    const seen = [];
    const base = fakeOpenRouter({ onRequest: (q) => seen.push(q.model), cost: () => (n === 3 ? bad : 0.0001) });
    const fetchImpl = async (url, init) => {
      if (!isModels(url) && ++n === 3 && bad === 'throw') { seen.push('обрыв'); throw new Error('обрыв'); }
      return base(url, init);
    };
    const out = await tmp();
    const r = await first({ fetchImpl, outDir: out });
    assert.equal(r.stopped, 'cost_unknown', String(bad));
    assert.equal(seen.length, 3, `после неизвестной стоимости — ни одного запроса (${bad})`);
    const l = await ledgerOf(out);
    assert.ok(l.pending > 0 && l.stopped === 'cost_unknown', 'резерв и остановка сохранены');
    assert.equal((await again({ fetchImpl, outDir: out })).stopped, 'reconcile');
    assert.equal(seen.length, 3, 'повторный старт: ни одного запроса до сверки');
  }
});

test('правка 2: расход хранится между запусками; повторный старт у предела — ни одного запроса; предел не выше 1.9 $', async () => {
  const out = await tmp();
  let calls = 0;
  const f = () => fakeOpenRouter({ onRequest: () => { calls++; }, cost: () => 0.01 });
  const a = await first({ fetchImpl: f(), outDir: out, limit: 0.5 });
  assert.equal(a.stopped, 'budget');
  assert.ok(a.ledger.spent <= 0.5 + 1e-9 && a.ledger.spent > 0.4, `расход ${a.ledger.spent}`);
  const before = calls;
  assert.equal((await again({ fetchImpl: f(), outDir: out, limit: 0.5 })).stopped, 'budget');
  assert.equal(calls, before, 'повторный старт: ни одного запроса');
  const b = await again({ fetchImpl: f(), outDir: out, limit: 100 });
  assert.ok(b.ledger.spent <= LIMIT_MAX + 1e-9, `всего ${b.ledger.spent}`);
});

test('учёт: нет файла без --new-ledger, повреждённый файл, сбой записи — остановка без запросов', async () => {
  let calls = 0;
  const f = fakeOpenRouter({ onRequest: () => { calls++; } });
  assert.equal((await again({ fetchImpl: f, outDir: await tmp() })).stopped, 'ledger_missing');
  const bad = await tmp();
  await fs.writeFile(path.join(bad, 'spent.json'), '{"spent":"wrong","calls":1}');
  assert.equal((await again({ fetchImpl: f, outDir: bad })).stopped, 'ledger_corrupt');
  assert.equal(calls, 0);
  // запись учёта не удаётся (на месте временного файла — папка): резерв не записан — запрос не уходит
  const ro = await tmp();
  await fs.mkdir(path.join(ro, 'spent.json.tmp'));
  const r = await first({ fetchImpl: f, outDir: ro });
  assert.equal(r.stopped, 'ledger_write');
  assert.equal(calls, 0);
});

test('один запуск за раз: занятый замок — остановка без запросов', async () => {
  const out = await tmp();
  await fs.writeFile(path.join(out, 'spent.lock'), '');
  let calls = 0;
  assert.equal((await again({ fetchImpl: fakeOpenRouter({ onRequest: () => { calls++; } }), outDir: out, newLedger: true })).stopped, 'locked');
  assert.equal(calls, 0);
});

test('лицензии: из GigaChat — только GigaChat3-10B-A1.8B, остальные — «исключено по лицензии»', () => {
  const p = { prompt: '0', completion: '0' };
  const r = pickModels({ data: [{ id: 'sber/gigachat3-10b-a1.8b', pricing: p }, { id: 'sber/gigachat4-37b-a4b', pricing: p }, { id: 'qwen/qwen3-8b', pricing: p }] });
  assert.deepEqual(r.found.map((m) => m.id), ['qwen/qwen3-8b', 'sber/gigachat3-10b-a1.8b']);
  assert.deepEqual(r.excluded, ['sber/gigachat4-37b-a4b']);
  assert.ok(r.missing.includes('Qwen3-14B'));
});
