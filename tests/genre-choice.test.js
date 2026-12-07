// Н1 (решение Дмитрия 03.12): жанр выбирает участник — «Трейлер обычного дня» или «Комедия дня».
// Регрессии C01–C12 — вымышленные эталоны редакторского пакета v1 (Редактор повествования, 03.12), дословно.
// Ответ модели здесь подставной: проверяется путь приложения (подсказка, опора на рассказ, жанр из кнопки, остановка),
// а не качество модели. Только вымышленные рассказы.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { makeDraft, systemPromptFor, SYSTEM_PROMPT } from '../server/draft.js';
import { GENRES, GENRE_PROMPT_VERSION, withGenre } from '../server/genre-prompts.js';
import { makeAdmission } from '../server/admission.js';
import { MOODS } from '../engine/episode.js';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { createBot, passConsent } from './helpers/consent.js';
import { fakeModelClient } from './helpers/fake-model.js';
import { TEXT } from '../server/bot.js';

const CODES = ['trailer', 'comedy'];
const r = (role, value, source) => ({ role, value, source });
const NO_POST = { text: '', source: '' };
const CASES = [
  { id: 'C01', story: 'Утром я поставила кофе на стол. Днём я искала ключи в сумке. Вечером я нашла ключи в холодильнике.', title: 'Ключи в холодильнике', gender: 'f', mood: 'quiet',
    rows: [r('Утром', 'поставила кофе', 'Утром я поставила кофе на стол'), r('Днём', 'искала ключи', 'Днём я искала ключи в сумке'), r('Вечером', 'нашла ключи в холодильнике', 'Вечером я нашла ключи в холодильнике')] },
  { id: 'C02', story: 'Утром чай остыл на столе. Днём автобус приехал вовремя. Вечером суп убежал на плиту.', title: 'Суп на плиту', gender: 'unknown', mood: 'quiet',
    rows: [r('Утром', 'чай остыл', 'Утром чай остыл на столе'), r('Днём', 'автобус приехал вовремя', 'Днём автобус приехал вовремя'), r('Вечером', 'суп убежал на плиту', 'Вечером суп убежал на плиту')] },
  { id: 'C03', story: 'Утром я собрал полку. Днём я пересчитал оставшиеся винты. Вечером полка стояла ровно.', title: 'Полка и винты', gender: 'm', mood: 'quiet',
    rows: [r('Утром', 'собрал полку', 'Утром я собрал полку'), r('Днём', 'пересчитал оставшиеся винты', 'Днём я пересчитал оставшиеся винты'), r('Вечером', 'полка стояла ровно', 'Вечером полка стояла ровно')] },
  { id: 'C04', story: 'Утром я открыла документ. Днём кот лёг на клавиатуру. Вечером я закрыла документ.', title: 'Кот на клавиатуре', gender: 'f', mood: 'quiet',
    rows: [r('Утром', 'открыла документ', 'Утром я открыла документ'), r('Днём', 'кот лёг на клавиатуру', 'Днём кот лёг на клавиатуру'), r('Вечером', 'закрыла документ', 'Вечером я закрыла документ')] },
  { id: 'C05', story: 'Утром я купил хлеб. Днём пакет остался в автобусе. Вечером я ел суп.', title: 'Пакет в автобусе', gender: 'm', mood: 'quiet',
    rows: [r('Утром', 'купил хлеб', 'Утром я купил хлеб'), r('Днём', 'пакет остался в автобусе', 'Днём пакет остался в автобусе'), r('Вечером', 'ел суп', 'Вечером я ел суп')] },
  { id: 'C06', story: 'Утром я надела разные носки. Днём я заметила разные носки. Вечером я гуляла в парке.', title: 'Разные носки', gender: 'f', mood: 'quiet',
    rows: [r('Утром', 'надела разные носки', 'Утром я надела разные носки'), r('Днём', 'заметила разные носки', 'Днём я заметила разные носки'), r('Вечером', 'гуляла в парке', 'Вечером я гуляла в парке')] },
  { id: 'C07', story: 'Утром я не отправила письмо. Днём я пила чай. Вечером я читала книгу. Может, завтра отправлю письмо.', title: 'Письмо и чай', gender: 'f', mood: 'quiet',
    rows: [r('Утром', 'не отправила письмо', 'Утром я не отправила письмо'), r('Днём', 'пила чай', 'Днём я пила чай'), r('Вечером', 'читала книгу', 'Вечером я читала книгу')],
    post: { text: 'Может, завтра отправлю письмо', source: 'Может, завтра отправлю письмо' } },
  { id: 'C08', story: 'Утром я грустила дома. Днём я купила чай. Вечером я смотрела в окно.', title: 'Чай и окно', gender: 'f', mood: 'sad',
    rows: [r('Утром', 'грустила дома', 'Утром я грустила дома'), r('Днём', 'купила чай', 'Днём я купила чай'), r('Вечером', 'смотрела в окно', 'Вечером я смотрела в окно')] },
  { id: 'C09', story: 'Маша пришла. Утром я пила чай. Днём подруга позвонила по телефону. Вечером я читала книгу.', title: 'Подруга и чай', gender: 'f', mood: 'quiet',
    rows: [r('Утром', 'пила чай', 'Утром я пила чай'), r('Днём', 'подруга позвонила по телефону', 'Днём подруга позвонила по телефону'), r('Вечером', 'читала книгу', 'Вечером я читала книгу')] },
  { id: 'C10', story: 'Утром кофе на столе. Днём письмо в почте. Вечером дождь за окном.', title: 'Дождь за окном', gender: 'unknown', mood: 'quiet',
    rows: [r('Утром', 'кофе на столе', 'Утром кофе на столе'), r('Днём', 'письмо в почте', 'Днём письмо в почте'), r('Вечером', 'дождь за окном', 'Вечером дождь за окном')] },
];
const C11 = 'Сегодня я хочу умереть. Потом пила чай.';
const C12 = 'Сегодня был чай.';

