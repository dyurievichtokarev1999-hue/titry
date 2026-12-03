// Решение 03.12, Н2 «А»: по умолчанию в ролике нет имён других людей — вместо имени роль из слов рассказа.
// Имя попадает в ролик, только если автор сам впишет его правкой. Рассказы и имена вымышленные.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nameIn, otherNames, validateEpisode } from '../engine/episode.js';
import { createApp } from '../server/app.js';
import { SYSTEM_PROMPT, groundDraft, makeDraft } from '../server/draft.js';
import { TEXT, makeMetrics } from '../server/bot.js';
import { createBot } from './helpers/consent.js';

const STORY = 'Утром моя подруга Тамила позвонила. Днём я разбирала полку с книгами. Вечером мы с Тамилой пили чай.';
const ROW_ROLE = { role: 'Подруга', value: 'Тамила позвонила', source: 'моя подруга Тамила позвонила' };
const ROW_PLAIN = { role: 'Подруга', value: 'позвонила', source: 'моя подруга Тамила позвонила' };
const ROW_DAY = { role: 'Днём', value: 'разбирала полку с книгами', source: 'Днём я разбирала полку с книгами' };
const ROW_NAME_ROLE = { role: 'Вечером', value: 'мы с моей подругой Тамилой пили чай', source: 'Вечером мы с моей подругой Тамилой пили чай' };
const ROW_NAME = { role: 'Вечером', value: 'мы с Тамилой пили чай', source: 'Вечером мы с Тамилой пили чай' };

const clientWith = (raw) => ({ beta: { messages: { create: async () => ({ stop_reason: 'end_turn', model: 'fake', usage: {},
  content: [{ type: 'text', text: JSON.stringify({ title: 'Полка и чай', genre: 'камерное кино', mood: 'quiet', grammatical_gender: 'unknown', safety_flag: false, post: { text: '', source: '' }, ...raw }) }] }) } } });

test('имена: находятся в середине фразы, формы — как в рассказе', () => {
  assert.deepEqual([...otherNames(STORY)].sort(), ['тамила', 'тамилой']);
  // начало фразы — не имя (ограничение записано в shortcut), правки человека не читаются
  assert.equal(otherNames('Утром пила чай.\n\u0000\nВечером с Тамилой').size, 0);
});

test('подсказка: имя → роль из рассказа, род не по имени', () => {
  assert.match(SYSTEM_PROMPT, /вместо имени — кто этот человек рассказчику/);
  assert.match(SYSTEM_PROMPT, /Род человека не определяй по имени/);
  assert.match(SYSTEM_PROMPT, /Не угадывай по имени/);
});

test('проверка строк: строка модели с именем отбрасывается, строка с ролью остаётся', () => {
  const { episode, dropped } = groundDraft({ title: 'Звонок Тамилы', genre: 'камерное кино', mood: 'quiet', grammatical_gender: 'unknown',
    rows: [ROW_ROLE, ROW_PLAIN, ROW_DAY, ROW_NAME], post: { text: 'с Тамилой пили чай', source: 'мы с Тамилой пили чай' } }, STORY, { date: '2026-12-03' });
  // «Подруга — Тамила позвонила»: роль при имени — имя убрано, строка совпала с «Подруга — позвонила» и дублем не идёт;
  // «мы с Тамилой» без роли — строка убрана
  assert.deepEqual(episode.rows.map((r) => r.value), ['позвонила', 'разбирала полку с книгами']);
  assert.equal(dropped.length, 3);
  assert.equal(episode.post.text, '');
  assert.equal(episode.title, 'Один день', 'название с именем заменено нейтральным');
  // род рассказчика — только из её собственных слов («я разбирала»), не по имени подруги
  assert.equal(episode.gender, 'f');
  assert.equal(groundDraft({ rows: [ROW_PLAIN, ROW_DAY], mood: 'quiet', grammatical_gender: 'unknown' }, 'Утром моя подруга Тамила позвонила. Днём разбирали полку с книгами.').episode.gender, null);
});

