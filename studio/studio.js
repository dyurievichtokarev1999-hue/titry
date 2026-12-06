import { MOODS, TRACKS, blankEpisode, todayIso, validateEpisode, episodeToText, sanitizeEpisode } from '/engine/episode.js';
import { drawFrame, timeline, DEFAULT_DURATION, DEFAULT_MARK } from '/engine/draw.js';

const $ = (id) => document.getElementById(id);
const state = {
  episode: blankEpisode(),
  watermark: DEFAULT_MARK, // метка из /api/config (TITRY_BOT_HANDLE)
  draft: null,          // эпизод в момент получения черновика: для подсчёта правок
  provider: null,
  feedback: null,
  t: 0, playing: false, last: 0,
  drafting: 0,          // поколение запроса черновика: поздний ответ прежнего запроса (или до выбора примера) не применяется
  screen: 0,            // поколение экрана результата: ответ рендера/перепроверки, начатых до нехватки, не показывается
  insufficient: false,  // нехватка материала после исключения: рендер выключен до нового проверенного черновика
  pristine: false,      // только что открытая пустая форма: список проверок не показывается
};
const T = timeline(DEFAULT_DURATION);
const audio = new Audio();
audio.preload = 'auto';
audio.volume = 0.7;

// ── Поля формы ───────────────────────────────────────────────────────────────
$('date').value = todayIso();
for (const m of Object.values(MOODS)) {
  const b = document.createElement('button');
  b.type = 'button'; b.dataset.mood = m.id; // кнопка-переключатель (aria-pressed), как в «Отклике»
  b.innerHTML = `<span class="sw" style="background:${m.accent}"></span>`;
  b.append(m.film);
  b.addEventListener('click', () => { state.episode.mood = m.id; syncChips(); changed(); });
  $('moods').append(b);
}
for (const t of Object.values(TRACKS)) {
  const o = document.createElement('option');
  o.value = t.id; o.textContent = t.file ? t.title : 'тишина (без музыки)';
  $('music').append(o);
}

function syncChips() {
  for (const b of $('moods').children) b.setAttribute('aria-pressed', String(b.dataset.mood === state.episode.mood));
}

function fillForm(ep) {
  $('title').value = ep.title; $('genre').value = ep.genre; $('music').value = ep.music;
  $('lead').value = ep.lead; $('gender').value = ep.gender || '';
  $('postText').value = ep.post.text; $('postSource').value = ep.post.source;
  $('date').value = ep.date; $('period').value = ep.period;
  renderRows(); syncChips();
}

function readForm() {
  const ep = state.episode;
  ep.title = $('title').value; ep.genre = $('genre').value; ep.music = $('music').value;
  ep.lead = $('lead').value || 'ты'; ep.gender = $('gender').value || null;
  ep.post = { text: $('postText').value, source: $('postSource').value };
  ep.date = $('date').value || todayIso(); ep.period = $('period').value;
  ep.rows = [...$('rows').children].map((line) => ({
    role: line.querySelector('[data-k=role]').value,
    value: line.querySelector('[data-k=value]').value,
    source: line.querySelector('[data-k=source]').value,
  }));
}

function renderRows() {
  const box = $('rows');
  box.textContent = '';
  state.episode.rows.forEach((r, i) => {
    const line = document.createElement('div');
    line.className = 'rowline';
    for (const [k, ph] of [['role', 'Друг'], ['value', 'позвонил поговорить'], ['source', 'друг позвонил поговорить']]) {
      const inp = document.createElement('input');
      inp.dataset.k = k; inp.placeholder = ph; inp.value = r[k] || '';
      inp.setAttribute('aria-label', `Строка ${i + 1}: ${k === 'role' ? 'роль' : k === 'value' ? 'значение' : 'цитата'}`);
      inp.addEventListener('input', changed);
      line.append(inp);
    }
    const tools = document.createElement('div');
    tools.className = 'tools';
    const mk = (label, title, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.title = title; b.setAttribute('aria-label', title); b.addEventListener('click', fn); tools.append(b); };
    mk('↑', 'Выше', () => { readForm(); if (i > 0) { const a = state.episode.rows; [a[i - 1], a[i]] = [a[i], a[i - 1]]; renderRows(); changed(); } });
    mk('↓', 'Ниже', () => { readForm(); const a = state.episode.rows; if (i < a.length - 1) { [a[i + 1], a[i]] = [a[i], a[i + 1]]; renderRows(); changed(); } });
    mk('×', 'Убрать строку', () => { readForm(); state.episode.rows.splice(i, 1); renderRows(); changed(); });
    line.append(tools);
    box.append(line);
  });
}