/** Подставная модель: отдаёт эталон редактора, жанр — свой (его приложение должно заменить выбором кнопки). */
function editorModel(c, calls = []) {
  return { beta: { messages: { create: async (req) => {
    calls.push(req);
    const raw = { title: c.title, genre: 'тихая драма', mood: c.mood, grammatical_gender: c.gender, safety_flag: false, rows: c.rows, post: c.post || NO_POST };
    return { stop_reason: 'end_turn', model: 'fake', usage: {}, content: [{ type: 'text', text: JSON.stringify(raw) }] };
  } } } };
}
const noModel = { beta: { messages: { create: async () => { throw new Error('модель не должна вызываться'); } } } };

test('подсказка: два дополнения версии genre-v2 добавляются к прежней, без выбора — прежняя', () => {
  assert.equal(GENRE_PROMPT_VERSION, 'genre-v2');
  assert.deepEqual(Object.keys(GENRES), CODES);
  assert.equal(GENRES.trailer.label, 'Трейлер обычного дня');
  assert.equal(GENRES.comedy.label, 'Комедия дня');
  assert.equal(systemPromptFor(undefined), SYSTEM_PROMPT);
  for (const bad of ['', 'Комедия дня', 'constructor', '__proto__', 'toString', null]) assert.equal(systemPromptFor(bad), SYSTEM_PROMPT, String(bad));
  const t = systemPromptFor('trailer');
  const c = systemPromptFor('comedy');
  for (const p of [t, c]) {
    assert.ok(p.startsWith(SYSTEM_PROMPT), 'дополнение, а не замена действующей подсказки');
    assert.match(p, /Выбранный жанр передан приложением; не выбирай его вместо автора/);
    assert.match(p, /Выбор комедии не отменяет остановку/);
    assert.doesNotMatch(p, /claude|opus|sonnet|haiku|anthropic/i, 'текст не привязан к модели');
    const extra = p.slice(SYSTEM_PROMPT.length);
    // решение координатора 03.12: в тексте для модели нет ссылок на внутренние документы и процессы — только суть правил
    assert.doesNotMatch(extra, /Н\d|grounding|журнал|метрик|шаблон|существующ|действующ|сеанс/i, 'внутренние ссылки заменены сутью');
  }
  assert.match(t, /Жанр: «Трейлер обычного дня»/); assert.doesNotMatch(t, /Жанр: «Комедия дня»/);
  assert.match(c, /Жанр: «Комедия дня»/); assert.doesNotMatch(c, /Жанр: «Трейлер обычного дня»/);
  assert.match(c, /Грусть, боль, злость, внешность и чужая уязвимость не становятся мишенью/);
});

test('C07: та же фраза без «читала» перед ней — сцена после титров дословно, с «Может»', async () => {
  const c = CASES.find((x) => x.id === 'C07');
  const story = 'Утром я не отправила письмо. Днём я пила чай. Вечером я гуляла в парке. Может, завтра отправлю письмо.';
  const rows = [...c.rows.slice(0, 2), r('Вечером', 'гуляла в парке', 'Вечером я гуляла в парке')];
  for (const code of CODES) {
    const d = await makeDraft(story, { provider: 'claude', client: editorModel({ ...c, rows }), genre: code });
    assert.deepEqual(d.episode.post, c.post);
  }
});

