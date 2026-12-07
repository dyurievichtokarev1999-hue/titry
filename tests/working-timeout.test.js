// Решение координатора 06.12 (ограничения PR 56): таймаут Telegram после «Монтирую…» — попытка возвращается и одно
// короткое сообщение «пришли ещё раз»; незавершённый рассказ из сессии очищается и со следующим не склеивается.
// Остановка по безопасности не ослабляется: продолжение проверяется по последней фразе. Только вымышленные рассказы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from './helpers/consent.js';
import { makeDraft } from '../server/draft.js';
import { makeAdmission } from '../server/admission.js';
import { TEXT } from '../server/bot.js';
import { fakeModelClient } from './helpers/fake-model.js';

const chat = { id: 77501, type: 'private' };
const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const HELP = /8-800|112|помощ/i;

function setup({ fail } = {}) {
  const sent = [];
  const drafts = [];
  const n = { untake: 0 };
  const admission = makeAdmission({ perDay: 1 });
  const untake = admission.untake;
  admission.untake = (...a) => { n.untake++; return untake(...a); };
  let failNext = fail;
  const tg = {
    send: async (c, text) => {
      if (failNext && text === TEXT.working) { const e = failNext(); failNext = null; throw e; }
      sent.push(String(text));
    },
    action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
  };
  const bot = createBot({
    tg, admission, safetyCheck: async () => false, checkRetryMs: 0,
    metrics: { hash: () => 'timeout-fictional', log: async () => {}, forget: async () => {} },
    draft: (story, o) => { drafts.push(story); return makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }); },
    render: async (e, o) => ({ seconds: 1, duration: 24, outPath: o.outPath }),
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {});
  return { bot, sent, drafts, n, say, s: () => bot.sessions.get(chat.id) };
}

test('таймаут после «Монтирую…»: ровно одно новое сообщение, попытка возвращена, рассказа в сессии нет', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я переставил кресло. Днём я пил чай.');
  assert.deepEqual(b.sent, [TEXT.workingLost], 'одно сообщение');
  assert.equal(b.n.untake, 1);
  assert.equal(b.drafts.length, 0);
  assert.equal(b.s().story, null);
  assert.equal(b.s().originalStory, null);
  assert.equal(b.s().stage, 'idle');
  assert.equal(b.s().consent.step, 'done', 'согласие не тронуто');
  await b.say('Вечером я переставил лампу. Потом я читал.');
  assert.equal(b.drafts.length, 1, 'попытка вернулась: следующий рассказ принят при лимите 1');
  assert.equal(b.drafts[0], 'Вечером я переставил лампу. Потом я читал.', 'без склейки с прежним');
});

test('тревожное продолжение после неудачного «Монтирую…» не склеивается, но помощь есть; urgent — остановка', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  await b.say('и хватит');
  assert.ok(b.sent.some((t) => HELP.test(t)), 'concern продолжения — блок помощи');
  assert.ok(b.drafts.every((d) => !d.includes('Утром')), 'прежний рассказ не подклеен');
  const c = setup({ fail: timeoutError });
  await c.say('Утром я пила чай. Отравлюсь шавермой.');
  await c.say('и таблетками');
  assert.equal(c.drafts.length, 0, 'черновика нет');
  assert.match(c.sent.at(-1), HELP, 'экран остановки');
  assert.equal(c.s().verdict, 'blocked');
});

test('обычный отказ отправки «Монтирую…» (не таймаут) — как в PR 56: без сообщения, попытка возвращена; рассказ очищен', async () => {
  const b = setup({ fail: () => Object.assign(new Error('Telegram sendMessage: Forbidden'), { status: 403 }) });
  await b.say('Утром я переставил кресло. Днём я пил чай.');
  assert.deepEqual(b.sent, [], 'нового сообщения нет');
  assert.equal(b.n.untake, 1);
  assert.equal(b.drafts.length, 0);
  assert.equal(b.s().story, null);
  assert.equal(b.s().stage, 'idle');
});
