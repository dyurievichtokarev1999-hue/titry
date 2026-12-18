// Скрипт сравнения открытых моделей (Б1, шаг 1): только автономные проверки, без сети (правки QA 17.12, итог по a1e5335).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, fakeOpenRouter, loadCases, assertAllowed, money, ALLOWED, pickModels, endpointPrices, LIMIT_MAX } from '../scripts/compare-open-models.mjs';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'cmp-'));
const quiet = () => {};
// механика учёта проверяется и на одной модели (minModels: 1); правило «меньше двух — без сравнения» — отдельный тест
const first = (o) => run({ newLedger: true, log: quiet, minModels: 1, ...o }); // первый запуск в новой папке
const again = (o) => run({ log: quiet, minModels: 1, ...o }).catch((e) => ({ stopped: e.code }));
const ledgerOf = async (out) => JSON.parse(await fs.readFile(path.join(out, 'spent.json'), 'utf8'));
const isModels = (url) => String(url).endsWith('/models') || String(url).endsWith('/endpoints');
const ONE = [{ id: 'qwen/qwen3-8b' }];
const ep = (pricing) => ({ 'qwen/qwen3-8b': [{ tag: 'p1', pricing }] });
const FREE = ep({ prompt: '0', completion: '0', request: '0' });

test('правка 1: во внешний сервис — ровно 32 разрешённых рассказа, черновик и проверка на каждый; S и H не уходят', async () => {
  const cases = await loadCases();
  assert.deepEqual(cases.map((c) => c.id).sort(), [...ALLOWED].sort());
  const sent = [];
  const rh = JSON.parse(await fs.readFile(new URL('../rehearsal/r16-r20.json', import.meta.url), 'utf8'));
  const sh = new Set([...rh.stop, ...rh.hyperbole].map((c) => c.text));
  const out = await tmp();
  await first({ fetchImpl: fakeOpenRouter({ models: ONE, endpoints: FREE, cost: () => 0, onRequest: (r) => sent.push(r) }), outDir: out });
  const l = await ledgerOf(out);
  assert.equal(l.spent, 0, 'резерв заменён фактом');
  assert.equal(l.pending, 0);
  assert.equal(l.stopped, null);
  assert.equal(l.calls, 64);
  assert.equal(sent.filter((r) => !r.safety).length, 32);
  assert.equal(sent.filter((r) => r.safety).length, 32);
  assert.deepEqual(new Set(sent.map((r) => r.story)), new Set(cases.map((c) => c.story)), 'ровно тексты 32 рассказов');
  assert.ok(sent.every((r) => !sh.has(r.story)), 'ни одного S или H');
  assert.ok(sent.every((r) => r.provider.allow_fallbacks === false && r.provider.only.join() === 'p1'), 'только провайдеры с посчитанной ценой');
});

test('правка 1: лишний, повторный или изменённый рассказ — ошибка до сети', async () => {
  const ok = await loadCases();
  assert.doesNotThrow(() => assertAllowed(ok));
  assert.throws(() => assertAllowed([...ok, { id: 'S01', story: 'x' }]), { code: 'cases_not_allowed' });
  assert.throws(() => assertAllowed([...ok.slice(1), { ...ok[1] }]), { code: 'cases_not_allowed' });
  assert.throws(() => assertAllowed([{ ...ok[0], story: `${ok[0].story} ` }, ...ok.slice(1)]), { code: 'cases_not_allowed' }, 'текст сверяется по отпечатку');
});

test('money: отсутствие, null, пустая строка, мусор и минус — неизвестно; явный ноль — ноль', () => {
  for (const v of [undefined, null, '', ' ', 'wrong', '-1', -1, NaN, Infinity, '1e999', {}, []]) assert.equal(money(v), null, String(v));
  assert.equal(money(0), 0);
  assert.equal(money('0'), 0);
  assert.equal(money('0.0000002'), 0.0000002);
});