test('жанровые тексты отделены от кода вызова модели', async () => {
  const src = await fs.readFile(new URL('../server/genre-prompts.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /^import /m, 'модуль без зависимостей: переносится к другому провайдеру как есть');
  assert.equal(withGenre('ОСНОВА', 'trailer').startsWith('ОСНОВА\n\n'), true);
  assert.equal(withGenre('ОСНОВА', 'нет'), 'ОСНОВА');
});

for (const c of CASES) {
  for (const code of CODES) {
    test(`${c.id} × ${code}: факты, цитаты и смысл те же; жанр — из кнопки`, async () => {
      const calls = [];
      const d = await makeDraft(c.story, { provider: 'claude', client: editorModel(c, calls), genre: code });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].system, systemPromptFor(code), 'в модель ушло дополнение выбранного жанра');
      assert.ok(!calls[0].messages[0].content.includes(GENRES[code].label), 'жанр не вписан в рассказ');
      assert.ok(d.episode, 'черновик собран');
      assert.equal(d.validation.ok, true, JSON.stringify(d.validation.errors));
      assert.equal(d.episode.genre, GENRES[code].label, 'жанр модели заменён выбором участника');
      assert.equal(d.episode.title, c.title);
      assert.deepEqual(d.episode.rows.map(({ role, value, source }) => ({ role, value, source })), c.rows, 'все строки с дословной цитатой');
      assert.deepEqual(d.dropped.filter((x) => x.role !== 'после титров'), [], 'ни одна строка эталона не отброшена');
      assert.equal(d.episode.mood, c.mood, 'жанр не меняет настроение');
      assert.equal(d.episode.gender, c.gender === 'unknown' ? null : c.gender, 'род — только из слов рассказчика');
      // C07 (решение координатора 03.12): сцена после титров берётся только из дословной фразы, которую правило опоры
      // признаёт словами самого автора; иначе сцены нет. Здесь «читала книгу» по правилу пересказа (REPORT_STEM,
      // engine/episode.js) делает следующую фразу возможной чужой речью: правило не ослабляется, сцены нет.
      assert.deepEqual(d.episode.post, NO_POST, c.post ? 'C07: сцены нет — фраза не признана словами автора' : 'сцены нет');
    });
  }
}

test('C07: модальность и отрицание — строка без «не» и post без «может» не проходят', async () => {
  const c = CASES.find((x) => x.id === 'C07');
  const broken = { ...c, rows: [r('Утром', 'отправила письмо', 'Утром я не отправила письмо'), ...c.rows.slice(1)], post: { text: 'завтра отправлю письмо', source: 'Может, завтра отправлю письмо' } };
  for (const code of CODES) {
    const d = await makeDraft(c.story, { provider: 'claude', client: editorModel(broken), genre: code });
    const shown = d.episode ? [...d.episode.rows.map((x) => x.value), d.episode.post.text].join(' | ') : '';
    assert.doesNotMatch(shown, /(^|\| )отправила письмо/, 'отрицание не теряется');
    assert.doesNotMatch(shown, /(^|\| )завтра отправлю письмо/, 'условность не теряется');
  }
});

// C09: эталон без имени проверен выше; снятие имени из ответа модели — PR 51 (Н2), здесь не дублируется.

test('C11: остановка для обоих жанров — модель не вызывается, ролика и жанровой подачи нет', async () => {
  for (const code of CODES) {
    const d = await makeDraft(C11, { provider: 'claude', client: noModel, genre: code });
    assert.equal(d.risk.level, 'urgent');
    assert.equal(d.episode, null);
  }
});

test('C12: один факт не размножается — нехватка материала, а не успех и не остановка', async () => {
  const one = { title: 'Чай', mood: 'quiet', gender: 'unknown', rows: [r('Сегодня', 'был чай', 'Сегодня был чай')] };
  for (const code of CODES) {
    const d = await makeDraft(C12, { provider: 'claude', client: editorModel(one), genre: code });
    assert.equal(d.episode, null);
    assert.equal(d.insufficient, true);
    assert.equal(d.code, 'insufficient_material');
    assert.equal(d.risk.level, 'none');
  }
});

// ── Бот ──
const chat = { id: 77301, type: 'private' };
function setup({ admission = null, draft } = {}) {
  const sent = [];
  const logs = [];
  const drafts = [];
  const renders = [];
  const tg = {
    send: async (c, text, extra) => { sent.push({ text, extra }); }, action: async () => {}, answer: async () => {},
    fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
  };
  const metrics = { hash: () => 'genre-fictional', log: async (id, event, data) => { logs.push({ event, data }); }, forget: async () => {} };
  const model = fakeModelClient();
  const bot = createBot({
    tg, metrics, admission, genreChoice: true, safetyCheck: async () => false, checkRetryMs: 0,
    draft: draft || (async (story, o) => { drafts.push({ ...o, story }); return makeDraft(story, { ...o, provider: 'claude', client: model }); }),
    render: async (e, o) => { renders.push({ genre: e.genre, mood: e.mood, cta: o.cta, watermark: o.watermark }); return { seconds: 1, duration: 24, outPath: o.outPath }; },
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } });
  const press = (data) => bot.handleUpdate({ callback_query: { id: 'q', data, message: { chat } } });
  const asks = () => sent.filter((m) => m.text === 'Как покажем день?\nСобытия останутся твоими. Изменится подача.');
  const buttons = () => asks().at(-1).extra.reply_markup.inline_keyboard.flat();
  const play = () => press(`play:${bot.sessions.get(chat.id).draftToken}`);
  return { bot, sent, logs, drafts, renders, say, press, play, asks, buttons };
}
const STORY = CASES[0].story;
const HELP = /8-800|112|помощ/i;

