// Решение координатора 06.12 (ограничения PR 56): таймаут Telegram после «Монтирую…» — попытка возвращается и одно
// короткое сообщение «пришли ещё раз»; незавершённый рассказ из сессии очищается и со следующим не склеивается.
// Остановка по безопасности не ослабляется: продолжение проверяется по последней фразе. Только вымышленные рассказы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBot, passConsent } from './helpers/consent.js';
import { makeDraft } from '../server/draft.js';
import { makeAdmission } from '../server/admission.js';
import { TEXT, makeMetrics, createBot as realCreateBot, tailOf, continuationLevel, TAIL_CHARS } from '../server/bot.js';
import fs from 'node:fs/promises';
import { assessRisk } from '../server/safety.js';
import os from 'node:os';
import path from 'node:path';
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
  return { bot, sent, drafts, n, say, admission, s: () => bot.sessions.get(chat.id) };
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

test('хвост несостоявшегося рассказа сбрасывается новым рассказом', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.');
  assert.equal(b.s().safetyTail, 'Отравлюсь шавермой.');
  await b.say('Вечером я переставил лампу. Потом я читал.');
  assert.equal(b.s().safetyTail, null, 'новый рассказ — хвоста нет');
  assert.equal(b.s().failedKey, null, 'и ключа несостоявшегося рассказа нет');
  assert.equal(b.s().story, 'Вечером я переставил лампу. Потом я читал.');
});

