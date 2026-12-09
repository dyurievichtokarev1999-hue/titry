// Задача координатора 07.12: явная опасность первым сообщением всегда даёт экран остановки — и при сбое «Монтирую…»,
// и при смене поколения между отказом и проверкой. Остановка теперь до любых отправок: «Монтирую…» и черновика нет.
// Только вымышленные рассказы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from './helpers/consent.js';
import { TEXT } from '../server/bot.js';
import { helpMessage } from '../server/safety.js';
import { makeDraft } from '../server/draft.js';
import { fakeModelClient } from './helpers/fake-model.js';

const chat = { id: 77601, type: 'private' };
const URGENT = 'Сегодня я хочу умереть. Потом пила чай.';

function setup({ send } = {}) {
  const sent = [];
  const attempts = [];
  const events = [];
  const n = { draft: 0 };
  const bot = createBot({
    tg: {
      send: async (c, text) => { attempts.push(String(text)); if (send) await send(String(text)); sent.push(String(text)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    safetyCheck: async () => false,
    metrics: { hash: () => 'urgent-fictional', log: async (id, event, data) => { events.push({ event, ...data }); }, forget: async () => {} },
    draft: (story, o) => { n.draft++; return makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }); },
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {});
  return { bot, sent, attempts, events, n, say, s: () => bot.sessions.get(chat.id) };
}

test('явная опасность первым сообщением — экран остановки сразу, без «Монтирую…» и черновика', async () => {
  const b = setup();
  await b.say(URGENT);
  assert.deepEqual(b.sent, [helpMessage('urgent')]);
  assert.equal(b.n.draft, 0);
  assert.equal(b.s().verdict, 'blocked');
  assert.deepEqual(b.events, [{ event: 'safety', level: 'urgent', at: 'story' }]);
});

test('отправка «Монтирую…» падает — остановка всё равно показана (до отправки дело не доходит)', async () => {
  const b = setup({ send: (t) => { if (t === TEXT.working) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); } });
  await b.say(URGENT);
  assert.ok(!b.attempts.includes(TEXT.working), '«Монтирую…» даже не отправляется');
  assert.deepEqual(b.sent, [helpMessage('urgent')]);
  assert.equal(b.s().verdict, 'blocked');
});

test('гонка: urgent первым сообщением, его «Монтирую…» висит и падает, а поколение за это время меняется — экран остановки', async () => {
  let release;
  const b = setup({ send: async (t) => {
    if (t === TEXT.working && !release) { await new Promise((r) => { release = r; }); throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }
  } });
  const first = b.say(URGENT);
  // прежний код здесь отправлял бы «Монтирую…» и ждал; новый — останавливает сразу
  for (let i = 0; i < 20 && !release && !b.sent.length; i++) await new Promise((r) => setImmediate(r));
  const second = b.say('Вечером я переставил лампу. Потом я читал.'); // новое поколение
  for (let i = 0; i < 1000 && !release; i++) await new Promise((r) => setImmediate(r));
  assert.ok(release, 'отправка «Монтирую…» началась');
  release(); // отправка «Монтирую…» падает по таймауту
  await Promise.all([first, second]);
  assert.ok(b.sent.includes(helpMessage('urgent')), 'экран остановки показан');
  assert.ok(b.bot.sessions.get(chat.id).blocked?.size, 'рассказ запомнен как запрещённый');
  await b.say(URGENT);
  assert.equal(b.sent.at(-1), helpMessage('urgent'), 'повтор — снова остановка');
});

test('метрика: повтор запрещённого после /delete — at: repeat', async () => {
  const b = setup();
  await b.say(URGENT);
  await b.say('/delete');
  await b.say(URGENT);
  assert.equal(b.events.at(-1).at, 'repeat');
});