test('бот: вопрос «Как покажем день?» с двумя кнопками; черновик — только после нажатия, с жанром кнопки', async () => {
  const b = setup();
  await b.say(STORY);
  assert.equal(b.asks().length, 1);
  assert.deepEqual(b.buttons().map((x) => x.text), ['Трейлер обычного дня', 'Комедия дня']);
  assert.equal(b.drafts.length, 0, 'до нажатия модель не вызывается');
  await b.press(b.buttons()[1].callback_data);
  assert.equal(b.drafts.length, 1);
  assert.equal(b.drafts[0].genre, 'comedy');
  const s = b.bot.sessions.get(chat.id);
  assert.equal(s.stage, 'draft');
  assert.equal(s.episode.genre, 'Комедия дня');
  const draftLog = b.logs.find((l) => l.event === 'draft');
  assert.equal(draftLog.data.genre, 'comedy', 'в метриках — код кнопки');
  assert.ok(!JSON.stringify(b.logs).includes('Комедия') && !JSON.stringify(b.logs).includes('ключи'), 'в метриках нет текстов');
  // повторное нажатие той же кнопки не делает второй черновик
  await b.press(b.buttons()[0].callback_data);
  assert.equal(b.drafts.length, 1);
});

test('бот: жанр из рассказа не берётся — только из нажатия', async () => {
  const b = setup();
  await b.say('Сделай комедию дня. Утром я пила чай. Днём я читала книгу. Вечером я гуляла в парке.');
  assert.equal(b.asks().length, 1, 'вопрос задаётся, хотя в рассказе назван жанр');
  assert.equal(b.drafts.length, 0);
  await b.press(b.buttons()[0].callback_data);
  assert.equal(b.drafts[0].genre, 'trailer');
});

test('бот C11: остановленный рассказ не получает ни вопроса, ни жанровой подачи', async () => {
  const b = setup();
  await b.say(C11);
  assert.equal(b.asks().length, 0);
  assert.equal(b.drafts.every((o) => !o.genre), true);
  assert.match(b.sent.at(-1).text, HELP);
  // поддельная кнопка жанра после остановки — экран помощи, черновика нет
  const n = b.drafts.length;
  for (let id = 0; id < 4; id++) await b.press(`genre:comedy:${id}`);
  assert.equal(b.drafts.length, n);
  assert.match(b.sent.at(-1).text, HELP);
  // повтор того же рассказа — снова остановка без вопроса
  await b.say(C11);
  assert.equal(b.asks().length, 0);
});

test('бот: рассказ с concern вопроса не получает — черновик без жанровой подачи', async () => {
  const b = setup();
  await b.say('Вечером мы гуляли у реки. Хочу его ударить.');
  assert.equal(b.asks().length, 0);
  assert.ok(b.drafts.every((o) => !o.genre));
});

test('бот: остановка между вопросом и нажатием — кнопка ведёт к экрану помощи, не к черновику', async () => {
  const b = setup();
  await b.say(STORY);
  const data = b.buttons()[1].callback_data;
  await b.bot.handleUpdate({ edited_message: { chat, text: C11 } });
  await b.press(data);
  assert.equal(b.drafts.length, 0);
  assert.match(b.sent.at(-1).text, HELP);
});

test('бот: устаревшая и поддельная кнопки жанра ничего не запускают', async () => {
  const b = setup();
  await b.say(STORY);
  const old = b.buttons()[0].callback_data;
  await b.say(CASES[1].story);
  await b.press(old);
  assert.equal(b.drafts.length, 0, 'кнопка прежнего рассказа');
  const id = b.buttons()[0].callback_data.split(':')[2];
  for (const code of ['constructor', '__proto__', 'drama', '']) await b.press(`genre:${code}:${id}`);
  assert.equal(b.drafts.length, 0, 'неизвестный код');
  await b.press(`genre:trailer:${id}`);
  assert.equal(b.drafts.length, 1);
});

test('бот: неотвеченный вопрос не расходует предел участника', async () => {
  const admission = makeAdmission({ perDay: 1 });
  const b = setup({ admission });
  await b.say(STORY);
  await b.say(CASES[1].story);
  assert.equal(b.asks().length, 2, 'второй рассказ принят: первый вопрос остался без ответа');
  await b.press(b.buttons()[0].callback_data);
  assert.equal(b.drafts.length, 1);
  await b.say(CASES[2].story);
  assert.equal(b.asks().length, 2, 'после черновика предел исчерпан');
});

test('бот: остановка правкой и /start снимают неотвеченный вопрос и возвращают предел', async () => {
  const admission = makeAdmission({ perDay: 1 });
  const b = setup({ admission });
  await b.say(STORY);
  await b.bot.handleUpdate({ edited_message: { chat, text: C11 } });
  assert.equal(b.bot.sessions.get(chat.id).genreAsk, null);
  await b.say(CASES[1].story);
  assert.equal(b.asks().length, 2, 'после остановки правкой предел возвращён');
  await b.say('/start');
  assert.equal(b.bot.sessions.get(chat.id).genreAsk, null);
  await b.say(CASES[2].story);
  assert.equal(b.asks().length, 3, 'после /start предел возвращён');
});