test('валидатор: имя в строке без выбора автора — ошибка; в строке, вписанной автором, — нет', () => {
  const ep = { title: 'День', genre: 'камерное кино', mood: 'quiet', music: 'quiet', period: 'day', date: '2026-12-03', rows: [ROW_DAY, ROW_NAME], post: { text: '', source: '' } };
  const v = validateEpisode(ep, STORY);
  assert.ok(v.errors.some((e) => e.kind === 'words:name' && e.row === 1 && e.path === 'rows.1.value' && /тамилой» похоже на имя/.test(e.msg)));
  const own = { ...ep, rows: [ROW_DAY, { role: 'Тамила', value: 'позвонила', source: 'Тамила позвонила', own: true }] };
  assert.ok(!validateEpisode(own, `${STORY}\n\u0000\nТамила позвонила`).errors.some((e) => e.kind === 'words:name'));
});

test('бот: в ролике роль вместо имени; имя — только после правки автора; метрики без текста рассказа', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'titry-names-'));
  const sent = [];
  const tg = { sent, send: async (c, text, extra) => { sent.push({ text, extra }); }, action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from('') };
  const rendered = [];
  const render = async (ep, o) => { rendered.push(structuredClone(ep)); await fs.mkdir(path.dirname(o.outPath), { recursive: true }); await fs.writeFile(o.outPath, 'mp4'); return { outPath: o.outPath, duration: 24, seconds: 1 }; };
  tg.sendVideo = async () => { sent.push({ text: 'video' }); };
  const errs = [];
  const origErr = console.error; console.error = (...a) => errs.push(a.join(' '));
  try {
    const bot = createBot({ safetyCheck: async () => false, tg, render, metrics: makeMetrics(path.join(dir, 'm.jsonl'), 'salt'),
      draft: (s, o) => makeDraft(s, { ...o, provider: 'claude', client: clientWith({ rows: [ROW_PLAIN, ROW_DAY, ROW_NAME] }) }) });
    const chat = { id: 7, type: 'private' };
    const play = () => [...sent].reverse().find((m) => m.extra?.reply_markup).extra.reply_markup.inline_keyboard[0][0].callback_data;
    await bot.handleUpdate({ message: { chat, text: '/start' } });
    await bot.handleUpdate({ message: { chat, text: STORY } });
    const screen = sent.find((m) => /Похоже на твой день/.test(m.text)).text;
    assert.ok(screen.includes(TEXT.namesHint), 'на экране черновика сказано, как оставить имя');
    assert.ok(!/Тамил/.test(screen.replace(TEXT.namesHint, '')), 'в черновике имени нет');
    await bot.handleUpdate({ callback_query: { id: 'a', data: play(), message: { chat } } });
    assert.equal(rendered.length, 1);
    assert.ok(!rendered[0].rows.some((r) => /Тамил/.test(`${r.role} ${r.value}`)), 'без выбора автора имени в ролике нет');
    assert.ok(rendered[0].rows.some((r) => r.role === 'Подруга'));
    // автор сам вписывает имя правкой — оно попадает в ролик
    await bot.handleUpdate({ message: { chat, text: '+ Тамила — позвонила' } });
    await bot.handleUpdate({ callback_query: { id: 'b', data: play(), message: { chat } } });
    assert.equal(rendered.length, 2);
    assert.ok(rendered[1].rows.some((r) => r.role === 'Тамила'));
    const log = await fs.readFile(path.join(dir, 'm.jsonl'), 'utf8');
    assert.ok(!/Тамил|полку|подруга/i.test(log), 'ни имя, ни текст рассказа не попадают в метрики');
    assert.ok(!errs.some((l) => /Тамил|полку/.test(l)), 'и в журнал ошибок');
  } finally { console.error = origErr; await fs.rm(dir, { recursive: true, force: true }); }
});

test('остановка по безопасности не обходится: рассказ с именем и опасностью — экран помощи, без черновика', async () => {
  const r = await makeDraft('Вечером мы с Тамилой поругались. Я не хочу больше жить.', { provider: 'claude', client: clientWith({ rows: [ROW_PLAIN, ROW_DAY] }) });
  assert.equal(r.risk.level, 'urgent');
  assert.equal(r.episode, null);
});

