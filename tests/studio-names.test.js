// Имя в начале фразы в монтажной (решение 06.12, вариант (а)): список имён берётся из модельной проверки перед рендером.
// Рассказы и имена вымышленные.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { makeGate } from '../server/gate.js';
import { modelCheck } from '../server/draft.js';

const STORY = 'Тамила принесла чай. Вечером я мыла посуду. Потом смотрела сериал.';
const ep = (rows) => ({ title: 'День', genre: 'камерное кино', mood: 'quiet', music: 'quiet', period: 'day', date: '2026-12-06', rows, post: { text: '', source: '' } });
const NAME_ROW = { role: 'Тамила', value: 'принесла чай', source: 'Тамила принесла чай' };
const SAFE = [{ role: 'Вечером', value: 'мыла посуду', source: 'Вечером я мыла посуду' }, { role: 'Сериал', value: 'смотрела', source: 'смотрела сериал' }];

async function withApp(check, fn) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'titry-sn-'));
  const n = { render: 0, check: 0 };
  const server = createApp({ dataDir, checkRetryMs: 0, hasKey: () => true, safetyCheck: async (t) => { n.check++; return check(t); },
    render: async (e, o) => { n.render++; return { seconds: 1, outPath: o.outPath }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const render = async (episode, story = STORY) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/render`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ episode, story }) });
    return { status: res.status, body: await res.json() };
  };
  try { await fn(render, n); } finally { server.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
}

test('пример QA: имя в начале фразы — 422 words:name, рендер не вызван; own от клиента — не разрешение; безопасные строки проходят', async () => {
  // ответ проверки — нейтральный контракт { flagged, names }, без полей провайдера
  await withApp(() => ({ flagged: false, names: ['Тамила'] }), async (render, n) => {
    for (const own of [undefined, false, true]) {
      const r = await render(ep([{ ...NAME_ROW, ...(own === undefined ? {} : { own }) }, SAFE[0]]));
      assert.equal(r.status, 422, `own=${own}`);
      assert.ok(r.body.validation.errors.some((e) => e.kind === 'words:name'), `own=${own}`);
    }
    assert.equal(n.render, 0, 'рендер не вызван');
    assert.equal((await render(ep(SAFE))).status, 200);
    assert.equal(n.render, 1);
  });
});

test('без списка имён (сбой модели или names: null) — 503 при любом регистре имени, рендер не вызван, запрета нет (QA/критика PR 55)', async () => {
  const { NAMES_UNCHECKED_TEXT } = await import('../server/safety.js');
  for (const name of ['ТАМИЛА', 'Тамила', 'тамила']) {
    const story = `${name} принесла чай. Вечером я мыла посуду. Потом смотрела сериал.`;
    const episode = ep([{ role: name, value: 'принесла чай', source: `${name} принесла чай` }, SAFE[1]]);
    for (const mode of ['timeout', 'null']) {
      let current = mode;
      await withApp(() => {
        if (current === 'timeout') throw Object.assign(new Error('x'), { code: 'timeout' });
        return { flagged: false, names: current === 'null' ? null : [] };
      }, async (render, n) => {
        const r = await render(episode, story);
        assert.equal(r.status, 503, `${name} × ${mode}`); assert.equal(r.body.error, NAMES_UNCHECKED_TEXT); assert.notEqual(r.body.kind, 'safety');
        assert.equal(n.render, 0, `${name} × ${mode}: рендер не вызван`);
        // запрета нет: тот же рассказ без имени в строках при names=[] проходит
        current = 'empty';
        assert.equal((await render(ep(SAFE), story)).status, 200, `${name} × ${mode}: после 503 запрета нет`);
        assert.equal(n.render, 1);
      });
    }
  }
  // положительные контроли: names=[] — 200; явный список с именем — 422, рендер не вызван
  await withApp(() => ({ flagged: false, names: [] }), async (render) => { assert.equal((await render(ep(SAFE))).status, 200); });
  await withApp(() => ({ flagged: false, names: ['ТАМИЛА'] }), async (render, n) => {
    const r = await render(ep([{ role: 'ТАМИЛА', value: 'принесла чай', source: 'ТАМИЛА принесла чай' }, SAFE[1]]), 'ТАМИЛА принесла чай. Вечером я мыла посуду. Потом смотрела сериал.');
    assert.equal(r.status, 422); assert.ok(r.body.validation.errors.some((e) => e.kind === 'words:name')); assert.equal(n.render, 0);
  });
});

test('контракт проверки не завязан на провайдера: шлюз принимает { flagged, names }; modelCheck наружу отдаёт только их', async () => {
  const gate = makeGate({ check: async () => ({ flagged: false, names: ['Тамила'] }), retryDelayMs: 0 });
  assert.deepEqual(await gate.verify('t', STORY, ep(SAFE), STORY), { ok: true, names: ['Тамила'] });
  const danger = makeGate({ check: async () => ({ flagged: true, names: [] }), retryDelayMs: 0 });
  assert.equal((await danger.verify('t', STORY, ep(SAFE), STORY)).kind, 'safety');
  // поля провайдера (safety_flag, stop_reason…) шлюз не читает: такой ответ — «неизвестно», а не разрешение
  const raw = makeGate({ check: async () => ({ safety_flag: false, names: [] }), retryDelayMs: 0 });
  assert.equal((await raw.verify('t', STORY, ep(SAFE), STORY)).unknown, true);
  // адаптер Claude: разбирает ответ своего провайдера и отдаёт только нейтральные поля
  const client = (obj) => ({ beta: { messages: { create: async () => ({ stop_reason: 'end_turn', model: 'm', usage: {}, content: [{ type: 'text', text: JSON.stringify(obj) }] }) } } });
  const res = await modelCheck(STORY, { client: client({ safety_flag: false, names: ['Тамила'] }) });
  assert.deepEqual(Object.keys(res).sort(), ['flagged', 'names']);
  assert.deepEqual(res, { flagged: false, names: ['Тамила'] });
  assert.deepEqual(await modelCheck(STORY, { client: client({ safety_flag: true, names: ['Тамила'] }) }), { flagged: true, names: null });
  assert.deepEqual(await modelCheck(STORY, { client: client({ safety_flag: false }) }), { flagged: false, names: null }, 'без names — список не получен');
});

test('503 без списка имён — понятный текст без кодов: «не получилось проверить имена», попробовать позже', async () => {
  const { NAMES_UNCHECKED_TEXT } = await import('../server/safety.js');
  for (const check of [() => { throw Object.assign(new Error('x'), { code: 'timeout' }); }, () => ({ flagged: false, names: null })]) {
    await withApp(check, async (render) => {
      const r = await render(ep([NAME_ROW, SAFE[0]]));
      assert.equal(r.status, 503);
      assert.equal(r.body.error, NAMES_UNCHECKED_TEXT);
    });
  }
  assert.match(NAMES_UNCHECKED_TEXT, /имён/); assert.match(NAMES_UNCHECKED_TEXT, /позже/);
  assert.doesNotMatch(NAMES_UNCHECKED_TEXT, /[A-Za-z_]{2,}|\d/, 'без технических кодов');
});