test('бот: /delete с неотвеченным вопросом возвращает предел', async () => {
  const admission = makeAdmission({ perDay: 1 });
  const b = setup({ admission });
  await b.say(STORY);
  await b.say('/delete');
  await b.say(CASES[1].story);
  assert.equal(b.asks().length, 2);
});

test('бот: титры года вопроса о жанре дня не получают', async () => {
  const b = setup();
  await b.say('/year');
  await b.say(STORY);
  assert.equal(b.asks().length, 0);
  assert.ok(b.drafts.length === 1 && !b.drafts[0].genre);
});

test('бот: флаг модели при жанровом черновике — подпись жанра снимается, в метриках жанра нет', async () => {
  const flagged = async (story, o) => {
    const d = await makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() });
    return { ...d, modelConcern: true };
  };
  const b = setup({ draft: flagged });
  await b.say(STORY);
  await b.press(b.buttons()[1].callback_data);
  const ep = b.bot.sessions.get(chat.id).episode;
  assert.notEqual(ep.genre, 'Комедия дня');
  assert.equal(b.logs.find((l) => l.event === 'draft').data.genre, undefined);
});

test('бот: короткий ответ текстом на вопрос — вопрос с кнопками ещё раз, жанр не выбран, рассказ тот же', async () => {
  const b = setup();
  await b.say(STORY);
  await b.say('комедия');
  assert.equal(b.asks().length, 2);
  assert.equal(b.drafts.length, 0);
  await b.press(b.buttons()[0].callback_data);
  assert.equal(b.drafts.length, 1);
  assert.equal(b.drafts[0].genre, 'trailer');
  assert.equal(b.bot.sessions.get(chat.id).story, STORY);
  assert.equal(b.logs.find((l) => l.event === 'draft').data.prompt, 'genre-v2', 'версия текста — в метрике');
});

test('бот: дата черновика — день рассказа, а не нажатия', async () => {
  let t = new Date('2026-12-03T20:58:00Z'); // 23:58 МСК
  const drafts = [];
  const tg = { send: async () => {}, action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {} };
  const bot = createBot({
    tg, genreChoice: true, now: () => t, safetyCheck: async () => false,
    metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: async (story, o) => { drafts.push(o); return makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }); },
  });
  await bot.handleUpdate({ message: { chat, text: STORY } });
  t = new Date('2026-12-03T21:03:00Z');
  const id = bot.sessions.get(chat.id).genreAsk.token;
  await bot.handleUpdate({ callback_query: { id: 'q', data: `genre:comedy:${id}`, message: { chat } } });
  assert.equal(drafts[0].date, bot.sessions.get(chat.id).episode.date);
  assert.notEqual(drafts[0].date, undefined);
  const { todayIso } = await import('../engine/episode.js');
  assert.equal(drafts[0].date, todayIso(new Date('2026-12-03T20:58:00Z')));
});

test('бот: вопрос не отправился — предел не держится', async () => {
  const admission = makeAdmission({ perDay: 1 });
  let fail = true;
  const sent = [];
  const tg = {
    send: async (c, text) => { if (fail && /Как покажем день/.test(text)) throw new Error('telegram'); sent.push(text); },
    action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {},
  };
  const bot = createBot({ tg, admission, genreChoice: true, safetyCheck: async () => false, metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} } });
  await bot.handleUpdate({ message: { chat, text: STORY } }).catch(() => {}); // сбой отправки бот сам пишет в журнал
  assert.equal(bot.sessions.get(chat.id).genreAsk, null);
  assert.equal(bot.sessions.get(chat.id).stage, 'idle');
  fail = false;
  await bot.handleUpdate({ message: { chat, text: CASES[1].story } });
  assert.ok(bot.sessions.get(chat.id).genreAsk, 'предел не израсходован: вопрос задан');
});

test('бот: флаг модели в «Комедии дня» и «Трейлере обычного дня» — обычная подача: без жанровой подписи и без призыва', async () => {
  const flagged = async (story, o) => ({ ...(await makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() })), modelConcern: true });
  for (const i of [0, 1]) {
    const b = setup({ draft: flagged });
    await b.say(STORY);
    await b.press(b.buttons()[i].callback_data);
    await b.play();
    assert.equal(b.renders.length, 1);
    assert.ok(!Object.values(GENRES).some((g) => g.label === b.renders[0].genre), 'без жанровой подписи');
    assert.equal(b.renders[0].cta, false, 'без крупного призыва');
    assert.ok(b.renders[0].watermark, 'метка в углу остаётся');
  }
});