$('addRow').addEventListener('click', () => { readForm(); state.episode.rows.push({ role: '', value: '', source: '' }); renderRows(); changed(); });
for (const id of ['title', 'genre', 'music', 'lead', 'gender', 'postText', 'postSource', 'date', 'period', 'story']) {
  $(id).addEventListener('input', changed);
}

// ── Проверки ─────────────────────────────────────────────────────────────────
function showChecks() {
  const story = $('story').value.trim();
  const v = validateEpisode(state.episode, story);
  const ul = $('checks');
  ul.textContent = '';
  // Нехватка или только что открытая пустая форма: не список «допишите» — проверять нечего, рендер выключен.
  if (state.insufficient || state.pristine) { $('renderBtn').disabled = true; return v; }
  const add = (cls, msg) => { const li = document.createElement('li'); li.className = cls; li.textContent = msg; ul.append(li); };
  v.errors.forEach((e) => add('error', e.msg));
  v.warnings.forEach((w) => add('warning', w.msg));
  if (!v.errors.length && !v.warnings.length) add('ok', 'Всё в порядке: каждая строка опирается на рассказ.');
  document.querySelectorAll('.rowline input').forEach((inp) => { inp.classList.remove('err', 'warn'); inp.removeAttribute('aria-invalid'); inp.removeAttribute('aria-describedby'); });
  // Ошибку видно не только цветом рамки: поле помечено aria-invalid и связано с текстом проверки в списке.
  [...v.errors.map((x) => [x, 'err']), ...v.warnings.map((x) => [x, 'warn'])].forEach((item, i) => {
    const m = /^rows\.(\d+)\.(\w+)$/.exec(item[0].path);
    const inp = m && $('rows').children[m[1]]?.querySelector(`[data-k=${m[2]}]`);
    if (!inp) return;
    inp.classList.add(item[1]);
    if (item[1] === 'err') inp.setAttribute('aria-invalid', 'true');
    const li = ul.children[i];
    if (li) { li.id = `check-${i}`; inp.setAttribute('aria-describedby', [inp.getAttribute('aria-describedby'), li.id].filter(Boolean).join(' ')); }
  });
  $('renderBtn').disabled = !v.ok || state.insufficient;
  return v;
}

function changed() {
  readForm();
  showChecks();
  $('textVersion').textContent = episodeToText(state.episode);
  if (!state.playing) draw();
  const track = TRACKS[state.episode.music];
  const src = track.file ? `/audio/${track.file}` : '';
  if (audio.dataset.src !== src) { audio.pause(); audio.dataset.src = src; if (src) audio.src = src; else audio.removeAttribute('src'); }
}

// ── Предпросмотр ─────────────────────────────────────────────────────────────
const canvas = $('preview');
const ctx = canvas.getContext('2d');
function draw() {
  drawFrame(ctx, canvas.width, canvas.height, state.episode, state.t, { duration: T.duration, still: $('still').checked, watermark: $('watermark').checked ? state.watermark : false });
  $('scrub').value = String(Math.round((state.t / T.duration) * 1000));
  const s = Math.floor(state.t);
  $('tc').textContent = `00:${String(s).padStart(2, '0')} / 00:${T.duration}`;
}
function tick(now) {
  if (!state.playing) return;
  state.t += (now - state.last) / 1000; state.last = now;
  if (state.t >= T.duration) { state.t = T.duration; stop(); }
  draw();
  if (state.playing) requestAnimationFrame(tick);
}
function stop() {
  state.playing = false; audio.pause(); $('play').textContent = state.t >= T.duration ? 'Ещё раз' : 'Смотреть';
}
$('play').addEventListener('click', () => {
  if (state.playing) return stop();
  if (state.t >= T.duration) state.t = 0;
  state.playing = true; state.last = performance.now();
  $('play').textContent = 'Пауза';
  if (audio.dataset.src) { audio.currentTime = Math.min(state.t, 31); audio.play().catch(() => {}); }
  requestAnimationFrame(tick);
});
$('scrub').addEventListener('input', () => {
  state.t = (Number($('scrub').value) / 1000) * T.duration;
  if (state.playing && audio.dataset.src) audio.currentTime = Math.min(state.t, 31);
  draw();
});
$('still').addEventListener('change', draw);
$('watermark').addEventListener('change', draw);

