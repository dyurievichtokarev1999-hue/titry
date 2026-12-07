// Критик PR 52: отказ отправки «Монтирую…» до вызова модели возвращает попытку ровно один раз.
// QA PR 52 (продолжение): у кнопок черновика (▶, плёнка, музыка) свой токен — старые кнопки после /delete или истечения
// сессии не трогают новый черновик. Только вымышленные рассказы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot, passConsent } from './helpers/consent.js';
import { makeDraft } from '../server/draft.js';
import { makeAdmission } from '../server/admission.js';
import { TEXT } from '../server/bot.js';
import { fakeModelClient } from './helpers/fake-model.js';

const chat = { id: 77401, type: 'private' };
const metrics = { hash: () => 'quota-fictional', log: async () => {}, forget: async () => {} };

function setup({ admission = null, send, genreChoice = true } = {}) {
  const sent = [];
  const n = { draft: 0, check: 0, render: 0, untake: 0 };
  if (admission) { const u = admission.untake; admission.untake = (...a) => { n.untake++; return u(...a); }; }
  const tg = {
    send: async (c, text, extra) => { if (send) await send(String(text)); sent.push({ text: String(text), extra }); },
    action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
  };
  const bot = createBot({
    tg, metrics, admission, genreChoice, checkRetryMs: 0,
    safetyCheck: async () => { n.check++; return false; },
    draft: (story, o) => { n.draft++; return makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }); },
    render: async (e, o) => { n.render++; return { seconds: 1, duration: 24, outPath: o.outPath }; },
  });
  const s = () => bot.sessions.get(chat.id);
  const say = (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {});
  const press = (data) => bot.handleUpdate({ callback_query: { id: 'q', data, message: { chat } } }).catch(() => {});
  const pickGenre = () => press(`genre:trailer:${s().genreAsk.token}`);
  return { bot, sent, n, s, say, press, pickGenre };
}

test('Критик PR 52: отказ «Монтирую…» — 0 вызовов модели, ровно один возврат; следующий рассказ проходит без сброса лимита', async () => {
  const admission = makeAdmission({ perDay: 1 });
  let failOnce = true;
  const b = setup({ admission, send: (t) => { if (failOnce && t === TEXT.working) { failOnce = false; throw new Error('telegram'); } } });
  await b.say('Утром я переставил кресло.');
  const tok = b.s().genreAsk.token;
  await b.pickGenre();
  assert.equal(b.n.draft, 0, 'модель не вызвана');
  assert.equal(b.n.untake, 1, 'один возврат');
  assert.equal(b.s().stage, 'idle');
  await b.press(`genre:trailer:${tok}`); // повторное нажатие той же кнопки ничего не делает и не возвращает второй раз
  assert.equal(b.n.draft, 0);
  assert.equal(b.n.untake, 1);
  await b.say('Вечером я переставил лампу.');
  assert.ok(b.s().genreAsk, 'попытка возвращена: следующий рассказ принят');
  assert.ok(!b.sent.some((m) => m.text === TEXT.limitReached));
  await b.pickGenre();
  assert.equal(b.n.draft, 1);
  await b.say('Днём я переставил стул.');
  assert.ok(b.sent.some((m) => m.text === TEXT.limitReached), 'суточный лимит не сброшен');
});

test('Критик PR 52: новый рассказ во время неудачной отправки «Монтирую…» не портится', async () => {
  const admission = makeAdmission({ perDay: 5 });
  let release;
  let hold = true;
  const b = setup({ admission, send: async (t) => {
    if (hold && t === TEXT.working) { hold = false; await new Promise((r) => { release = r; }); throw new Error('telegram'); }
  } });
  await b.say('Утром я переставил кресло.');
  const pressing = b.pickGenre();
  while (!release) await new Promise((r) => setImmediate(r));
  await b.say('Вечером я переставил лампу.'); // новое поколение, пока висит отправка
  const ask = b.s().genreAsk;
  assert.ok(ask && ask.story === 'Вечером я переставил лампу.');
  release(); await pressing;
  assert.equal(b.s().stage, 'genre', 'состояние нового рассказа не тронуто');
  assert.equal(b.s().genreAsk, ask);
  assert.equal(b.n.untake, 1, 'возвращена только попытка первого рассказа');
  assert.equal(b.n.draft, 0);
});

for (const how of ['/delete', 'истечение сессии']) {
  test(`QA PR 52: старые ▶, плёнка и музыка после ${how} не трогают новый черновик`, async () => {
    const b = setup({ genreChoice: false });
    await b.say('Утром я поливал цветы. Днём я пил чай. Вечером я читал книгу.');
    const kb = [...b.sent].reverse().find((m) => m.extra?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('play:'));
    const old = kb.extra.reply_markup.inline_keyboard.flat().map((k) => k.callback_data).filter((d) => /^(play|mood|music):/.test(d));
    assert.equal(old.length, 3);
    assert.ok(old.every((d) => Buffer.byteLength(d) <= 64));
    if (how === '/delete') await b.say('/delete');
    else {
      b.s().touched = Date.now() - 4 * 60 * 60 * 1000;
      b.bot.sweep();
      assert.ok(!b.bot.sessions.has(chat.id));
      await passConsent(b.bot.handleUpdate, chat, { sessions: () => b.bot.sessions });
    }
    await b.say('Вечером я разбирал книги. Днём я мыл окна. Утром я гладил кота.');
    const ep = structuredClone(b.s().episode);
    assert.ok(ep, 'новый черновик');
    for (const d of old) await b.press(d);
    assert.equal(b.n.check, 0, 'проверки нет');
    assert.equal(b.n.render, 0, 'рендера нет');
    assert.deepEqual(b.s().episode, ep, 'плёнка и музыка нового черновика не изменились');
    await b.press(`play:${b.s().draftToken}`);
    assert.equal(b.n.render, 1, 'кнопка нового черновика работает');
  });
}