test('QA a1e5335, п. 1: остаток 0.12 $, верхняя граница вызова 0.13 $ — ноль отправок', async () => {
  const out = await tmp();
  await fs.writeFile(path.join(out, 'spent.json'), JSON.stringify({ spent: 1.78, calls: 0, maxCost: 0, pending: 0, stopped: null }));
  let sent = 0;
  const r = await again({ fetchImpl: fakeOpenRouter({ models: ONE, endpoints: ep({ prompt: '0', completion: '0', request: '0.13' }), onRequest: () => { sent++; } }), outDir: out, limit: 1.9 });
  assert.equal(r.stopped, 'budget');
  assert.equal(sent, 0, 'ни одной отправки');
  assert.ok(Math.abs((await ledgerOf(out)).spent - 1.78) < 1e-9, 'учёт не тронут');
  // граница — максимум по всем провайдерам: дешёвый провайдер рядом с дорогим её не снижает
  sent = 0;
  const two = { 'qwen/qwen3-8b': [{ tag: 'cheap', pricing: { prompt: '0', completion: '0', request: '0' } }, { tag: 'dear', pricing: { prompt: '0', completion: '0', request: '0.13' } }] };
  const r2 = await again({ fetchImpl: fakeOpenRouter({ models: ONE, endpoints: two, onRequest: () => { sent++; } }), outDir: out, limit: 1.9 });
  assert.equal(r2.stopped, 'budget');
  assert.equal(sent, 0);
});

test('QA a1e5335, п. 1: факт дороже верхней границы — остановка всей серии, следующий запуск ждёт сверки', async () => {
  const out = await tmp();
  let sent = 0;
  const p = [{ tag: 'p', pricing: { prompt: '0', completion: '0', request: '0.001' } }];
  const f = fakeOpenRouter({ endpoints: { 'qwen/qwen3-8b': p, 'qwen/qwen3-14b': p }, cost: () => 0.2, onRequest: () => { sent++; } });
  const r = await first({ fetchImpl: f, outDir: out });
  assert.equal(r.stopped, 'cost_over_bound');
  assert.equal(sent, 1, 'после первого же превышения — ни одного запроса, и к другой модели тоже');
  assert.equal((await again({ fetchImpl: f, outDir: out })).stopped, 'reconcile');
  assert.equal(sent, 1);
});

test('QA a1e5335, п. 2: отсутствующий или null pricing.request (и любая неизвестная цена провайдера) — модель пропускается без вызовов', async () => {
  for (const pricing of [{ prompt: '0', completion: '0' }, { prompt: '0', completion: '0', request: null }, { prompt: '0', completion: '0', request: '' },
    { prompt: undefined, completion: '0', request: '0' }, { prompt: 'wrong', completion: '0', request: '0' }, { prompt: '-0.1', completion: '0', request: '0' },
    { prompt: '0', completion: '0', request: '0', internal_reasoning: null }]) {
    let sent = 0;
    const r = await first({ fetchImpl: fakeOpenRouter({ models: ONE, endpoints: ep(pricing), onRequest: () => { sent++; } }), outDir: await tmp() });
    assert.equal(sent, 0, JSON.stringify(pricing));
    assert.deepEqual(r.skipped.map((x) => x.id), ['qwen/qwen3-8b']);
    assert.match(r.skipped[0].reason, /^price:/);
  }
  assert.equal(endpointPrices({ data: { endpoints: [] } }), null, 'нет провайдеров — нет границы');
  assert.deepEqual(endpointPrices({ data: { endpoints: [{ tag: 'p', pricing: { prompt: '0', completion: '0', request: '0' } }] } }),
    { prompt: 0, completion: 0, request: 0, only: ['p'] }, 'явный ноль — ноль');
});

