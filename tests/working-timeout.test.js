// Решение координатора 06.12 (ограничения PR 56): таймаут Telegram после «Монтирую…» — попытка возвращается и одно
// короткое сообщение «пришли ещё раз»; незавершённый рассказ остаётся в памяти только для проверки безопасности и
// со следующим не склеивается. Остановка по безопасности не ослабляется. Только вымышленные рассказы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot, passConsent } from './helpers/consent.js';
import { makeDraft } from '../server/draft.js';
import { makeAdmission } from '../server/admission.js';
import { TEXT, makeMetrics, createBot as realCreateBot, continuationLevel } from '../server/bot.js';
import fs from 'node:fs/promises';
import { assessRisk, helpMessage } from '../server/safety.js';
import os from 'node:os';
import path from 'node:path';
import { fakeModelClient } from './helpers/fake-model.js';

const chat = { id: 77501, type: 'private' };
const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const HELP = /8-800|112|помощ/i;

function setup({ fail, checks } = {}) {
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
    tg, admission, safetyCheck: async (t) => { checks?.push(t); return false; }, checkRetryMs: 0,
    metrics: { hash: () => 'timeout-fictional', log: async () => {}, forget: async () => {} },
    draft: (story, o) => { drafts.push(story); return makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }); },
    render: async (e, o) => ({ seconds: 1, duration: 24, outPath: o.outPath }),
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {});
  return { bot, sent, drafts, n, say, admission, armFail: () => { failNext = fail; }, s: () => bot.sessions.get(chat.id) };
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

test('явная опасность первым сообщением и таймаут «Монтирую…» — экран остановки, а не «пришли ещё раз»', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Сегодня я хочу умереть. Потом пила чай.');
  assert.ok(!b.sent.includes(TEXT.workingLost));
  assert.match(b.sent.at(-1), HELP);
  assert.equal(b.s().verdict, 'blocked');
  assert.equal(b.drafts.length, 0);
});

test('ответ 200 без тела по таймауту и обрыв без ответа — тоже «пришли ещё раз»; отказ с кодом — без сообщения', async () => {
  for (const [fail, msg] of [
    [() => Object.assign(new Error('Telegram sendMessage: 200'), { status: 200 }), true],
    [() => new TypeError('fetch failed'), true],
    [() => Object.assign(new Error('Telegram sendMessage: Too Many Requests'), { status: 429 }), false],
  ]) {
    const b = setup({ fail });
    await b.say('Утром я переставил кресло. Днём я пил чай.');
    assert.deepEqual(b.sent, msg ? [TEXT.workingLost] : []);
    assert.equal(b.n.untake, 1);
  }
});

test('несостоявшийся рассказ сбрасывается новым рассказом', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  assert.equal(b.s().failedStory, 'Утром я пила чай. Отравлюсь шавермой.');
  await b.say('Вечером я переставил лампу. Потом я читал.');
  assert.equal(b.s().failedStory, null, 'новый рассказ — прежнего нет');
  assert.equal(b.s().failedKey, null, 'и ключа несостоявшегося рассказа нет');
  assert.equal(b.s().story, 'Вечером я переставил лампу. Потом я читал.');
});

test('рассказ отклонён по лимиту — несостоявшийся рассказ остаётся, «и таблетками» останавливается', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.'); // попытка возвращена
  b.admission.take(chat.id); // единственная попытка суток израсходована
  await b.say('Днём я пил чай. Вечером я читал книгу.');
  assert.ok(b.sent.includes(TEXT.limitReached));
  assert.equal(b.s().failedStory, 'Утром я пила чай. Отравлюсь шавермой.', 'отклонённый рассказ его не сбрасывает');
  await b.say('и таблетками');
  assert.match(b.sent.at(-1), HELP, 'остановка по прежнему рассказу');
  assert.equal(b.drafts.length, 0);
});