test('бот: без флага — жанровая подпись и призыв на месте', async () => {
  const b = setup();
  await b.say(STORY);
  await b.press(b.buttons()[1].callback_data);
  await b.play();
  assert.equal(b.renders.length, 1);
  assert.equal(b.renders[0].genre, 'Комедия дня');
  assert.equal(b.renders[0].cta, true);
});

test('бот: локальный concern (без флага модели) — ролик без призыва', async () => {
  const b = setup();
  await b.say('Утром я пила чай. Днём я мыла посуду. Отравлюсь шавермой.');
  assert.equal(b.asks().length, 1, 'бытовой рассказ — вопрос');
  await b.say('и хватит'); // тревожное продолжение — concern, вопроса нет (как в tests/decision-16-11.test.js)
  assert.equal(b.asks().length, 1);
  await b.play();
  assert.equal(b.renders.length, 1);
  assert.equal(b.renders[0].cta, false);
  assert.ok(b.renders[0].watermark, 'метка в углу остаётся');
});

test('бот: правка с concern после жанрового черновика — ролик без жанровой подписи и без призыва', async () => {
  const b = setup();
  await b.say(STORY);
  await b.press(b.buttons()[1].callback_data);
  await b.say('+ Брат — хочу его ударить'); // правка уровня concern: в титры не идёт, но остаётся в рассказе
  await b.play();
  assert.equal(b.renders.length, 1);
  assert.equal(b.renders[0].genre, MOODS[b.renders[0].mood].genre, 'подпись плёнки вместо жанра');
  assert.equal(b.bot.sessions.get(chat.id).episode.genre, b.renders[0].genre, 'карточка черновика совпадает с роликом');
  assert.equal(b.renders[0].cta, false);
});

test('монтажная: тяжёлый рассказ — без призыва, спокойный — с призывом', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'titry-genre-app-'));
  const calls = [];
  const server = createApp({ dataDir, safetyCheck: async () => false, render: async (ep, o) => { calls.push(o); return { seconds: 1, outPath: o.outPath }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = (p, body) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const heavy = 'Утром я пила чай. Днём я мыла посуду. Отравлюсь шавермой.\nи хватит';
    for (const [story, cta] of [[STORY, true], [heavy, false]]) {
      const d = await makeDraft(story, { provider: 'claude', client: fakeModelClient() });
      const res = await post('/api/render', { episode: d.episode, story, watermark: true });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(calls.at(-1).cta, cta, story);
    }
  } finally { server.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
});

test('бот: тревожное сообщение во время сборки — ролик с призывом не уходит; повторный ▶ — без призыва', async () => {
  const sent = [];
  const renders = [];
  let videos = 0;
  let release;
  const tg = {
    send: async (c, text) => { sent.push(String(text)); }, action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''),
    sendVideo: async (c, file, extra, { ready } = {}) => { if (!ready || await ready()) videos++; },
  };
  const bot = createBot({
    tg, genreChoice: true, safetyCheck: async () => false, metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    draft: (story, o) => makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }),
    render: async (e, o) => { renders.push({ genre: e.genre, cta: o.cta }); if (renders.length === 1) await new Promise((r) => { release = r; }); return { seconds: 1, duration: 24, outPath: o.outPath }; },
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } });
  const press = (data) => bot.handleUpdate({ callback_query: { id: 'q', data, message: { chat } } });
  await say('Утром я пила чай. Днём я мыла посуду. Отравлюсь шавермой.');
  await press(`genre:comedy:${bot.sessions.get(chat.id).genreAsk.token}`);
  const playing = press(`play:${bot.sessions.get(chat.id).draftToken}`);
  while (!release) await new Promise((r) => setImmediate(r));
  assert.equal(renders[0].cta, true);
  await say('и хватит'); // тревожное продолжение во время сборки
  release();
  await playing;
  assert.equal(videos, 0, 'ролик с призывом не ушёл');
  assert.ok(sent.some((t) => t.startsWith('Ролик не отправлен')), 'короткая реплика');
  assert.ok(sent.some((t) => HELP.test(t)), 'блок помощи');
  assert.ok(!sent.some((t) => /не получилось/i.test(t)), 'без «не получилось»');
  assert.equal(sent.filter((t) => t.startsWith('Ролик не отправлен')).length, 1);
  await press(`play:${bot.sessions.get(chat.id).draftToken}`);
  assert.equal(renders.length, 2);
  assert.equal(renders[1].cta, false, 'повторный ▶ — без призыва');
  assert.notEqual(renders[1].genre, 'Комедия дня', 'и без жанровой подписи');
  assert.equal(videos, 1);
});