// ── Сервер ───────────────────────────────────────────────────────────────────
async function api(path, body) {
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Ошибка ${res.status}`), { data });
  return data;
}

api('/api/config').then((c) => {
  if (c.watermark) { state.watermark = c.watermark; $('watermarkText').textContent = c.watermark; draw(); }
  // textContent: имя модели приходит с сервера, разметка не нужна.
  $('provider').textContent = c.provider === 'claude' ? `черновики: Claude · ${c.model}` : 'черновики: заготовка без ИИ · ключ API не задан';
}).catch(() => { $('provider').textContent = 'сервер недоступен'; });

async function requestDraft() {
  const story = $('story').value.trim();
  if (!story) { $('draftNote').textContent = 'Вставьте рассказ участника.'; return; }
  const my = ++state.drafting;
  $('draftBtn').disabled = true; $('draftNote').textContent = 'Собираю черновик…';
  try {
    const r = await api('/api/draft', { story, date: $('date').value, period: $('period').value, tone: $('tone').value });
    if (my !== state.drafting) return; // пока ждали, выбран пример или запрошен новый черновик
    state.insufficient = false; // любой исход нового рассказа, кроме нехватки, возвращает обычный маршрут
    if (!r.episode) { if (r.help) showHelp(r.help); $('draftNote').textContent = 'Черновик остановлен фильтром безопасности.'; return; }
    state.episode = r.episode; state.draft = structuredClone(r.episode); state.provider = r.provider;
    fillForm(state.episode); changed();
    const dropped = r.dropped && r.dropped.length ? ` Отброшено строк без опоры на рассказ: ${r.dropped.length}.` : '';
    $('draftNote').textContent = (r.provider === 'claude' ? 'Черновик от Claude.' : 'Заготовка без ИИ: сократите значения до коротких фраз.') + dropped + (r.note ? ' ' + r.note : '');
    if (r.help) showHelp(r.help);
  } catch (e) {
    // Поздний ответ (в том числе «нехватка») не очищает уже выбранный пример. Но поздняя остановка по безопасности
    // всё равно показывает помощь: организатор должен знать, что прежний рассказ остановлен.
    if (my !== state.drafting) { if (e.data && e.data.kind === 'safety' && e.data.help) showHelp(e.data.help); return; }
    // Не нехватка (stop, технический ответ, ошибка) — флаг снимается, иначе кнопка перепроверки была бы мёртвой.
    if (!(e.data && e.data.kind === 'insufficient')) state.insufficient = false;
    // ИР-02: «проверка недоступна» — экран организатора целиком (тексты редактора повествования, PM-01).
    $('draftNote').textContent = stopText(e, 'Черновик остановлен фильтром безопасности.');
  } finally { if (my === state.drafting) $('draftBtn').disabled = false; }
}
$('draftBtn').addEventListener('click', requestDraft);

// Исходы без ролика: safety — карточка помощи; «неизвестно» при локальном concern (условие 3 решения 13.11 15:00) —
// короткий текст и контакты; сбой черновика или хранилища (503) — только технический текст, без помощи.
function stopText(e, safetyNote) {
  const d = e.data || {};
  if (d.kind === 'safety') { if (d.help) showHelp(d.help); return safetyNote; }
  if (d.unknown) { if (d.help) showHelp(d.help); return d.error; }
  if (d.unavailable) return `${d.error}. ${d.message} ${d.next}`;
  // ошибки сервера, которых нет в проверке на странице (имена из модельной проверки перед рендером)
  if (d.validation && d.validation.errors && d.validation.errors.length) return [d.error, ...d.validation.errors.map((x) => x.msg)].join(' ');
  // Нехватка материала после исключения опасных частей: реплика дословно; при concern сразу за ней — блок помощи.
  // Окно помощи модальное и закрывает экран, поэтому реплика стоит и в окне — сразу над тем же блоком помощи.
  if (d.kind === 'insufficient') { enterInsufficient(); if (d.help) showHelp(`${d.error}\n\n${d.help}`); return d.error; }
  return e.message;
}

// Нехватка материала (решение владельца по PR 11): прежний ролик не играет, блок результата, ссылка скачивания
// и кнопки повтора скрыты, черновик очищен, рендер выключен
// до нового проверенного черновика. Файлы на сервере не трогаются: их сохраняет и удаляет действующий маршрут.
function enterInsufficient() {
  state.insufficient = true;
  state.screen++;
  $('help').hidden = true; // помощь прежнего черновика не остаётся на экране
  state.provider = null; state.feedback = null;
  stop(); // предпросмотр и звук
  const video = $('video');
  video.pause();
  video.removeAttribute('src'); video.load();
  $('download').removeAttribute('href'); $('download').removeAttribute('download');
  $('result').hidden = true;
  $('renderNote').textContent = '';
  state.t = 0;
  state.episode = blankEpisode({ date: $('date').value || undefined, period: $('period').value || 'day' });
  state.draft = structuredClone(state.episode);
  fillForm(state.episode); changed();
  $('renderBtn').disabled = true;
}

function showHelp(text) { $('helpText').textContent = text; $('help').hidden = false; $('helpClose').focus(); }
$('helpClose').addEventListener('click', () => { $('help').hidden = true; });

let examplePick = 0; // только последний выбор примера меняет форму, селектор и статус
$('example').addEventListener('change', async () => {
  const id = $('example').value;
  const pick = ++examplePick;
  if (!id) return;
  let data;
  try {
    const res = await fetch(`/examples/${id}.json`);
    if (!res.ok) throw new Error(String(res.status));
    data = await res.json();
  } catch { if (pick !== examplePick) return; $('example').value = ''; $('draftNote').textContent = 'Пример не загрузился. Проверьте, что монтажная запущена, и выберите его ещё раз.'; return; }
  if (pick !== examplePick) return;
  $('story').value = data.story;
  state.drafting++; // ответ черновика, запрошенного до выбора примера, не применяется
  $('draftBtn').disabled = false;
  state.insufficient = false; // вымышленный пример со своим рассказом — обычный маршрут
  state.episode = sanitizeEpisode(data.episode); state.draft = structuredClone(state.episode); state.provider = 'example';
  state.t = T.titleHold - 0.5;
  fillForm(state.episode); changed();
  $('draftNote').textContent = 'Загружен вымышленный пример из прототипа.';
});

$('renderBtn').addEventListener('click', async () => {
  if (state.insufficient) return;
  const screen = state.screen;
  $('renderBtn').disabled = true; $('renderNote').textContent = 'Рендер… обычно 15–40 секунд.';
  try {
    const r = await api('/api/render', { episode: state.episode, story: $('story').value.trim() || undefined, participant: $('participant').value, preset: $('preset').value, watermark: $('watermark').checked, still: $('still').checked });
    if (screen !== state.screen) return; // пока шёл рендер, экран перешёл в нехватку
    $('video').src = r.video; $('download').href = r.video; $('download').download = r.video.split('/').pop();
    $('result').hidden = false;
    $('renderNote').textContent = `Готово за ${r.seconds.toFixed(0)} с. Отправьте файл участнику.`;
  } catch (e) {
    if (screen !== state.screen) return;
    $('renderNote').textContent = stopText(e, 'Ролик не собирается: сработал фильтр безопасности.');
  } finally { showChecks(); }
});

$('sentBtn').addEventListener('click', async () => {
  const video = $('video').getAttribute('src');
  if (!video) return;
  try {
    await api('/api/out/delete', { video });
    $('video').removeAttribute('src'); $('video').load();
    $('result').hidden = true;
    $('renderNote').textContent = 'Ролик удалён из монтажной.';
  } catch (e) { $('renderNote').textContent = e.message; }
});

for (const b of $('feedback').children) {
  b.addEventListener('click', () => {
    state.feedback = b.dataset.v;
    for (const x of $('feedback').children) x.setAttribute('aria-pressed', String(x === b));
    if (b.dataset.v === 'heavier') $('logNote').textContent = 'Предложите участнику остановиться, тихую версию или живую помощь. Не уговаривайте продолжать.';
  });
}

function countEdits(draft, ep) {
  if (!draft) return null;
  const a = draft.rows.map((r) => `${r.role}|${r.value}`);
  const b = ep.rows.map((r) => `${r.role}|${r.value}`);
  let changedRows = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) changedRows++;
  return { changedRows, titleChanged: draft.title !== ep.title, genreChanged: draft.genre !== ep.genre, moodChanged: draft.mood !== ep.mood };
}

$('logBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/log', {
      participant: $('participant').value, day: Number($('day').value), consent: $('consent').checked,
      episode: state.episode, provider: state.provider,
      feedback: {
        reaction: state.feedback, shared: $('shared').checked, edits: countEdits(state.draft, state.episode),
        requested: [...document.querySelectorAll('input[name=requested]:checked')].map((x) => x.value),
      },
    });
    $('logNote').textContent = `Сохранено: ${r.saved}`;
  } catch (e) { $('logNote').textContent = e.message; }
});

fillForm(state.episode);
// Только что открытая форма пустая: список проверок появится после первой правки, черновика или примера.
state.pristine = true;
try { changed(); } finally { state.pristine = false; }