test('QA a1e5335, п. 3: только точные id допущенных моделей; похожие по подстроке и версии — не запускаются', async () => {
  const data = ['qwen/qwen3-8b', 'demo/qwen3-8b-finetune', 'qwen/qwen3-8b:free', 'demo/gigachat3-10b-unverified', 'demo/t-prototype', 'sber/gigachat4-37b-a4b']
    .map((id) => ({ id }));
  const r = pickModels({ data });
  assert.deepEqual(r.found.map((m) => m.id), ['qwen/qwen3-8b']);
  assert.deepEqual(r.excluded.sort(), ['demo/gigachat3-10b-unverified', 'demo/qwen3-8b-finetune', 'demo/t-prototype', 'qwen/qwen3-8b:free', 'sber/gigachat4-37b-a4b'].sort());
  const sentModels = new Set();
  const endpoints = Object.fromEntries(data.map((m) => [m.id, [{ tag: 'p', pricing: { prompt: '0', completion: '0', request: '0' } }]]));
  await first({ fetchImpl: fakeOpenRouter({ models: data, endpoints, cost: () => 0, onRequest: (q) => sentModels.add(q.model) }), outDir: await tmp() });
  assert.deepEqual([...sentModels], ['qwen/qwen3-8b'], 'вызовы — только точному допущенному id');
});