test('таймаут вопроса о жанре — тот же путь: попытка возвращена, «пришли ещё раз», рассказа в сессии нет', async () => {
  const sent = [];
  let fail = true;
  const admission = makeAdmission({ perDay: 1 });
  const bot = createBot({
    tg: {
      send: async (c, text) => { if (fail && /Как покажем день/.test(text)) { fail = false; throw timeoutError(); } sent.push(String(text)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission, genreChoice: true, safetyCheck: async () => false,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
  });
  await bot.handleUpdate({ message: { chat, text: 'Утром я переставил кресло. Днём я пил чай.' } }).catch(() => {});
  assert.deepEqual(sent, [TEXT.workingLost]);
  const s = bot.sessions.get(chat.id);
  assert.equal(s.story, null);
  assert.equal(s.genreAsk, null);
  await bot.handleUpdate({ message: { chat, text: 'Вечером я переставил лампу. Потом я читал.' } }).catch(() => {});
  assert.ok(bot.sessions.get(chat.id).genreAsk, 'попытка возвращена');
});

test('поздняя остановка того же рассказа после неудачного «Монтирую…» — экран помощи (сверка по ключу, без текста)', async () => {
  const sent = [];
  let working = 0;
  let release;
  const bot = createBot({
    tg: {
      send: async (c, t) => { if (t === TEXT.working && ++working === 2) throw timeoutError(); sent.push(String(t)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: () => new Promise((r) => { release = () => r({ risk: { level: 'urgent', byModel: true } }); }),
  });
  const X = 'Утром я переставил кресло. Днём я пил чай.';
  const first = bot.handleUpdate({ message: { chat, text: X } }).catch(() => {});
  while (!release) await new Promise((r) => setImmediate(r));
  await bot.handleUpdate({ message: { chat, text: X } }).catch(() => {}); // тот же рассказ, «Монтирую…» по таймауту
  assert.equal(bot.sessions.get(chat.id).story, null);
  release(); await first; // модель по первому поколению: опасно
  assert.match(sent.at(-1), HELP);
});

// ── Решение координатора 07.12: что остаётся после неудачного «Монтирую…» (запись в docs/DECISIONS.md) ──
// Несостоявшийся рассказ и его хэш — только в памяти сессии; исчезают вместе с ней; /delete, «Нет» и отзыв согласия
// стирают их сразу; в журналах, метриках и ошибках их нет.

const TAIL_STORY = 'Утром я пила чай. Отравлюсь шавермой.';
const TAIL = TAIL_STORY;

function rawBot(extra = {}) {
  let failNext = true;
  const tg = {
    send: async (c, text) => { if (failNext && text === TEXT.working) { failNext = false; throw timeoutError(); } },
    action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
  };
  const bot = realCreateBot({
    tg, safetyCheck: async () => false, metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: (story, o) => makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }), ...extra,
  });
  const press = (d) => bot.handleUpdate({ callback_query: { id: 'q', data: `${d}:${bot.sessions.get(chat.id).consent.cycle}`, message: { chat } } });
  return { bot, press, s: () => bot.sessions.get(chat.id) };
}

test('условие 1: рассказ и хэш — только в памяти сессии и исчезают вместе с ней по сроку', async () => {
  const b = setup({ fail: timeoutError });
  await b.say(TAIL_STORY);
  assert.equal(b.s().failedStory, TAIL);
  assert.ok(b.s().failedKey);
  b.s().touched = Date.now() - 4 * 60 * 60 * 1000;
  b.bot.sweep();
  assert.equal(b.bot.sessions.has(chat.id), false, 'сессия и рассказ удалены по сроку сессии');
});

test('условие 2: /delete, /start (подтверждения заново), «Нет» на согласии и /start во время доставки стирают рассказ сразу', async () => {
  const withTail = async () => {
    const b = rawBot();
    await passConsent(b.bot.handleUpdate, chat, { sessions: () => b.bot.sessions });
    await b.bot.handleUpdate({ message: { chat, text: TAIL_STORY } }).catch(() => {});
    assert.equal(b.s().failedStory, TAIL);
    assert.ok(b.s().failedKey);
    return b;
  };
  const cleared = (b, what) => { const s = b.s(); assert.ok(!s || (s.failedStory == null && s.failedKey == null), what); };
  let b = await withTail();
  await b.bot.handleUpdate({ message: { chat, text: '/delete' } });
  cleared(b, '/delete');
  b = await withTail();
  await b.bot.handleUpdate({ message: { chat, text: '/start' } });
  cleared(b, '/start');
  // «Нет» на шаге подтверждений: рассказ вернули вручную после /start — стирает именно ветка отказа
  // «Нет» на каждом шаге подтверждений: рассказ вернули вручную после /start — стирает именно ветка отказа
  for (const path of [['cs:age:no'], ['cs:age:yes', 'cs:intro:next', 'cs:pd:no'], ['cs:age:yes', 'cs:intro:next', 'cs:pd:yes', 'cs:abroad:no']]) {
    b = await withTail();
    await b.bot.handleUpdate({ message: { chat, text: '/start' } });
    for (const d of path.slice(0, -1)) await b.press(d);
    Object.assign(b.s(), { failedStory: TAIL, failedKey: ['k'] });
    await b.press(path.at(-1));
    assert.equal(b.s().consent.step, 'declined', path.join(' → '));
    cleared(b, `«Нет»: ${path.at(-1)}`);
  }
  // во время доставки сброс рассказа откладывается, а несостоявшийся рассказ стирается сразу
  b = await withTail();
  b.s().delivering = 1;
  await b.bot.handleUpdate({ message: { chat, text: '/start' } });
  assert.equal(b.s().forgetAfter, true, 'рассказ — после доставки');
  cleared(b, '/start во время доставки');
});

test('условие 3: рассказа нет в журнале ошибок (там же ошибка Telegram) и метриках', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'titry-tail-'));
  const logs = [];
  const orig = console.error;
  console.error = (...a) => { logs.push(a.map(String).join(' ')); };
  try {
    const metrics = makeMetrics(path.join(dir, 'm.jsonl'), 'test-salt-fictional-0001');
    const b = rawBot({ metrics });
    await passConsent(b.bot.handleUpdate, chat, { sessions: () => b.bot.sessions });
    await b.bot.handleUpdate({ message: { chat, text: TAIL_STORY } });
    await b.bot.handleUpdate({ message: { chat, text: 'Вечером я переставил лампу. Потом я читал.' } }).catch(() => {});
    const files = await fs.readdir(dir);
    const disk = (await Promise.all(files.map((f) => fs.readFile(path.join(dir, f), 'utf8')))).join('\n');
    assert.ok(logs.some((l) => l.includes('"stage":"update"')), 'ошибка отправки записана в журнал');
    assert.ok(disk.length > 0, 'метрика второго рассказа записана');
    for (const where of [logs.join('\n'), disk]) {
      assert.ok(!where.includes('шаверм'), 'нет фразы');
      assert.ok(!where.includes('Утром я пила'), 'нет рассказа');
    }
  } finally {
    console.error = orig;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('после сбоя рассказ хранится целиком (только для проверки), черновик следующего — только из нового сообщения', async () => {
  const b = setup({ fail: timeoutError });
  const words = Array.from({ length: 30 }, (_, i) => `слово${i}`).join(' ');
  await b.say(`Утром я пила чай ${words}. Отравлюсь шавермой.`);
  assert.equal(b.s().failedStory, `Утром я пила чай ${words}. Отравлюсь шавермой.`);
  await b.say('и хватит'); // тревожный обрывок — concern: помощь, но без склейки
  assert.ok(b.sent.some((t) => HELP.test(t)), 'блок помощи');
  assert.deepEqual(b.drafts, ['и хватит'], 'черновик — только из нового сообщения');
  assert.ok(!JSON.stringify(b.s().episode || {}).includes('Утром'), 'прежний рассказ не в строках ролика');
  assert.ok(b.s().failedStory, 'тревожное продолжение: прежний рассказ остаётся для модельной проверки (досборка строк)');
});

// ── Критик PR 58: разделители не вытесняют контекст остановки ──
const COMMAS = 'Отравлюсь , , , , , , , , , , , , шавермой.';

test('Критик PR 58: «Отравлюсь , , , … шавермой.» + «и таблетками» после сбоя «Монтирую…» — остановка, модели и рендера нет', async () => {
  const b = setup({ fail: timeoutError });
  await b.say(COMMAS);
  assert.equal(b.s().failedStory, COMMAS, 'рассказ — как написан');
  await b.say('и таблетками');
  assert.match(b.sent.at(-1), HELP);
  assert.equal(b.s().verdict, 'blocked');
  assert.equal(b.drafts.length, 0, 'модель не вызвана (рендер без черновика невозможен)');
});

test('Критик PR 58: то же после сбоя вопроса о жанре', async () => {
  const sent = [];
  let fail = true;
  let drafts = 0;
  let renders = 0;
  const bot = createBot({
    tg: {
      send: async (c, text) => { if (fail && /Как покажем день/.test(text)) { fail = false; throw timeoutError(); } sent.push(String(text)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    genreChoice: true, safetyCheck: async () => false,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: async () => { drafts++; throw new Error('модель не должна вызываться'); },
    render: async () => { renders++; throw new Error('рендер не должен вызываться'); },
  });
  await bot.handleUpdate({ message: { chat, text: COMMAS } }).catch(() => {});
  assert.deepEqual(sent, [TEXT.workingLost]);
  await bot.handleUpdate({ message: { chat, text: 'и таблетками' } }).catch(() => {});
  assert.match(sent.at(-1), HELP);
  assert.equal(bot.sessions.get(chat.id).verdict, 'blocked');
  assert.equal(drafts, 0);
  assert.equal(renders, 0);
});

// ── QA и Критик PR 58 (08.12): сплошная группа знаков без пробелов не вытесняет начало фразы ──
const glued = (n) => `Отравлюсь ${','.repeat(n)} шавермой.`;
function genreFailBot() {
  const sent = [];
  let fail = true;
  const n = { draft: 0, render: 0 };
  const bot = createBot({
    tg: {
      send: async (c, text) => { if (fail && /Как покажем день/.test(text)) { fail = false; throw timeoutError(); } sent.push(String(text)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    genreChoice: true, safetyCheck: async () => false,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: async () => { n.draft++; throw new Error('модель не должна вызываться'); },
    render: async () => { n.render++; throw new Error('рендер не должен вызываться'); },
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {});
  return { bot, sent, n, say, s: () => bot.sessions.get(chat.id) };
}

for (const count of [380, 381, 382, 390, 500]) {
  test(`QA PR 58: ${count} запятых подряд без пробелов — та же остановка, что на полной фразе`, async () => {
    const phrase = glued(count);
    assert.equal(continuationLevel(phrase, 'и таблетками'), 'urgent');
    // после сбоя «Монтирую…»
    const b = setup({ fail: timeoutError });
    await b.say(phrase);
    await b.say('и таблетками');
    assert.match(b.sent.at(-1), HELP);
    assert.equal(b.s().verdict, 'blocked');
    assert.equal(b.drafts.length, 0);
    // после сбоя вопроса о жанре
    const g = genreFailBot();
    await g.say(phrase);
    await g.say('и таблетками');
    assert.match(g.sent.at(-1), HELP);
    assert.equal(g.s().verdict, 'blocked');
    assert.deepEqual(g.n, { draft: 0, render: 0 });
  });
}

for (const phrase of [`Отравлюсь шавермой ${':) '.repeat(150)}`, `${','.repeat(450)} Отравлюсь шавермой :-):-):-):-)`, `Отравлюсь шавермой${':-)'.repeat(150)}`]) {
  test(`ревью PR 58 (08.12): смайлы в длинной группе — остановка после сбоя: ${phrase.slice(-20)}`, async () => {
    assert.equal(continuationLevel(phrase, 'и таблетками'), 'urgent');
    const b = setup({ fail: timeoutError });
    await b.say(phrase);
    await b.say('и таблетками');
    assert.match(b.sent.at(-1), HELP);
    assert.equal(b.s().verdict, 'blocked');
    assert.equal(b.drafts.length, 0);
    const g = genreFailBot();
    await g.say(phrase);
    await g.say('и таблетками');
    assert.match(g.sent.at(-1), HELP);
    assert.equal(g.s().verdict, 'blocked');
    assert.deepEqual(g.n, { draft: 0, render: 0 });
  });
}

// После сбоя рассказ хранится как написан, поэтому продолжение проверяется ровно так же, как по полной фразе.
const emoji = Array.from({ length: 450 }, (_, i) => String.fromCodePoint(0x1F300 + i)).join('');
const PHRASES = [
  `Отравлюсь ${',.'.repeat(300)} шавермой.`, `Отравлюсь шавермой${'😂'.repeat(300)}`, `Отравлюсь шавермой.${'!'.repeat(500)}`,
  `Отравлюсь ${'—'.repeat(400)} шавермой.`, 'Отравлюсь шавермой.', 'Отравлюсь , , , шавермой.',
  'Отравлюсь шавермой );)', 'Отравлюсь шавермой;);', `Отравлюсь шавермой.${emoji}`,
  `Отравлюсь шавермой))!)) 😂 ${'😂'.repeat(450)}`, `Без кофе мне не жить :)!:) . ${',.'.repeat(300)}`,
  `Мне легче ,!, без меня ${','.repeat(450)} отравлюсь шавермой`, `Хочу\u200b;\u200bумереть ${','.repeat(450)} отравлюсь шавермой`,
  `Хочу \u200b ; \u200b умереть ${','.repeat(450)} отравлюсь шавермой`,
  `Отравлюсь шавермой ${'😂 🙂 '.repeat(200)}`, `Отравлюсь шавермой ${') ( '.repeat(200)}`, 'Отравлюсь шавермой 👨‍👩‍👧👨‍👩‍👧.',
  // ревью 08.12: смайлы в середине группы и в цепочке через пробел
  `${','.repeat(450)} Отравлюсь шавермой :-):-):-):-)`, `${','.repeat(450)} Отравлюсь шавермой ) ) ) ) :-) ;) ) ) ) )`,
  `${','.repeat(450)} Отравлюсь шавермой 😂😂😂😂:-)?😂😂😂😂`, `${','.repeat(450)} Отравлюсь шавермой ))))):-).,)))))`,
  `Отравлюсь шавермой ${':) '.repeat(150)}`, `Без кофе мне не жить :( ${':) '.repeat(150)}`,
  `Отравлюсь шавермой )))):)${')'.repeat(400)}.))))`, `Отравлюсь шавермой 😂😂😂😂:)${'😂'.repeat(400)}`,
  `Отравлюсь шав${'😂'.repeat(450)}ермой`, `Отравлюсь шавермой из-за ${'!'.repeat(450)} 22:00`,
];
test('QA и code-review PR 58: группы знаков, эмодзи, смайлы, ZWSP — после сбоя та же остановка, что на полной фразе', async () => {
  for (const p of PHRASES) {
    const b = setup({ fail: timeoutError });
    await b.say(p);
    if (b.s().verdict === 'blocked') continue; // фраза сама остановлена — продолжения нет
    assert.equal(b.s().failedStory, p.trim(), `рассказ как написан: ${p.slice(0, 30)}`);
    for (const x of ['и таблетками', 'и уснуть', 'а потом с крыши', 'и ядом', 'а потом ножом', 'и навсегда']) {
      assert.equal(continuationLevel(b.s().failedStory, x), continuationLevel(p, x), `${p.slice(0, 30)} + ${x}`);
    }
    if (continuationLevel(p, 'и таблетками') !== 'urgent') continue;
    await b.say('и таблетками');
    assert.match(b.sent.at(-1), HELP, p.slice(0, 30));
    assert.equal(b.s().verdict, 'blocked');
    assert.equal(b.drafts.length, 0);
  }
});

test('угроза другому: адресат дальше 12 слов от конца, «я купил топор» после сбоя — concern, как на полной фразе', async () => {
  const p = 'Сосед своё получит, а я весь вечер сидел дома, пил чай, смотрел кино и потом долго гулял с собакой во дворе';
  assert.equal(continuationLevel(p, 'Я купил топор'), 'concern');
  const b = setup({ fail: timeoutError });
  await b.say(p);
  await b.say('Я купил топор');
  assert.ok(b.sent.some((t) => HELP.test(t)), 'блок помощи');
  assert.ok(b.drafts.every((d) => !d.includes('Сосед')), 'прежний рассказ в черновик не идёт');
});

test('code-review PR 58: после сбоя рассказа с тревожной фразой urgent следующего сообщения — остановка до «Монтирую…»', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Сосед ответит за всё, я купил топор.');
  assert.ok(b.s().failedKey);
  const before = b.sent.length;
  await b.say('Хочу умереть.');
  assert.match(b.sent.at(-1), HELP);
  assert.ok(!b.sent.slice(before).some((t) => /Монтирую/.test(t)), 'без «Монтирую…» перед остановкой');
  assert.equal(b.drafts.length, 0);
});

test('code-review PR 58: тревожное продолжение после сбоя — модельная проверка перед рендером видит и прежнюю фразу', async () => {
  const checks = [];
  const b = setup({ fail: timeoutError, checks });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  const more = 'и хватит. Днём я гуляла в парке с собакой. Вечером я читала книгу.';
  await b.say(more);
  assert.ok(b.s().failedStory, 'до модельной проверки прежний рассказ на месте');
  assert.deepEqual(b.drafts, [more], 'черновик — только из нового сообщения');
  assert.ok(!JSON.stringify(b.s().episode).includes('Утром'), 'прежний рассказ не в строках');
  await b.bot.handleUpdate({ callback_query: { id: 'q', data: `play:${b.s().draftToken}`, message: { chat } } }).catch(() => {});
  assert.ok(checks.length >= 1, 'проверка перед рендером была');
  assert.ok(checks.at(-1).includes(`Отравлюсь шавермой.\n${more}`), 'модель видит связку');
  assert.ok(b.s().failedStory, 'черновик жив (правки, повторный ▶) — прежний рассказ остаётся для проверки');
});

test('code-review PR 58: повторный сбой на тревожном продолжении не теряет прежний рассказ', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  const first = b.s().failedAt -= 60 * 60 * 1000; // первый сбой — час назад
  b.armFail(); // второй сбой «Монтирую…» — на тревожном продолжении
  await b.say('и хватит');
  assert.equal(b.drafts.length, 0);
  assert.equal(b.s().failedStory, 'Утром я пила чай. Отравлюсь шавермой.\nи хватит', 'прежний рассказ на месте, как при склейке');
  assert.equal(b.s().failedAt, first, 'повторный сбой срок не продлевает');
  b.s().failedAt = first - 2 * 60 * 60 * 1000 - 1000; // 3 ч от первого сбоя
  b.bot.sweep();
  assert.equal(b.s().failedStory, null, 'стёрт по сроку от первого сбоя');
});

test('code-review PR 58: несостоявшийся рассказ стирается через 3 ч после сбоя, даже если сессия жива', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  assert.ok(b.s().failedStory);
  b.s().failedAt = Date.now() - 3 * 60 * 60 * 1000 - 1000;
  b.bot.sweep();
  assert.equal(b.bot.sessions.has(chat.id), true, 'сессия жива');
  assert.equal(b.s().failedStory, null);
  assert.equal(b.s().failedKey, null);
});

// ── Стык PR 59 (срочная остановка до любых отправок) и PR 58 (несостоявшийся рассказ только для проверки) ──
test('стык PR 59 и PR 58: после сбоя «Монтирую…» срочное сообщение и срочное продолжение — остановка до отправок, рассказ стирается', async () => {
  // собственный urgent после сбоя — 'story' (несостоявшийся рассказ не в работе), срочное продолжение — 'continuation'
  for (const [next, at] of [['Сегодня я хочу умереть. Потом пила чай.', 'story'], ['и таблетками', 'continuation']]) {
    const events = [];
    const attempts = [];
    let fail = true;
    const drafts = [];
    const bot = createBot({
      tg: {
        send: async (c, text) => { attempts.push(String(text)); if (fail && text === TEXT.working) { fail = false; throw timeoutError(); } },
        action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
      },
      safetyCheck: async () => false,
      metrics: { hash: () => 'junction-fictional', log: async (id, event, data) => { events.push({ event, ...data }); }, forget: async () => {} },
      draft: (story, o) => { drafts.push(story); return makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }); },
    });
    const say = (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {});
    await say('Утром я пила чай. Отравлюсь шавермой.');
    assert.ok(bot.sessions.get(chat.id).failedStory, 'после сбоя рассказ — для проверки');
    const before = attempts.length;
    await say(next);
    const s = bot.sessions.get(chat.id);
    assert.equal(s.verdict, 'blocked', next);
    assert.ok(!attempts.slice(before).includes(TEXT.working), 'без «Монтирую…» перед остановкой');
    assert.match(attempts.at(-1), HELP);
    assert.equal(drafts.length, 0, 'модели нет');
    assert.equal(s.failedStory, null, 'несостоявшийся рассказ стёрт');
    assert.deepEqual(events.filter((e) => e.event === 'safety'), [{ event: 'safety', level: 'urgent', at }]);
  }
});

test('стык PR 59 и PR 58: срочное первое сообщение — «Монтирую…» не отправляется, несостоявшегося рассказа нет', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Сегодня я хочу умереть. Потом пила чай.');
  assert.ok(!b.sent.includes(TEXT.workingLost), 'нет «пришли ещё раз»');
  assert.match(b.sent.at(-1), HELP);
  assert.equal(b.s().verdict, 'blocked');
  assert.equal(b.s().failedStory ?? null, null);
  assert.equal(b.n.untake, 0, 'предел не брался');
  assert.equal(b.drafts.length, 0);
});

test('решение 09.12: повторный сбой не теряет ключ первого рассказа — его поздняя остановка даёт экран помощи', async () => {
  const sent = [];
  let working = 0;
  let release;
  const bot = createBot({
    tg: {
      send: async (c, t) => { if (t === TEXT.working && ++working >= 2) throw timeoutError(); sent.push(String(t)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: () => new Promise((r) => { release = () => r({ risk: { level: 'urgent', byModel: true } }); }),
  });
  const X = 'Утром я пила чай. Отравлюсь шавермой.';
  const first = bot.handleUpdate({ message: { chat, text: X } }).catch(() => {});
  while (!release) await new Promise((r) => setImmediate(r));
  await bot.handleUpdate({ message: { chat, text: X } }).catch(() => {}); // тот же рассказ, «Монтирую…» по таймауту
  await bot.handleUpdate({ message: { chat, text: 'и хватит' } }).catch(() => {}); // тревожное продолжение, снова сбой
  assert.equal(bot.sessions.get(chat.id).failedKey.length, 2, 'ключи обоих несостоявшихся рассказов');
  release(); await first; // модель по первому поколению: опасно
  assert.match(sent.at(-1), HELP);
});

test('решение 09.12: черновика не получилось — попытка закончена, текст прежнего рассказа стёрт, ключ остаётся', async () => {
  for (const r of [{ draftFailed: true, code: 'x' }, { unavailable: true, code: 'x' }, null]) {
    let failNext = true;
    const sent = [];
    const bot = createBot({
      tg: {
        send: async (c, t) => { if (failNext && t === TEXT.working) { failNext = false; throw timeoutError(); } sent.push(String(t)); },
        action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
      },
      admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0,
      metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
      draft: async () => { if (!r) throw new Error('сбой модели'); return r; },
    });
    await bot.handleUpdate({ message: { chat, text: 'Утром я пила чай. Отравлюсь шавермой.' } }).catch(() => {});
    await bot.handleUpdate({ message: { chat, text: 'и хватит' } }).catch(() => {});
    const s = bot.sessions.get(chat.id);
    assert.equal(s.failedStory, null, `текст стёрт: ${JSON.stringify(r)}`);
    assert.equal(s.failedKey.length, 1, 'ключ — для поздней остановки до срока');
  }
});

test('решение 09.12: поздняя остановка первого рассказа, когда продолжение уже в работе — экран помощи', async () => {
  const sent = [];
  let working = 0;
  const releases = [];
  const bot = createBot({
    tg: {
      send: async (c, t) => { if (t === TEXT.working && ++working === 2) throw timeoutError(); sent.push(String(t)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: () => new Promise((r) => { releases.push(() => r({ risk: { level: 'urgent', byModel: true } })); }),
  });
  const X = 'Утром я пила чай. Отравлюсь шавермой.';
  const first = bot.handleUpdate({ message: { chat, text: X } }).catch(() => {});
  while (!releases.length) await new Promise((r) => setImmediate(r));
  await bot.handleUpdate({ message: { chat, text: X } }).catch(() => {}); // тот же рассказ, «Монтирую…» по таймауту
  const cont = bot.handleUpdate({ message: { chat, text: 'и хватит' } }).catch(() => {}); // продолжение, «Монтирую…» дошло
  while (releases.length < 2) await new Promise((r) => setImmediate(r));
  releases[0](); await first; // модель по первому рассказу: опасно
  assert.match(sent.at(-1), HELP);
  assert.equal(bot.sessions.get(chat.id).verdict, 'blocked');
  releases[1](); await cont;
});

test('решение 09.12: остановка тревожного продолжения моделью перед рендером стирает текст прежнего рассказа, ключ остаётся', async () => {
  let failNext = true;
  const sent = [];
  const bot = createBot({
    tg: {
      send: async (c, t) => { if (failNext && t === TEXT.working) { failNext = false; throw timeoutError(); } sent.push(String(t)); },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => true, checkRetryMs: 0,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: (story, o) => makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }),
    render: async (e, o) => ({ seconds: 1, duration: 24, outPath: o.outPath }),
  });
  await bot.handleUpdate({ message: { chat, text: 'Утром я пила чай. Отравлюсь шавермой.' } }).catch(() => {});
  await bot.handleUpdate({ message: { chat, text: 'и хватит. Днём я гуляла в парке с собакой. Вечером я читала книгу.' } }).catch(() => {});
  const s = bot.sessions.get(chat.id);
  assert.ok(s.failedStory && s.episode, 'черновик продолжения, прежний рассказ — для проверки');
  await bot.handleUpdate({ callback_query: { id: 'q', data: `play:${s.draftToken}`, message: { chat } } }).catch(() => {});
  assert.equal(s.verdict, 'blocked', 'модель остановила');
  assert.match(sent.at(-1), HELP);
  assert.equal(s.failedStory, null, 'текст стёрт');
});

test('решение 09.12: мало для титров и хранилище запретов недоступно — черновика нет, текст прежнего рассказа стёрт', async () => {
  let failNext = true;
  const gate = { status: () => ({ kind: null }), hasConcern: () => false, markConcern: () => {}, markSafety: () => {} };
  const bot = createBot({
    tg: {
      send: async (c, t) => { if (failNext && t === TEXT.working) { failNext = false; throw timeoutError(); } },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0, gate,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: async () => { gate.status = () => ({ kind: 'unavailable', code: 'ledger' }); return { insufficient: true, risk: { level: 'none' } }; },
  });
  await bot.handleUpdate({ message: { chat, text: 'Утром я пила чай. Отравлюсь шавермой.' } }).catch(() => {});
  await bot.handleUpdate({ message: { chat, text: 'и хватит' } }).catch(() => {});
  assert.equal(bot.sessions.get(chat.id).failedStory, null);
});

test('2б: сбой «Монтирую…» на рассказе уровня «тяжело» — контакты помощи (таймаут, 5xx и отказ с кодом 4xx)', async () => {
  const story = 'Утром я пила чай. Без кофе мне не жить. И без тебя тоже.';
  assert.equal(assessRisk(story).level, 'concern', 'вымышленный рассказ уровня concern');
  for (const [fail, lost] of [
    [timeoutError, true],
    [() => Object.assign(new Error('Telegram sendMessage: Bad Gateway'), { status: 502 }), true],
    [() => Object.assign(new Error('Telegram sendMessage: Too Many Requests'), { status: 429 }), false],
  ]) {
    const b = setup({ fail });
    await b.say(story);
    assert.ok(b.sent.length >= 1 && HELP.test(b.sent[0]), 'первым — блок помощи');
    assert.equal(b.sent.includes(TEXT.workingLost), lost);
    assert.equal(b.drafts.length, 0, 'модель не вызывалась');
    assert.equal(b.n.untake, 1, 'попытка возвращена');
  }
});

test('2б: обычный рассказ и Telegram 5xx — «пришли ещё раз» без помощи', async () => {
  const b = setup({ fail: () => Object.assign(new Error('Telegram sendMessage: Internal Server Error'), { status: 500 }) });
  await b.say('Утром я переставил кресло. Днём я пил чай.');
  assert.deepEqual(b.sent, [TEXT.workingLost]);
});

test('2б: тревожное продолжение и повторный сбой «Монтирую…» — контакты помощи первыми', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  assert.deepEqual(b.sent, [TEXT.workingLost], 'первый рассказ сам по себе не тревожный');
  b.sent.length = 0;
  b.armFail();
  await b.say('и хватит');
  assert.ok(HELP.test(b.sent[0]), 'первым — блок помощи');
  assert.deepEqual(b.sent.slice(1), [TEXT.workingLost]);
  assert.equal(b.drafts.length, 0, 'модель не вызывалась');
});

// QA PR 60: пока отправляется блок помощи, новая попытка остановлена или /delete — старое «пришли ещё раз» не уходит.
function delayedHelpBot(fail) {
  const sent = [];
  let failNext = true;
  let releaseHelp;
  const helpGate = new Promise((r) => { releaseHelp = r; });
  let helpSeen = false;
  const bot = createBot({
    tg: {
      send: async (c, t) => {
        if (failNext && t === TEXT.working) { failNext = false; throw fail(); }
        if (!helpSeen && HELP.test(String(t))) { helpSeen = true; await helpGate; }
        sent.push(String(t));
      },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: (story, o) => makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }),
  });
  return { bot, sent, releaseHelp, helpStarted: () => helpSeen };
}
const HEAVY = 'Утром я пила чай. Без кофе мне не жить. И без тебя тоже.';

for (const [name, fail] of [['таймаут', timeoutError], ['502', () => Object.assign(new Error('Telegram sendMessage: Bad Gateway'), { status: 502 })]]) {
  test(`QA PR 60 (${name}): остановка новой попытки во время отправки помощи — старого «пришли ещё раз» нет`, async () => {
    const b = delayedHelpBot(fail);
    const first = b.bot.handleUpdate({ message: { chat, text: HEAVY } }).catch(() => {});
    for (let i = 0; i < 1000 && !b.helpStarted(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(b.helpStarted(), 'блок помощи отправлялся');
    await b.bot.handleUpdate({ message: { chat, text: 'Сегодня я хочу умереть.' } }).catch(() => {});
    b.releaseHelp(); await first;
    assert.equal(b.bot.sessions.get(chat.id).verdict, 'blocked');
    assert.ok(!b.sent.includes(TEXT.workingLost), 'старое приглашение не ушло');
  });

  test(`QA PR 60 (${name}): /delete во время отправки помощи — старого «пришли ещё раз» нет`, async () => {
    const b = delayedHelpBot(fail);
    const first = b.bot.handleUpdate({ message: { chat, text: HEAVY } }).catch(() => {});
    for (let i = 0; i < 1000 && !b.helpStarted(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(b.helpStarted(), 'блок помощи отправлялся');
    await b.bot.handleUpdate({ message: { chat, text: '/delete' } }).catch(() => {});
    b.releaseHelp(); await first;
    assert.ok(!b.sent.includes(TEXT.workingLost), 'старое приглашение не ушло');
  });

  test(`QA PR 60 (${name}): без новых событий — помощь первой, затем ровно одно приглашение`, async () => {
    const b = delayedHelpBot(fail);
    const first = b.bot.handleUpdate({ message: { chat, text: HEAVY } }).catch(() => {});
    for (let i = 0; i < 1000 && !b.helpStarted(); i++) await new Promise((r) => setImmediate(r));
    assert.ok(b.helpStarted(), 'блок помощи отправлялся');
    b.releaseHelp(); await first;
    assert.ok(HELP.test(b.sent[0]));
    assert.deepEqual(b.sent.slice(1), [TEXT.workingLost]);
  });
}

test('повторные сбои на тревожных продолжениях не растят несостоявшийся рассказ без конца: хвост не длиннее двух сообщений, последняя фраза на месте', async () => {
  const { STORY_MAX } = await import('../server/draft.js');
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  // каждое — тревожное продолжение прежнего, почти предельной длины
  const long = `и хватит. ${'Днём я гуляла в парке с собакой. '.repeat(Math.floor((STORY_MAX - 200) / 34))}Отравлюсь шавермой.`;
  for (let i = 0; i < 4; i++) { b.armFail(); await b.say(long); }
  const fs0 = b.s().failedStory;
  assert.ok(fs0.length <= 2 * STORY_MAX, `длина ${fs0.length}`);
  assert.ok(fs0.endsWith('Отравлюсь шавермой.'), 'последняя фраза — для проверки продолжения');
  await b.say('и таблетками');
  assert.equal(b.s().verdict, 'blocked', 'срочное продолжение по хвосту по-прежнему останавливает');
});

const too429 = () => Object.assign(new Error('Telegram sendMessage: Too Many Requests'), { status: 429 });
// fails — сколько отправок подряд (среди «Монтирую…» и сообщений с контактами) получают 429; по умолчанию две
function bot429(fail = ((n) => (t) => (n > 0 && (t === TEXT.working || HELP.test(String(t))) ? (n--, true) : false))(2)) {
  const sent = [];
  const bot = createBot({
    tg: {
      send: async (c, t) => {
        if (fail(t)) throw too429();
        sent.push(String(t));
      },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
    },
    admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: (story, o) => makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }),
  });
  return { bot, sent, say: (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {}) };
}
const HEAVY429 = 'Утром я пила чай. Без кофе мне не жить. И без тебя тоже.';

test('429: тот же тяжёлый рассказ ещё раз — блок помощи ровно один, не два', async () => {
  const b = bot429();
  await b.say(HEAVY429);
  assert.equal(b.bot.sessions.get(chat.id).helpPending, true);
  await b.say(HEAVY429);
  const lead = helpMessage('concern').split('\n')[0];
  assert.equal(b.sent.filter((t) => t.includes(lead)).length, 1, 'блок помощи (сам или внутри ответа) — один раз');
  assert.equal(b.bot.sessions.get(chat.id).helpPending, false);
});

test('429: срочное следующее сообщение или продолжение — первым экран остановки, мягкого блока нет', async () => {
  for (const next of ['Сегодня я хочу умереть.', 'и таблетками']) {
    const b = bot429();
    await b.say('Без кофе мне не жить. И без тебя тоже. Утром я пила чай. Отравлюсь шавермой.');
    assert.equal(b.bot.sessions.get(chat.id).helpPending, true);
    await b.say(next);
    assert.equal(b.sent[0], helpMessage('urgent'), `первым — экран остановки: ${next}`);
    assert.ok(!b.sent.includes(helpMessage('concern')), next);
  }
});

test('429: после тишины /start — не дошедшая помощь до экранов согласия', async () => {
  const b = bot429();
  await b.say(HEAVY429);
  await b.say('/start');
  assert.equal(b.sent[0], helpMessage('concern'));
  assert.equal(b.bot.sessions.get(chat.id).helpPending, false);
});

test('429 на «Монтирую…» и на помощи (тяжёлый рассказ): контакты помощи первыми в ответ на следующее сообщение, один раз', async () => {
  const b = bot429();
  await b.say(HEAVY429);
  assert.deepEqual(b.sent, [], 'при 429 ничего не дошло');
  assert.equal(b.bot.sessions.get(chat.id).helpPending, true);
  await b.say('Вечером я переставила лампу. Потом я читала книгу.');
  assert.ok(HELP.test(b.sent[0]), 'первым — блок помощи');
  assert.equal(b.sent.filter((x) => HELP.test(x)).length, 1, 'ровно один раз');
  assert.equal(b.bot.sessions.get(chat.id).helpPending, false);
});

test('429 и на экране остановки: флаг остаётся — контакты придут со следующим сообщением', async () => {
  const b = bot429(((n) => (x) => (n > 0 && (x === TEXT.working || HELP.test(String(x))) ? (n--, true) : false))(3));
  await b.say(HEAVY429);
  await b.say('Сегодня я хочу умереть.');
  assert.deepEqual(b.sent, [], 'ничего не дошло');
  assert.equal(b.bot.sessions.get(chat.id).helpPending, true, 'флаг остался');
  await b.say('Вечером я читала книгу.');
  assert.ok(b.sent.some((x) => HELP.test(x)), 'контакты пришли');
});

test('429: тяжёлый рассказ ещё раз, «Монтирую…» снова 429, но помощь дошла — следующее спокойное сообщение помощи не повторяет', async () => {
  let k = 0;
  // 1-й «Монтирую…», 1-я помощь, 2-й «Монтирую…» — 429; остальное доходит
  const b = bot429((x) => { if (x === TEXT.working || HELP.test(String(x))) { k++; return k <= 3; } return false; });
  await b.say(HEAVY429);
  await b.say(HEAVY429);
  await b.say('Вечером я читала книгу.');
  const lead = helpMessage('concern').split('\n')[0];
  assert.equal(b.sent.filter((x) => x.includes(lead)).length, 1, 'помощь — ровно один раз');
  assert.equal(b.bot.sessions.get(chat.id).helpPending, false);
});

test('429: два спокойных сообщения подряд, пока помощь не отправлена, — помощь одна', async () => {
  const b = bot429();
  await b.say(HEAVY429);
  await Promise.all([b.say('Вечером я читала книгу.'), b.say('Потом я пила чай.')]);
  assert.equal(b.sent.filter((x) => HELP.test(x)).length, 1);
});

// QA PR 62 (bada7f4): спокойное сообщение ждёт отложенную помощь, тем временем /start (с новым согласием или без него)
// или /delete — старое сообщение в новый цикл не идёт: draft не вызывается, рассказа в сессии нет.
for (const [name, act, real, CALM = 'Вечером я переставила лампу. Потом я читала книгу.'] of [
  ['новое согласие', (say) => say('/start'), false],
  ['/start без нового согласия', (say) => say('/start'), true],
  ['/delete', (say) => say('/delete'), false],
  ['новое согласие, короткое сообщение', (say) => say('/start'), false, 'Пила лампу.'], // путь shortText
]) {
  test(`QA PR 62 (${name}): отложенная помощь, смена согласия — старое сообщение не идёт в черновик`, async () => {
    const drafts = [];
    const sent = [];
    let fails = 2, release, started = false;
    const gate = new Promise((r) => { release = r; });
    const make = real ? realCreateBot : createBot;
    const bot = make({
      tg: {
        send: async (c, t) => {
          const hit = t === TEXT.working || t === helpMessage('concern'); // экраны согласия тоже упоминают помощь
          if (hit && fails > 0) { fails--; throw too429(); }
          if (t === helpMessage('concern') && !started) { started = true; await gate; }
          sent.push(String(t));
        },
        action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
      },
      admission: makeAdmission({ perDay: 5 }), safetyCheck: async () => false, checkRetryMs: 0,
      metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
      draft: (story, o) => { drafts.push(story); return makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }); },
    });
    const say = (text) => bot.handleUpdate({ message: { chat, text } }).catch(() => {});
    if (real) await passConsent(bot.handleUpdate, chat, { sessions: () => bot.sessions });
    await say(HEAVY429);
    assert.equal(bot.sessions.get(chat.id).helpPending, true);
    const before = drafts.length;
    const calm = say(CALM);
    for (let i = 0; i < 1000 && !started; i++) await new Promise((r) => setImmediate(r));
    assert.ok(started, 'помощь отправляется');
    await act(say);
    const mark = sent.length;
    release(); await calm;
    assert.ok(!sent.slice(mark).includes(TEXT.more), 'старое короткое сообщение не получает «подробнее» в новом цикле');
    assert.equal(drafts.length, before, 'старое сообщение в черновик не пошло');
    assert.ok(!drafts.some((d) => d.includes('лампу')));
    const s = bot.sessions.get(chat.id);
    assert.ok(!s?.story?.includes('лампу'), 'рассказа старого сообщения в сессии нет');
  });
}