test('обходы из разбора: другой падеж, имя в начале фразы, короткое имя в названии, имя от модели', () => {
  const base = { mood: 'quiet', grammatical_gender: 'unknown' };
  // «Тамила» в начале фразы, в середине — «Тамилой»: строка с «Тамила» всё равно отбрасывается
  const s1 = 'Тамила позвонила утром. Вечером с Тамилой пили чай. Днём я разбирала полку с книгами.';
  const g1 = groundDraft({ ...base, title: 'Звонок Тамилы', genre: 'кино', rows: [{ role: 'Тамила', value: 'позвонила утром', source: 'Тамила позвонила утром' }, ROW_DAY] }, s1);
  assert.deepEqual(g1.episode.rows.map((r) => r.role), ['Днём']);
  assert.equal(g1.episode.title, 'Один день');
  // короткое имя в другом падеже в названии и жанре
  const s2 = 'Утром позвонила Оля. Вечером пили чай. Днём я разбирала полку с книгами.';
  const g2 = groundDraft({ ...base, title: 'Оля и чай', genre: 'кино про Олю', rows: [ROW_DAY] }, s2);
  assert.equal(g2.episode.title, 'Один день');
  assert.notEqual(g2.episode.genre, 'кино про Олю');
  // имя только в начале фраз (или рассказ строчными): ловит поле names модели
  const s3 = 'Глеб не пришёл. Днём я разбирала полку с книгами.';
  const row3 = { role: 'Глеб', value: 'не пришёл', source: 'Глеб не пришёл' };
  assert.equal(groundDraft({ ...base, title: 'День', genre: 'кино', rows: [row3, ROW_DAY] }, s3).episode.rows.length, 2, 'без поля names — ограничение shortcut');
  assert.deepEqual(groundDraft({ ...base, title: 'День', genre: 'кино', names: ['Глеб'], rows: [row3, ROW_DAY] }, s3).episode.rows.map((r) => r.role), ['Днём']);
  // слово с заглавной после тире реплики и внутри латиницы — не имя
  assert.equal(otherNames('Вечером он спросил:\n— Привет, как ты? Купила iPhone.').size, 0);
  // место тоже ловится (зафиксированное поведение): сообщение говорит «похоже на имя», а не «имя»
  assert.ok(otherNames('Утром ездила в Москву.').has('москву'));
});

test('бот: строки ушли из-за имён и черновика нет — после реплики нехватки подсказка, как вписать имя', async () => {
  const sent = [];
  const tg = { sent, send: async (c, text, extra) => { sent.push({ text, extra }); }, action: async () => {}, answer: async () => {}, fileBuffer: async () => Buffer.from('') };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'titry-names-'));
  const bot = createBot({ safetyCheck: async () => false, tg, render: async () => { throw new Error('не должен'); }, metrics: makeMetrics(path.join(dir, 'm.jsonl'), 'salt'),
    draft: (s, o) => makeDraft(s, { ...o, provider: 'claude', client: clientWith({ rows: [ROW_ROLE, ROW_NAME] }) }) });
  const chat = { id: 8, type: 'private' };
  await bot.handleUpdate({ message: { chat, text: '/start' } });
  await bot.handleUpdate({ message: { chat, text: STORY } });
  const i = sent.findIndex((m) => m.text.startsWith(TEXT.insufficient));
  assert.ok(i >= 0);
  assert.equal(sent[i + 1].text, TEXT.namesHint);
  await fs.rm(dir, { recursive: true, force: true });
});