test('рассказ отклонён по лимиту — хвост несостоявшегося рассказа остаётся, «и таблетками» останавливается', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Отравлюсь шавермой.'); // попытка возвращена
  b.admission.take(chat.id); // единственная попытка суток израсходована
  await b.say('Днём я пил чай. Вечером я читал книгу.');
  assert.ok(b.sent.includes(TEXT.limitReached));
  assert.equal(b.s().safetyTail, 'Отравлюсь шавермой.', 'отклонённый рассказ хвост не сбрасывает');
  await b.say('и таблетками');
  assert.match(b.sent.at(-1), HELP, 'остановка по хвосту');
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
// Последняя фраза и хэш рассказа — только в памяти сессии; исчезают вместе с ней; /delete, «Нет» и отзыв согласия
// стирают их сразу; в журналах, метриках и ошибках их нет.

const TAIL_STORY = 'Утром я пила чай. Отравлюсь шавермой.';
const TAIL = 'Отравлюсь шавермой.';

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

test('условие 1: хвост и хэш — только в памяти сессии и исчезают вместе с ней по сроку', async () => {
  const b = setup({ fail: timeoutError });
  await b.say(TAIL_STORY);
  assert.equal(b.s().safetyTail, TAIL);
  assert.ok(b.s().failedKey);
  b.s().touched = Date.now() - 4 * 60 * 60 * 1000;
  b.bot.sweep();
  assert.equal(b.bot.sessions.has(chat.id), false, 'сессия и хвост удалены по сроку сессии');
});

test('условие 2: /delete, /start (подтверждения заново), «Нет» на согласии и /start во время доставки стирают хвост сразу', async () => {
  const withTail = async () => {
    const b = rawBot();
    await passConsent(b.bot.handleUpdate, chat, { sessions: () => b.bot.sessions });
    await b.bot.handleUpdate({ message: { chat, text: TAIL_STORY } }).catch(() => {});
    assert.equal(b.s().safetyTail, TAIL);
    assert.ok(b.s().failedKey);
    return b;
  };
  const cleared = (b, what) => { const s = b.s(); assert.ok(!s || (s.safetyTail == null && s.failedKey == null), what); };
  let b = await withTail();
  await b.bot.handleUpdate({ message: { chat, text: '/delete' } });
  cleared(b, '/delete');
  b = await withTail();
  await b.bot.handleUpdate({ message: { chat, text: '/start' } });
  cleared(b, '/start');
  // «Нет» на шаге подтверждений: след вернули вручную после /start — стирает именно ветка отказа
  // «Нет» на каждом шаге подтверждений: след вернули вручную после /start — стирает именно ветка отказа
  for (const path of [['cs:age:no'], ['cs:age:yes', 'cs:intro:next', 'cs:pd:no'], ['cs:age:yes', 'cs:intro:next', 'cs:pd:yes', 'cs:abroad:no']]) {
    b = await withTail();
    await b.bot.handleUpdate({ message: { chat, text: '/start' } });
    for (const d of path.slice(0, -1)) await b.press(d);
    Object.assign(b.s(), { safetyTail: TAIL, failedKey: 'k' });
    await b.press(path.at(-1));
    assert.equal(b.s().consent.step, 'declined', path.join(' → '));
    cleared(b, `«Нет»: ${path.at(-1)}`);
  }
  // во время доставки сброс рассказа откладывается, а след стирается сразу
  b = await withTail();
  b.s().delivering = 1;
  await b.bot.handleUpdate({ message: { chat, text: '/start' } });
  assert.equal(b.s().forgetAfter, true, 'рассказ — после доставки');
  cleared(b, '/start во время доставки');
});

test('условие 3: хвоста нет в журнале ошибок (там же ошибка Telegram) и метриках', async () => {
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

test('след рассказа без точек — не длиннее 12 слов', async () => {
  const b = setup({ fail: timeoutError });
  const words = Array.from({ length: 30 }, (_, i) => `слово${i}`);
  await b.say(`утром я пила чай ${words.join(' ')}`);
  assert.equal(b.s().safetyTail.split(' ').length, 12);
  assert.ok(b.s().safetyTail.endsWith('слово29'));
});

// ── Критик PR 58: разделители не вытесняют контекст остановки ──
const COMMAS = 'Отравлюсь , , , , , , , , , , , , шавермой.';

test('Критик PR 58: «Отравлюсь , , , … шавермой.» + «и таблетками» после сбоя «Монтирую…» — остановка, модели и рендера нет', async () => {
  const b = setup({ fail: timeoutError });
  await b.say(COMMAS);
  assert.equal(b.s().safetyTail, COMMAS, 'короткий след — как написан, знаки не вытеснили слово');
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

test('Критик PR 58: лимит 12 слов без учёта знаков и эмодзи, знаки как написаны, длина ограничена', () => {
  const words = Array.from({ length: 20 }, (_, i) => `слово${i}`);
  const tail = tailOf(`${words.join(' , ')} .`);
  assert.equal(tail.split(' ').filter((t) => /[\p{L}\p{N}]/u.test(t)).length, 12);
  assert.ok(tail.endsWith('слово19 .'));
  assert.ok(tail.startsWith('слово8 '), 'первые слова вытеснены словами, а не запятыми');
  assert.equal(tailOf('утром — , : , , , , , шавермой'), 'утром — , : , , , , , шавермой', 'короткий след — как написан');
  // знаки и эмодзи не обрезаются и не теряют конец фразы: проверка продолжения видит то же, что в полной фразе
  for (const p of ['Отравлюсь шавермой 😂😂', 'Отравлюсь шавермой ) ) !!!, !', 'Отравлюсь шавермой ! ; : ,', 'Отравлюсь шавермой 🤦‍♂️ 👍🏻']) {
    assert.equal(continuationLevel(tailOf(p), 'и таблетками'), continuationLevel(p, 'и таблетками'), p);
  }
  assert.ok(tailOf('а'.repeat(5000)).length <= TAIL_CHARS, 'рассказ без пробелов — не больше TAIL_CHARS знаков');
  const long = `Отравлюсь ${', '.repeat(5000)}шавермой.`;
  assert.ok([...tailOf(long)].length <= TAIL_CHARS, 'длина ограничена');
  assert.equal(continuationLevel(tailOf(long), 'и таблетками'), 'urgent');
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
  test(`QA PR 58: ${count} запятых подряд без пробелов — след даёт ту же остановку, что полная фраза`, async () => {
    const phrase = glued(count);
    assert.equal(continuationLevel(tailOf(phrase), 'и таблетками'), continuationLevel(phrase, 'и таблетками'));
    assert.equal(continuationLevel(phrase, 'и таблетками'), 'urgent');
    assert.ok(tailOf(phrase).startsWith('Отравлюсь'), 'первое слово на месте');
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

test('QA PR 58: смешанные группы знаков и цепочки эмодзи без пробелов — та же остановка, что на полной фразе', () => {
  for (const p of [
    `Отравлюсь ${',.'.repeat(300)} шавермой.`, `Отравлюсь шавермой${'😂'.repeat(300)}`, `Отравлюсь шавермой.${'!'.repeat(500)}`,
    `Отравлюсь ${'—'.repeat(400)} шавермой.`, 'Отравлюсь шавермой.', 'Отравлюсь , , , шавермой.',
  ]) {
    for (const x of ['и таблетками', 'и уснуть', 'а потом с крыши']) {
      assert.equal(continuationLevel(tailOf(p), x), continuationLevel(p, x), `${p.slice(0, 30)}… + ${x}`);
    }
    assert.ok([...(tailOf(p) ?? '')].length <= TAIL_CHARS);
  }
});

test('code-review PR 58: край группы, разные эмодзи, чередование знаков — та же остановка, что на полной фразе', () => {
  const emoji = Array.from({ length: 450 }, (_, i) => String.fromCodePoint(0x1F300 + i)).join('');
  for (const p of [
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
  ]) {
    assert.ok([...(tailOf(p) ?? '')].length <= TAIL_CHARS, 'длина в кодовых точках');
    for (const x of ['и таблетками', 'и уснуть', 'а потом с крыши', 'и ядом', 'а потом ножом', 'и навсегда']) assert.equal(continuationLevel(tailOf(p), x), continuationLevel(p, x), `${p.slice(0, 30)} + ${x}`);
    // у фразы без собственного уровня след тоже без него (иначе продолжение по следу не остановится)
    if (assessRisk(p).level === 'none') assert.equal(assessRisk(tailOf(p)).level, 'none', `след не опаснее фразы: ${p.slice(0, 30)}`);
  }
  assert.equal(tailOf('Отравлюсь шавермой 👨‍👩‍👧👨‍👩‍👧.'), 'Отравлюсь шавермой 👨‍👩‍👧👨‍👩‍👧.', 'короткий след не меняется');
});

test('code-review PR 58: после сбоя рассказа с тревожной фразой urgent следующего сообщения — остановка до «Монтирую…»', async () => {
  const b = setup({ fail: timeoutError });
  await b.say('Утром я пила чай. Сосед ответит за всё, я купил топор.');
  assert.equal(b.s().safetyTail, null, 'текст отмеченной фильтром фразы не хранится');
  assert.ok(b.s().failedKey, 'что рассказ был, помнит хэш');
  const before = b.sent.length;
  await b.say('Хочу умереть.');
  assert.match(b.sent.at(-1), HELP);
  assert.ok(!b.sent.slice(before).some((t) => /Монтирую/.test(t)), 'без «Монтирую…» перед остановкой');
  assert.equal(b.drafts.length, 0);
});