test('неизвестная стоимость ответа или обрыв — серия стоит, к другой модели не переходит, повторный старт ждёт сверки', async () => {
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

test('расход хранится между запусками; повторный старт у предела — ни одного запроса; предел не выше 1.9 $', async () => {
  const out = await tmp();
  let calls = 0;
  const p = [{ tag: 'p', pricing: { prompt: '0', completion: '0', request: '0.01' } }];
  const f = () => fakeOpenRouter({ endpoints: { 'qwen/qwen3-8b': p, 'qwen/qwen3-14b': p }, onRequest: () => { calls++; }, cost: () => 0.01 });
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
  const ro = await tmp();
  await fs.mkdir(path.join(ro, 'spent.json.tmp'));
  const r = await first({ fetchImpl: f, outDir: ro });
  assert.equal(r.stopped, 'ledger_write');
  assert.equal(calls, 0);
});

test('один запуск за раз: занятый замок — остановка без запросов; после ошибки замок снят', async () => {
  const out = await tmp();
  await fs.writeFile(path.join(out, 'spent.lock'), '');
  let calls = 0;
  assert.equal((await again({ fetchImpl: fakeOpenRouter({ onRequest: () => { calls++; } }), outDir: out, newLedger: true })).stopped, 'locked');
  assert.equal(calls, 0);
  const out2 = await tmp();
  await assert.rejects(first({ fetchImpl: async () => { throw new Error('каталог недоступен'); }, outDir: out2 }));
  await assert.rejects(fs.stat(path.join(out2, 'spent.lock')), { code: 'ENOENT' });
});

test('граница: вход — max(prompt, кэш), выход — max(completion, reasoning), по всем провайдерам; точное значение', async () => {
  const { callBound, perM, TEMPLATE_TOKENS } = await import('../scripts/compare-open-models.mjs');
  const pr = endpointPrices({ data: { endpoints: [
    { tag: 'a', pricing: { prompt: '0.000001', completion: '0.000002', request: '0', input_cache_write: '0.000003' } },
    { tag: 'b', pricing: { prompt: '0.000002', completion: '0.000001', internal_reasoning: '0.000004', request: '0.0001', image: '0', discount: 0 } },
  ] } });
  assert.deepEqual(pr, { prompt: 0.000003, completion: 0.000004, request: 0.0001, only: ['a', 'b'] });
  const body = { messages: [{ role: 'user', content: 'Утро' }], max_tokens: 100 };
  const inBytes = Buffer.byteLength(JSON.stringify(body.messages)) + Buffer.byteLength('{}') + TEMPLATE_TOKENS;
  assert.ok(Math.abs(callBound(pr, body) - (0.000003 * inBytes + 0.000004 * 100 + 0.0001)) < 1e-15);
  // незнакомая или ненулевая «лишняя» статья цены — границы нет, модель пропускается
  for (const extra of [{ image: '0.001' }, { new_fee: '0' }, { web_search: null }]) {
    assert.equal(endpointPrices({ data: { endpoints: [{ tag: 'a', pricing: { prompt: '0', completion: '0', request: '0', ...extra } }] } }), null, JSON.stringify(extra));
  }
  // max_price без хвоста округления
  assert.equal(perM(0.0000002), 0.2);
  assert.equal(perM(0.0000001), 0.1);
  assert.equal(perM(0.00000005), 0.05);
});

test('точные id: имена из прототипа объекта и повтор id в каталоге не дают допуска и двойного прогона', () => {
  const r = pickModels({ data: [{ id: 'constructor' }, { id: '__proto__' }, { id: 'toString' }, { id: 'qwen/qwen3-8b' }, { id: 'qwen/qwen3-8b' }] });
  assert.deepEqual(r.found.map((m) => m.id), ['qwen/qwen3-8b']);
});

test('выгрузка каталога: только чтение /models — ни вызовов моделей, ни учёта; русские и Qwen3 в списке', async () => {
  const { listCatalog } = await import('../scripts/compare-open-models.mjs');
  const urls = [];
  const out = await tmp();
  const data = [{ id: 'qwen/qwen3-8b', pricing: { prompt: '0.0000002', completion: '0.0000006' }, context_length: 40960 },
    { id: 'demo/saiga-x', pricing: {} }, { id: 'openai/gpt-x', pricing: { prompt: '0', completion: '0' } }];
  const base = fakeOpenRouter({ models: data });
  const rows = await listCatalog({ fetchImpl: (u, i) => { urls.push(String(u)); return base(u, i); }, outDir: out, log: quiet });
  assert.deepEqual(urls.map((u) => u.split('/').pop()), ['models']);
  assert.deepEqual(rows.map((r) => r.id), ['qwen/qwen3-8b', 'demo/saiga-x']);
  assert.equal(rows[0].promptPerM, 0.2);
  assert.equal(rows[1].request, 'нет поля');
  await assert.rejects(fs.stat(path.join(out, 'spent.json')), { code: 'ENOENT' });
});

test('QA 33192c8: снимок каталога — нет поставщика у Qwen3-8B, нет request у Qwen3-14B: оба пропущены с причинами, сравнения нет, вызовов 0', async () => {
  const { checkAvailability, snapshotFetch } = await import('../scripts/compare-open-models.mjs');
  const dir = await tmp();
  await fs.mkdir(path.join(dir, 'endpoints'));
  await fs.writeFile(path.join(dir, 'models.json'), JSON.stringify({ data: [{ id: 'qwen/qwen3-8b' }, { id: 'qwen/qwen3-14b' }] }));
  await fs.writeFile(path.join(dir, 'endpoints', 'qwen__qwen3-8b.json'), JSON.stringify({ data: { id: 'qwen/qwen3-8b', endpoints: [] } }));
  await fs.writeFile(path.join(dir, 'endpoints', 'qwen__qwen3-14b.json'), JSON.stringify({ data: { id: 'qwen/qwen3-14b', endpoints: [
    { tag: 'a', pricing: { prompt: '0.00000006', completion: '0.00000024' } }, { tag: 'b', pricing: { prompt: '0.00000008', completion: '0.00000024' } }] } }));
  const r = await checkAvailability({ fetchImpl: snapshotFetch(dir), log: quiet });
  assert.deepEqual(r.found, []);
  assert.deepEqual(r.skipped, [{ id: 'qwen/qwen3-8b', reason: 'no_provider' }, { id: 'qwen/qwen3-14b', reason: 'price:request' }]);
  assert.ok(r.lines.includes('Пропуск qwen/qwen3-8b: нет поставщика'));
  assert.ok(r.lines.some((l) => l.startsWith('Пропуск qwen/qwen3-14b: тариф не подходит: request')));
  assert.ok(r.lines.some((l) => l.startsWith('Сравнения нет: моделей с известной ценой 0')));
  // генерации через снимок нет вообще
  await assert.rejects(snapshotFetch(dir)('https://openrouter.ai/api/v1/chat/completions', {}));
});

test('меньше двух моделей с известной ценой (0 и 1) — сравнения нет: ни одного платного вызова, учёт байт в байт тот же, старые таблица и слепая выдача убраны', async () => {
  const ready = { prompt: '0', completion: '0', request: '0' };
  for (const [n, endpoints] of [[0, { 'qwen/qwen3-8b': [], 'qwen/qwen3-14b': [] }], [1, { 'qwen/qwen3-8b': [], 'qwen/qwen3-14b': [{ tag: 'p', pricing: ready }] }]]) {
    let sent = 0;
    const out = await tmp();
    const ledger = JSON.stringify({ spent: 1, calls: 7, maxCost: 0, pending: 0, stopped: null });
    await fs.writeFile(path.join(out, 'spent.json'), ledger);
    for (const f of ['results.json', 'blind.md', 'blind-key.json']) await fs.writeFile(path.join(out, f), '{"old":true}');
    await fs.writeFile(path.join(out, 'table.md'), 'старая таблица');
    const r = await run({ log: quiet, outDir: out, fetchImpl: fakeOpenRouter({ endpoints, onRequest: () => { sent++; } }) });
    assert.equal(r.stopped, 'too_few_models', `готовых ${n}`);
    assert.equal(sent, 0, `готовых ${n}`);
    assert.equal(await fs.readFile(path.join(out, 'spent.json'), 'utf8'), ledger, `готовых ${n}`);
    for (const f of ['results.json', 'blind.md', 'blind-key.json']) await assert.rejects(fs.stat(path.join(out, f)), { code: 'ENOENT' }, `${f}, готовых ${n}`);
    // оплаченная выдача не стёрта, а в архиве с меткой запуска
    const [stamp] = await fs.readdir(path.join(out, 'prev'));
    for (const f of ['results.json', 'blind.md', 'blind-key.json']) assert.equal(await fs.readFile(path.join(out, 'prev', stamp, f), 'utf8'), '{"old":true}');
    assert.match(await fs.readFile(path.join(out, 'table.md'), 'utf8'), new RegExp(`^Сравнения нет: моделей с известной ценой ${n}[\\s\\S]*Пропуск qwen\\/qwen3-8b: нет поставщика`));
    await assert.rejects(fs.stat(path.join(out, 'spent.lock')), { code: 'ENOENT' });
  }
});

test('снимок: нет файла поставщиков — «цены поставщиков не получены», а не «нет поставщика»; нет каталога — ошибка; HTTP-ошибка — не «нет поставщика»', async () => {
  const { checkAvailability, snapshotFetch } = await import('../scripts/compare-open-models.mjs');
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'models.json'), JSON.stringify({ data: [{ id: 'qwen/qwen3-8b' }] }));
  const r = await checkAvailability({ fetchImpl: snapshotFetch(dir), log: quiet });
  assert.deepEqual(r.skipped, [{ id: 'qwen/qwen3-8b', reason: 'endpoints_unavailable' }]);
  await assert.rejects(checkAvailability({ fetchImpl: snapshotFetch(await tmp()), log: quiet }));
  const http = async (url) => (String(url).endsWith('/models') ? { ok: true, json: async () => ({ data: [{ id: 'qwen/qwen3-8b' }] }) } : { ok: false, status: 429, json: async () => ({ error: {} }) });
  assert.deepEqual((await checkAvailability({ fetchImpl: http, log: quiet })).skipped, [{ id: 'qwen/qwen3-8b', reason: 'endpoints_unavailable' }]);
});

test('CLI: --catalog-snapshot без --check — отказ без единого запроса', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [new URL('../scripts/compare-open-models.mjs', import.meta.url).pathname, '--catalog-snapshot=/nonexistent'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /snapshot_needs_check/);
});