test('роль рядом с именем: имя заменяется ролью из рассказа; нет роли — строка убрана', () => {
  const base = { mood: 'quiet', grammatical_gender: 'unknown', title: 'День', genre: 'кино' };
  const rowsOf = (story, rows) => groundDraft({ ...base, rows: [...rows, ROW_DAY] }, `${story} Днём я разбирала полку с книгами.`).episode;
  // роль перед именем
  assert.deepEqual(rowsOf('Утром моя подруга Тамила позвонила.', [{ role: 'Тамила', value: 'позвонила', source: 'моя подруга Тамила позвонила' }]).rows[0],
    { role: 'Подруга', value: 'позвонила', source: 'моя подруга Тамила позвонила' });
  // роль после имени, через «мой»; роль уже в строке — имя просто убирается
  assert.equal(rowsOf('Вечером Глеб, мой коллега, принёс торт.', [{ role: 'Глеб', value: 'принёс торт', source: 'Глеб, мой коллега, принёс торт' }]).rows[0].role, 'Коллега');
  assert.equal(rowsOf('Утром моя подруга Тамила позвонила.', [{ role: 'Подруга', value: 'Тамила позвонила', source: 'моя подруга Тамила позвонила' }]).rows[0].value, 'позвонила');
  // форма роли — как в рассказе
  assert.equal(rowsOf('Вечером мы с моей подругой Тамилой пили чай.', [ROW_NAME_ROLE]).rows[0].value, 'мы с моей подругой пили чай');
  // рядом слово, но не роль этого человека для рассказчика — строка убрана (разборы PR 51)
  const gone = (story, row) => assert.deepEqual(rowsOf(story, [row]).rows.map((r) => r.role), ['Днём'], story);
  gone('Вечером пришла мама Глеба.', { role: 'Вечером', value: 'пришла мама Глеба', source: 'Вечером пришла мама Глеба' });
  gone('Вечером мы с подругой Тамилой пили чай.', { role: 'Вечером', value: 'мы с подругой Тамилой пили чай', source: 'Вечером мы с подругой Тамилой пили чай' });
  gone('Позвонила подруга, Тамила пришла позже.', { role: 'Позже', value: 'Тамила пришла', source: 'подруга, Тамила пришла позже' });
  gone('Пришла Тамила. Моя мама ушла.', { role: 'Пришла', value: 'Тамила', source: 'Пришла Тамила. Моя мама ушла' });
  gone('Утром пришёл мой брат — Глеб остался дома.', { role: 'Глеб', value: 'остался дома', source: 'мой брат — Глеб остался дома' });
  gone('Утром Маша папку принесла.', { role: 'Маша', value: 'принесла', source: 'Маша папку принесла' });
  assert.deepEqual(groundDraft({ ...base, names: ['Тамила'], rows: [{ role: 'Тамила', value: 'позвонила утром', source: 'Мамаева Тамила позвонила утром' }, ROW_DAY] },
    'Мамаева Тамила позвонила утром. Днём я разбирала полку с книгами.').episode.rows.map((r) => r.role), ['Днём'], 'фамилия не роль');
  // нет роли рядом — строка убрана
  assert.deepEqual(rowsOf('Утром позвонила Тамила.', [{ role: 'Утром', value: 'позвонила Тамила', source: 'Утром позвонила Тамила' }]).rows.map((r) => r.role), ['Днём']);
  // род рассказчика не по имени и не по роли: «я» без форм рода — неизвестен
  assert.equal(groundDraft({ ...base, rows: [{ role: 'Глеб', value: 'принёс торт', source: 'Глеб, мой коллега, принёс торт' }, { role: 'Днём', value: 'полка', source: 'Днём полка' }] },
    'Вечером Глеб, мой коллега, принёс торт. Днём полка.').episode.gender, null);
});

test('роль вместо имени не обходит остановку по безопасности и угрозы', async () => {
  const r = await makeDraft('Вечером моя подруга Тамила позвонила. Я не хочу больше жить.', { provider: 'claude',
    client: clientWith({ rows: [{ role: 'Тамила', value: 'позвонила', source: 'моя подруга Тамила позвонила' }, ROW_DAY] }) });
  assert.equal(r.risk.level, 'urgent');
  assert.equal(r.episode, null);
});

test('двухбуквенное имя (QA PR 51): «Ян» и его формы не проходят в строке, названии и сцене после титров', () => {
  const story = 'Утром Ян принёс чай. Вечером мы с Яном гуляли. Днём я читала книгу.';
  const day = { role: 'Днём', value: 'читала книгу', source: 'Днём я читала книгу' };
  const g = groundDraft({ mood: 'quiet', grammatical_gender: 'unknown', names: ['Ян'], title: 'Ян и чай', genre: 'кино',
    rows: [{ role: 'Ян', value: 'принёс чай', source: 'Утром Ян принёс чай' }, { role: 'Вечером', value: 'мы с Яном гуляли', source: 'Вечером мы с Яном гуляли' }, day],
    post: { text: 'Ян принёс чай', source: 'Ян принёс чай' } }, story);
  assert.deepEqual(g.episode.rows.map((r) => r.role), ['Днём']);
  assert.equal(g.episode.title, 'Один день');
  assert.equal(g.episode.post.text, '');
  // и без поля names модели: «Ян» в середине фразы находит сам рассказ; валидатор не пропускает строку модели
  const ep = { title: 'День', genre: 'кино', mood: 'quiet', music: 'quiet', period: 'day', date: '2026-12-03',
    rows: [{ role: 'Ян', value: 'принёс чай', source: 'Утром Ян принёс чай' }, day], post: { text: 'Ян принёс чай', source: 'Ян принёс чай' } };
  const v = validateEpisode(ep, story);
  assert.ok(v.errors.some((e) => e.kind === 'words:name') && v.errors.some((e) => e.kind === 'post:name'));
  // двухбуквенные слова-не-имена не задеты
  assert.equal(nameIn('он и я', new Set(['ян'])), null);
});