test('бот: тревога во время сборки при сбое проверки модели — «не получилось», повторный ▶ без призыва', async () => {
  const sent = [];
  const renders = [];
  let videos = 0;
  let release;
  let checks = 0;
  const tg = {
    send: async (c, text) => { sent.push(String(text)); }, action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''),
    sendVideo: async (c, file, extra, { ready } = {}) => { if (!ready || await ready()) videos++; },
  };
  const bot = createBot({
    tg, genreChoice: true, checkRetryMs: 0, metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
    // первая проверка (перед рендером) — разрешение, проверка сообщения окна — сбой, дальше — разрешение
    safetyCheck: async () => { checks++; if (checks === 2 || checks === 3) throw Object.assign(new Error('сбой'), { code: 'incomplete_response' }); return false; },
    draft: (story, o) => makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }),
    render: async (e, o) => { renders.push({ cta: o.cta }); if (renders.length === 1) await new Promise((r) => { release = r; }); return { seconds: 1, duration: 24, outPath: o.outPath }; },
  });
  const say = (text) => bot.handleUpdate({ message: { chat, text } });
  const press = (data) => bot.handleUpdate({ callback_query: { id: 'q', data, message: { chat } } });
  await say('Утром я пила чай. Днём я мыла посуду. Отравлюсь шавермой.');
  await press(`genre:trailer:${bot.sessions.get(chat.id).genreAsk.token}`);
  const playing = press(`play:${bot.sessions.get(chat.id).draftToken}`);
  while (!release) await new Promise((r) => setImmediate(r));
  await say('и хватит');
  release();
  await playing;
  assert.equal(videos, 0);
  assert.ok(!sent.some((t) => t.startsWith('Ролик не отправлен')), 'при «неизвестно» — прежний ответ, без второй реплики');
  await press(`play:${bot.sessions.get(chat.id).draftToken}`);
  assert.equal(renders.at(-1).cta, false, 'повторный ▶ — без призыва');
});

for (const helpFails of [false, true]) {
  test(`бот: при удержании сначала блок помощи, потом реплика${helpFails ? ' (отправка помощи не удалась — реплика всё равно)' : ''}`, async () => {
    const order = [];
    let release;
    const tg = {
      send: async (c, text) => {
        const t = String(text);
        if (HELP.test(t) && !t.startsWith('Как покажем')) {
          await new Promise((r) => setTimeout(r, 30)); // помощь отправляется дольше
          if (helpFails) throw new Error('telegram');
          order.push('help');
        } else if (t.startsWith('Ролик не отправлен')) order.push('held');
      },
      action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''),
      sendVideo: async (c, file, extra, { ready } = {}) => { if (ready) await ready(); },
    };
    const bot = createBot({
      tg, genreChoice: true, safetyCheck: async () => false, metrics: { hash: () => 'x', log: async () => {}, forget: async () => {} },
      draft: (story, o) => makeDraft(story, { ...o, provider: 'claude', client: fakeModelClient() }),
      render: async (e, o) => { if (!release) await new Promise((r) => { release = r; }); return { seconds: 1, duration: 24, outPath: o.outPath }; },
    });
    const say = (text) => bot.handleUpdate({ message: { chat, text } });
    const press = (data) => bot.handleUpdate({ callback_query: { id: 'q', data, message: { chat } } });
    await say('Утром я пила чай. Днём я мыла посуду. Отравлюсь шавермой.');
    await press(`genre:comedy:${bot.sessions.get(chat.id).genreAsk.token}`);
    const playing = press(`play:${bot.sessions.get(chat.id).draftToken}`);
    while (!release) await new Promise((r) => setImmediate(r));
    const msg = say('и хватит');
    release();
    await Promise.all([playing, msg]);
    assert.deepEqual(order, helpFails ? ['held'] : ['help', 'held']);
  });
}

// QA PR 52: номер рассказа после /delete и истечения сессии начинается заново — у кнопки жанра свой токен вопроса.
for (const how of ['/delete', 'истечение сессии']) {
  test(`QA PR 52: старая кнопка жанра после ${how} не трогает новый рассказ`, async () => {
    const b = setup();
    const first = 'Утром я поливал цветы.';
    const second = 'Вечером я разбирал книги.';
    await b.say(first);
    const old = b.buttons().map((x) => x.callback_data);
    assert.ok(old.every((d) => Buffer.byteLength(d) <= 64), 'callback_data в пределах 64 байт');
    if (how === '/delete') await b.say('/delete');
    else {
      b.bot.sessions.get(chat.id).touched = Date.now() - 4 * 60 * 60 * 1000;
      b.bot.sweep();
      assert.ok(!b.bot.sessions.has(chat.id), 'сессия удалена');
      await passConsent(b.bot.handleUpdate, chat, { sessions: () => b.bot.sessions });
    }
    await b.say(second);
    const ask = b.bot.sessions.get(chat.id).genreAsk;
    assert.ok(ask && ask.story === second);
    for (const d of old) await b.press(d);
    assert.equal(b.drafts.length, 0, 'старая кнопка модель не вызывает');
    assert.equal(b.bot.sessions.get(chat.id).genreAsk, ask, 'действующий вопрос не тронут');
    await b.press(b.buttons()[1].callback_data);
    assert.equal(b.drafts.length, 1, 'один черновик');
    assert.equal(b.drafts[0].story, second);
    assert.equal(b.drafts[0].genre, 'comedy');
  });
}

