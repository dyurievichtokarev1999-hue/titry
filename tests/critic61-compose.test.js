// Регрессия Критика реализации GPT к PR 61 (C61-1, 11.12): конец досборки строк при сбое хранилища запретов —
// попытка закончена, текст несостоявшегося рассказа стирается (решение Дмитрия 09.12). Рассказы вымышленные.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from './helpers/consent.js';
import { TEXT } from '../server/bot.js';
import { makeAdmission } from '../server/admission.js';

test('конец compose при сбое хранилища стирает failedStory', async () => {
  const chat = { id: 886110, type: 'private' };
  const old = 'Утром я пила чай. Отравлюсь шавермой.';
  let fail = true;
  const gate = {
    status: () => ({ kind: null }), hasConcern: () => false,
    markConcern: () => {}, markSafety: () => {},
  };
  const bot = createBot({
    tg: {
      send: async (id, text) => {
        if (fail && text === TEXT.working) {
          fail = false;
          throw Object.assign(new Error('fictional timeout'), { name: 'TimeoutError' });
        }
      },
      answer: async () => {}, action: async () => {},
      fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 30 }), gate,
    metrics: { hash: () => 'fiction', log: async () => {}, forget: async () => {} },
    safetyCheck: async () => false, checkRetryMs: 0,
    draft: async () => ({ insufficient: true, risk: { level: 'none' } }),
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } });
  await say(old);
  await say('и хватит');
  const s = bot.sessions.get(chat.id);
  assert.equal(s.stage, 'compose');
  assert.equal(s.failedStory, old);
  gate.status = () => ({ kind: 'unavailable', code: 'ledger' });
  await say('+ Утро — чай');
  assert.equal(s.stage, 'idle');
  assert.equal(s.skeleton, null);
  assert.equal(s.episode, null);
  assert.equal(s.failedStory, null);
});