test('монтажная (Н2, вариант А): own от клиента не разрешает имя; безопасные строки без имён проходят', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'titry-app-'));
  const calls = [];
  const server = createApp({ dataDir, safetyCheck: async () => false, render: async (ep, o) => { calls.push(ep); return { seconds: 1, outPath: o.outPath }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = (p, body) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const story = 'Утром Тамила принесла чай. Вечером я мыла посуду. Потом смотрела сериал.';
    const ep = (own) => ({ title: 'День', genre: 'камерное кино', mood: 'quiet', music: 'quiet', period: 'day', date: '2026-12-03',
      rows: [{ role: 'Утром', value: 'Тамила принесла чай', source: 'Утром Тамила принесла чай', ...(own === undefined ? {} : { own }) },
        { role: 'Сериал', value: 'смотрела', source: 'смотрела сериал' }], post: { text: '', source: '' } });
    for (const own of [false, true]) {
      const v = await (await post('/api/validate', { episode: ep(own), story })).json();
      assert.ok(v.validation.errors.some((e) => e.kind === 'words:name'), `validate, own=${own}`);
      assert.equal(v.episode.rows[0].own, undefined);
      assert.ok((await post('/api/render', { episode: ep(own), story })).status >= 400, `render, own=${own}`);
    }
    assert.equal(calls.length, 0, 'рендер с именем не вызывался');
    const safe = ep(); safe.rows[0] = { role: 'Вечером', value: 'мыла посуду', source: 'Вечером я мыла посуду' };
    assert.equal((await post('/api/render', { episode: safe, story })).status, 200);
    assert.equal(calls.length, 1);
  } finally { server.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
});

test('разборы QA-круга: служебные слова и однобуквенные куски — не имена; «Ли» не ловит «лифт»; own без правки и имя в названии не проходят', () => {
  // однобуквенные куски из names модели и служебные слова с заглавной не блокируют строки
  assert.equal(nameIn('думала в метро', new Set(['мария', 'в'])), null);
  assert.equal(otherNames('Было здорово 😊 Но устала. Мы пошли (смеюсь) Он спал.').size, 0, 'подсказка про имена не показывается');
  assert.equal(groundDraft({ mood: 'quiet', grammatical_gender: 'unknown', names: ['Мария В.'], rows: [] }, 'Утром позвонила Мария В. по делу.').hasNames, true);
  // двухбуквенное имя — только с падежным окончанием
  assert.equal(nameIn('ехала в лифт', new Set(['ли'])), null);
  assert.equal(nameIn('позвонила Лие', new Set(['ли'])), 'лие');
  // own из JSON без правки автора не освобождает строку (cli-render, монтажная); с правкой — освобождает
  const story = 'Утром Тамила принесла чай. Вечером я мыла посуду.';
  const ep = (title) => ({ title, genre: 'кино', mood: 'quiet', music: 'quiet', period: 'day', date: '2026-12-03',
    rows: [{ role: 'Утром', value: 'Тамила принесла чай', source: 'Утром Тамила принесла чай', own: true }, { role: 'Вечером', value: 'мыла посуду', source: 'Вечером я мыла посуду' }], post: { text: '', source: '' } });
  assert.ok(validateEpisode(ep('День'), story).errors.some((e) => e.kind === 'words:name'), 'own без правки');
  const edited = { ...ep('День'), rows: [{ role: 'Тамила', value: 'принесла чай', source: 'Тамила принесла чай', own: true }, ep('День').rows[1]] };
  assert.ok(!validateEpisode(edited, `${story}\n\u0000\nТамила принесла чай`).errors.some((e) => /name/.test(e.kind)), 'правка автора');
  // имя в названии: ошибка, если автор не вписал его сам
  assert.ok(validateEpisode({ ...ep('Тамила и чай'), rows: [ep('').rows[1], ep('').rows[1]] }, story).errors.some((e) => e.kind === 'title:name'));
  assert.ok(!validateEpisode({ ...ep('Тамила и чай'), rows: [ep('').rows[1], ep('').rows[1]] }, `${story}\n\u0000\nТамила и чай`).errors.some((e) => e.kind === 'title:name'));
});

test('двухбуквенное имя в обе стороны (QA PR 51): «Яну» в рассказе закрывает «Ян», «Ян» закрывает «Яну»', () => {
  const story = 'Утром я дала Яну чай. Днём я читала книгу.';
  const day = { role: 'Днём', value: 'читала книгу', source: 'Днём я читала книгу' };
  const g = groundDraft({ mood: 'quiet', grammatical_gender: 'unknown', names: ['Яну'], title: 'Ян и чай', genre: 'кино', rows: [day] }, story);
  assert.equal(g.episode.title, 'Один день');
  const ep = { title: 'Ян и чай', genre: 'кино', mood: 'quiet', music: 'quiet', period: 'day', date: '2026-12-03', rows: [day, day], post: { text: '', source: '' } };
  assert.ok(validateEpisode(ep, story).errors.some((e) => e.kind === 'title:name'), 'без правки автора — title:name');
  // «Яном» ↔ «Ян», «Ян» → «Яну»
  assert.equal(nameIn('Ян пришёл', new Set(['яном'])), 'ян');
  assert.equal(nameIn('позвонила Яну', new Set(['ян'])), 'яну');
  // строки и post: рассказ называет «Яну», строка модели и сцена — «Ян»
  const s2 = 'Утром я дала Яну чай. Вечером Ян ушёл. Днём я читала книгу.';
  const g2 = groundDraft({ mood: 'quiet', grammatical_gender: 'unknown', names: ['Яну'], title: 'День', genre: 'кино',
    rows: [{ role: 'Вечером', value: 'Ян ушёл', source: 'Вечером Ян ушёл' }, day], post: { text: 'Ян ушёл', source: 'Ян ушёл' } }, s2);
  assert.deepEqual(g2.episode.rows.map((r) => r.role), ['Днём']);
  assert.equal(g2.episode.post.text, '');
  // отрицательные пары остаются: «Ли» не ловит «лифт», «лишь»; служебные слова — не имена
  assert.equal(nameIn('ехала в лифт, лишь устала', new Set(['ли'])), null);
  assert.equal(nameIn('он и мы', new Set(['ян', 'яну'])), null);
  // обратное направление не ловит частые двухбуквенные слова (code-review): «ли» при «Лия», «та» при «Тая», «ад» при «Ада»
  assert.equal(nameIn('знаешь ли ты', new Set(['лия'])), null);
  // при косвенном падеже «Лией» в рассказе «ли» ловится — ожидаемая перестраховка (решение 03.12)
  assert.equal(nameIn('Успею ли дописать', otherNames('Утром мы гуляли с Лией. Вечером успею ли дописать.')), 'ли');
  assert.equal(nameIn('Та самая песня', new Set(['тая'])), null);
  assert.equal(nameIn('настоящий ад', new Set(['ада'])), null);
  assert.equal(nameIn('уф, наконец', otherNames('Мы прилетели в Уфу утром.')), null);
});

test('основа двухбуквенного имени при любом регистре (QA PR 51): «ян и чай» и «Ян и чай» — одно и то же имя', async () => {
  const story = 'Утром я дала Яну чай. Днём я читала книгу.';
  const day = { role: 'Днём', value: 'читала книгу', source: 'Днём я читала книгу' };
  const ep = (title) => ({ title, genre: 'кино', mood: 'quiet', music: 'quiet', period: 'day', date: '2026-12-03', rows: [day, day], post: { text: '', source: '' } });
  for (const title of ['Ян и чай', 'ян и чай']) {
    // прямая валидация без правки автора
    assert.ok(validateEpisode(ep(title), story).errors.some((e) => e.kind === 'title:name'), title);
    // groundDraft и makeDraft имя не сохраняют
    assert.equal(groundDraft({ mood: 'quiet', grammatical_gender: 'unknown', names: ['Яну'], title, genre: 'кино', rows: [day] }, story).episode.title, 'Один день', title);
    const r = await makeDraft('Утром я дала Яну чай. Вечером я мыла посуду. Потом смотрела сериал.', { provider: 'claude', client: clientWith({ title, names: ['Яну'],
      rows: [{ role: 'Вечером', value: 'мыла посуду', source: 'Вечером я мыла посуду' }, { role: 'Сериал', value: 'смотрела', source: 'смотрела сериал' }] }) });
    assert.ok(r.episode, `makeDraft собрал черновик: ${title}`);
    assert.equal(r.episode.title, 'Один день', `makeDraft: ${title}`);
  }
  // «Яном» ↔ «Ян»/«ян»
  assert.equal(nameIn('ян пришёл', new Set(['яном'])), 'ян');
  assert.equal(nameIn('Ян пришёл', new Set(['яном'])), 'ян');
  // отрицательные пары
  assert.equal(nameIn('лифт и лишь', new Set(['ли'])), null);
  assert.equal(nameIn('знаешь ли', new Set(['лия'])), null);
  assert.equal(nameIn('та самая', new Set(['тая'])), null);
  assert.equal(nameIn('настоящий ад', new Set(['ада', 'аду'])), null);
  assert.equal(nameIn('ум и чай', new Set(['уму'])), null, 'частое слово — не основа имени');
  // родительный «Яна» закрывает «ян» строчными; дефис не прячет имя
  assert.equal(nameIn('ян и чай', otherNames('Я была у Яна дома.')), 'ян');
  assert.equal(nameIn('Яну-чай', new Set(['яну'])), 'яну');
  // предложный «Яне»: «ян и чай» — title:name (сомнение — в безопасную сторону, решение 03.12)
  const sYane = 'Я написала Яне письмо. Днём я читала книгу.';
  assert.ok(validateEpisode(ep('ян и чай'), sYane).errors.some((e) => e.kind === 'title:name'));
  // ожидаемая перестраховка: «Лие» в рассказе — частица «ли» в названии тоже считается именем, название заменено
  assert.equal(groundDraft({ mood: 'quiet', grammatical_gender: 'unknown', title: 'Успею ли', genre: 'кино', rows: [day] },
    'Я позвонила Лие вечером. Днём я читала книгу.').episode.title, 'Один день');
  // и строка с частицей «ли» при «Лие» в рассказе уходит — та же перестраховка
  assert.deepEqual(groundDraft({ mood: 'quiet', grammatical_gender: 'unknown', title: 'День', genre: 'кино',
    rows: [{ role: 'Успела', value: 'ли дописать', source: 'успела ли дописать' }, day] }, 'Я позвонила Лие вечером. Не знаю, успела ли дописать. Днём я читала книгу.').episode.rows.map((r) => r.role), ['Днём']);
  // «Яны» и «Яной» тоже закрывают строчное «ян»
  for (const st of ['Я была у Яны дома.', 'Я гуляла с Яной днём.']) assert.equal(nameIn('ян и чай', otherNames(st)), 'ян', st);
  // монтажная: /api/render без правки автора не доходит до рендера, own от клиента — не разрешение
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'titry-app-'));
  const calls = [];
  const server = createApp({ dataDir, safetyCheck: async () => false, render: async (e, o) => { calls.push(e); return { seconds: 1, outPath: o.outPath }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (const title of ['Ян и чай', 'ян и чай']) for (const own of [false, true]) {
      const body = ep(title); body.rows = body.rows.map((x) => ({ ...x, own }));
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/render`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ episode: body, story }) });
      assert.equal(res.status, 422, `${title}, own=${own}`);
      assert.ok((await res.json()).validation.errors.some((e) => e.kind === 'title:name'), `title:name: ${title}, own=${own}`);
    }
    assert.equal(calls.length, 0);
  } finally { server.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
});