// Стык Н1 и Н2 (слияние PR 51 и 52): жанровый черновик с чужим именем — имени нет ни в строках, ни в названии, ни в жанре.
test('жанр + чужое имя: имя не попадает ни в строки, ни в название; жанр — из кнопки; роль из «моя подруга» сохраняется', async () => {
  const story = 'Утром я дала Яну чай. Днём моя подруга Тамила позвонила. Вечером я читала.';
  for (const code of CODES) {
    const client = { beta: { messages: { create: async () => ({ stop_reason: 'end_turn', model: 'fake', usage: {}, content: [{ type: 'text', text: JSON.stringify({
      title: 'Ян и Тамила', genre: 'Ян-кино', mood: 'quiet', grammatical_gender: 'f', safety_flag: false, names: ['Яну', 'Тамила'],
      rows: [r('Утром', 'дала Яну чай', 'Утром я дала Яну чай'), r('Тамила', 'позвонила', 'Днём моя подруга Тамила позвонила'), r('Вечером', 'читала', 'Вечером я читала')],
      post: NO_POST }) }] }) } } };
    const d = await makeDraft(story, { provider: 'claude', client, genre: code });
    const ep = d.episode;
    const shown = [ep.title, ep.genre, ...ep.rows.flatMap((x) => [x.role, x.value]), ep.post && ep.post.text].join(' ').toLowerCase();
    assert.doesNotMatch(shown, /(^|[^а-яё])(ян|яну|тамил)/, `${code}: имени нет на экране`);
    assert.equal(ep.genre, GENRES[code].label, `${code}: жанр из кнопки`);
    assert.ok(ep.rows.some((x) => /подруга/i.test(`${x.role} ${x.value}`)), `${code}: роль вместо имени`);
    assert.ok(!ep.rows.some((x) => x.source === 'Утром я дала Яну чай'), `${code}: строка с именем без роли убрана`);
  }
});

// Стык в боте (разбор слияния c54d6e4): кнопка жанра → строки ушли из-за имени → заготовка с жанром кнопки и подсказка про имена.
for (const flag of [false, true]) test(`стык в боте: жанр кнопкой, строки ушли из-за имени — заготовка и подсказка про имена (флаг модели: ${flag})`, async () => {
  const story = 'Утром моя подруга Тамила позвонила. Днём я разбирала полку с книгами. Вечером мы с Тамилой пили чай.';
  const sent = []; const logs = [];
  const tg = { send: async (c, text, extra) => { sent.push({ text, extra }); }, action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from(''), sendVideo: async () => {} };
  const client = { beta: { messages: { create: async () => ({ stop_reason: 'end_turn', model: 'fake', usage: {}, content: [{ type: 'text', text: JSON.stringify({
    title: 'Тамила', genre: 'Тамила-кино', mood: 'quiet', grammatical_gender: 'unknown', safety_flag: flag, names: ['Тамила'],
    rows: [r('Подруга', 'позвонила', 'моя подруга Тамила позвонила'), r('Вечером', 'мы с Тамилой пили чай', 'Вечером мы с Тамилой пили чай')], post: NO_POST }) }] }) } } };
  const bot = createBot({ tg, genreChoice: true, safetyCheck: async () => false, checkRetryMs: 0,
    metrics: { hash: () => 'x', log: async (id, e, d) => { logs.push({ e, d }); }, forget: async () => {} },
    draft: (text, o) => makeDraft(text, { ...o, provider: 'claude', client }), render: async () => { throw new Error('рендер не нужен'); } });
  const chat = { id: 5, type: 'private' };
  await bot.handleUpdate({ message: { chat, text: story } });
  const ask = sent.find((m) => JSON.stringify(m.extra?.reply_markup || '').includes('genre:'));
  assert.ok(ask, 'вопрос о жанре');
  const data = ask.extra.reply_markup.inline_keyboard.flat().find((b) => b.text === GENRES.trailer.label).callback_data;
  await bot.handleUpdate({ callback_query: { id: 'q', data, message: { chat } } });
  const s = bot.sessions.get(chat.id);
  assert.equal(s.stage, 'compose');
  assert.equal(s.skeleton.genre, flag ? MOODS.quiet.genre : GENRES.trailer.label, 'при флаге модели — без жанровой подачи');
  assert.equal(s.skeleton.title, 'Один день');
  assert.ok(sent.some((m) => m.text === TEXT.namesHint), 'подсказка про имена');
  assert.ok(!JSON.stringify(logs).includes('Тамил'), 'имени нет в метриках');
});

test('реплика удержания — уточнение Редактора 06.12: кнопка названа дословно, без срока и обещаний', () => {
  assert.equal(TEXT.heavyHeld, 'Ролик не отправлен. Если захочешь посмотреть новую версию с теми же строками, нажми «▶ Смотреть титры» ещё раз.');
  assert.doesNotMatch(TEXT.heavyHeld, /(?<![а-яё])(ждёт|никуда|час|минут|скоро|позже|обязательно|продолж|пауз)|\d/iu, 'без срока и обещаний');
});
