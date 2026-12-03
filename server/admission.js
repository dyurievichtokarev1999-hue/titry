// Допуск участников и пределы обращений к модели для закрытого теста G0 (особая зона, сливает Дмитрий).
// Решение Дмитрия 24.11, Б6, п. 2; план Критика реализации 20.11 (пункт 2), принят Claude 20.11.
// Список допущенных и пороги — только из окружения: в репозитории значений нет (примеры в .env.example вымышленные).
//  - TITRY_CLOSED_TEST=1 — закрытый режим: обрабатываются только чаты из TITRY_ALLOWED_CHATS (номера через запятую);
//    обязательны TITRY_STORIES_PER_DAY и TITRY_MODEL_CONCURRENCY. Пустая или неверная конфигурация — отказ старта.
//  - TITRY_STORIES_PER_DAY — рассказов (черновиков) на участника за скользящие 24 часа, не больше 1000;
//  - TITRY_MODEL_CONCURRENCY — одновременных обращений к модели на процесс (черновик, проверки, повторы), не больше 100;
//    TITRY_MODEL_WAIT_MS — сколько ждать свободного места (по умолчанию 30 с).
//  - TITRY_STORIES_TOTAL_PER_DAY — рассказов на весь тест за скользящие 24 часа, от 1 до 1000; в закрытом режиме по умолчанию
//    1000 (Н7, решение Claude 03.12: потолок общий, личная квота — отдельная, меньшая). Счётчик хранит только метки
//    времени (без номеров чатов и текстов) в файле makeAdmission({ file }) и не обнуляется перезапуском.
// Предел общий только внутри одного процесса бота: в G0 — один процесс (чек-лист G0 v4, Б-3).
// shortcut: личный учёт рассказов — в памяти процесса; перезапуск обнуляет личные пределы (для G0 допустимо, общий — нет).
// shortcut: повторный ▶ (проверка и рендер) предел рассказов не расходует — его ограничивают общий предел мест
// и месячный лимит в консоли Anthropic.

import fs from 'node:fs';
import { logError } from './errlog.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** take() не смог записать общий счётчик: рассказ не принят, но предел не исчерпан — участнику «попробуй позже». */
export const STORE_FAILED = Object.freeze({ storeFailed: true });
const bad = (what) => Object.assign(new Error(`admission: ${what}`), { code: 'admission_config' });
// Переполнение («9» × 309 → Infinity) и числа выше MAX_SAFE_INTEGER — ошибка, а не «нет предела» (QA PR 40 25230f9).
const positive = (v, name, max = Number.MAX_SAFE_INTEGER) => {
  const s = String(v ?? '').trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1 || n > max) throw bad(`${name} — целое число от 1 до ${max}`);
  return n;
};
// Потолки порогов — решение Дмитрия 03.12, Н7 «А»: не больше 1000 рассказов в сутки и 100 одновременных обращений к модели.
// Значение выше — опечатка в окружении, а не «почти без предела»: отказ старта.
export const MAX_STORIES_PER_DAY = 1000;
export const MAX_MODEL_CONCURRENCY = 100;

/** Конфигурация из окружения. null — открытый режим без пределов. В журнал ошибок — только код, без списка. */
export function admissionFromEnv(env = process.env) {
  const closed = env.TITRY_CLOSED_TEST === '1';
  const set = (name) => env[name] !== undefined && String(env[name]).trim() !== '';
  if (!closed) {
    if (set('TITRY_ALLOWED_CHATS')) throw bad('TITRY_ALLOWED_CHATS задан без TITRY_CLOSED_TEST=1');
    if (!set('TITRY_STORIES_PER_DAY') && !set('TITRY_MODEL_CONCURRENCY') && !set('TITRY_STORIES_TOTAL_PER_DAY')) return null;
  }
  let allowed = null;
  if (closed) {
    const ids = String(env.TITRY_ALLOWED_CHATS || '').split(',').map((x) => x.trim()).filter(Boolean);
    // Без ведущего нуля: «01001» никогда не совпадёт с номером из Telegram — участник молча не получил бы доступа.
    // Сверх MAX_SAFE_INTEGER — тоже: номер из Telegram (число) с такой строкой не совпадёт.
    if (!ids.length || ids.some((x) => !/^-?[1-9]\d*$/.test(x) || !Number.isSafeInteger(Number(x)))) throw bad('TITRY_ALLOWED_CHATS — номера чатов через запятую, без ведущих нулей');
    allowed = new Set(ids);
  }
  const perDay = closed || set('TITRY_STORIES_PER_DAY') ? positive(env.TITRY_STORIES_PER_DAY, 'TITRY_STORIES_PER_DAY', MAX_STORIES_PER_DAY) : Infinity;
  const totalPerDay = set('TITRY_STORIES_TOTAL_PER_DAY') ? positive(env.TITRY_STORIES_TOTAL_PER_DAY, 'TITRY_STORIES_TOTAL_PER_DAY', MAX_STORIES_PER_DAY)
    : closed ? MAX_STORIES_PER_DAY : Infinity;
  const concurrency = closed || set('TITRY_MODEL_CONCURRENCY') ? positive(env.TITRY_MODEL_CONCURRENCY, 'TITRY_MODEL_CONCURRENCY', MAX_MODEL_CONCURRENCY) : Infinity;
  // Ожидание места должно уместиться в бюджет проверки сообщения во время подготовки ролика (CHECK_BUDGET_MS).
  const waitMs = set('TITRY_MODEL_WAIT_MS') ? positive(env.TITRY_MODEL_WAIT_MS, 'TITRY_MODEL_WAIT_MS', 30000) : 30000;
  return { allowed, perDay, totalPerDay, concurrency, waitMs };
}

/** Метки общего счётчика из файла: нет файла — пусто; повреждён — ошибка (отказ старта, а не обнуление потолка). */
// shortcut: пропажа файла неотличима от первого запуска — общий потолок обнуляется (удалять файл — только владельцу).
function loadTotal(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
  let at;
  try { at = JSON.parse(raw); } catch { at = null; }
  if (!Array.isArray(at) || at.some((x) => !Number.isFinite(x))) throw bad('файл общего счётчика рассказов повреждён');
  return at.map((x) => ({ at: x }));
}

/** Допуск, предел на участника и общий предел обращений к модели по конфигурации admissionFromEnv. */
export function makeAdmission({ allowed = null, perDay = Infinity, totalPerDay = Infinity, concurrency = Infinity, waitMs = 30000 } = {}, { now = () => Date.now(), file = null } = {}) {
  const taken = new Map(); // номер чата → времена принятых рассказов за окно (только числа)
  let total = totalPerDay !== Infinity && file ? loadTotal(file) : []; // общий счётчик на весь тест (Н7)
  // Запись: временный файл и rename — после падения процесса остаётся прежний целый файл (без fsync: пустой файл после
  // отключения питания даёт отказ старта, а не обнуление). false — записать не удалось, код — в журнал.
  const save = () => {
    if (!file) return true;
    try { fs.writeFileSync(`${file}.tmp`, JSON.stringify(total.map((x) => x.at))); fs.renameSync(`${file}.tmp`, file); return true; } catch (e) {
      logError('admission', e);
      try { fs.rmSync(`${file}.tmp`, { force: true }); } catch { /* остаток tmp не мешает: следующая запись его перезапишет */ }
      return false;
    }
  };
  let active = 0;
  const waiting = [];
  const release = () => {
    const next = waiting.shift();
    if (next) { clearTimeout(next.timer); next.resolve(); } else active--;
  };
  return {
    allowed: (chatId) => !allowed || allowed.has(String(chatId)),
    /** Учесть рассказ участника: отметка для untake; false — предел за 24 часа исчерпан; STORE_FAILED — счётчик не записан. */
    take(chatId) {
      if (perDay === Infinity && totalPerDay === Infinity) return {};
      const t = now();
      const fresh = (x) => Math.abs(t - x.at) < DAY_MS; // метка из будущего (часы ушли вперёд) — не держит счётчик дольше суток
      total = total.filter(fresh);
      const list = perDay === Infinity ? null : (taken.get(chatId) || []).filter(fresh);
      if (list) taken.set(chatId, list);
      // Синхронно: две попытки на границе не могут обе пройти (один процесс, Б-3).
      if (total.length >= totalPerDay || (list && list.length >= perDay)) return false;
      const mark = { at: t };
      if (totalPerDay !== Infinity) {
        total.push(mark);
        // Не записали — рассказ не принимается: иначе перезапуск после сбоя диска молча снял бы часть потолка.
        if (!save()) { total.pop(); return STORE_FAILED; }
      }
      if (list) list.push(mark);
      return mark;
    },
    /** Вернуть ровно эту отметку: черновика не было (занятые места, сбой модели) — предел не расходуется. */
    untake(chatId, mark) {
      const list = taken.get(chatId); const i = list ? list.indexOf(mark) : -1; if (i >= 0) list.splice(i, 1);
      const j = total.indexOf(mark); if (j >= 0) { total.splice(j, 1); save(); }
    },
    /** Выполнить обращение к модели в пределах общего числа мест; место освобождается при любом исходе. */
    async run(fn) {
      if (concurrency !== Infinity) {
        if (active < concurrency) active++;
        else {
          await new Promise((resolve, reject) => {
            const w = { resolve };
            w.timer = setTimeout(() => {
              waiting.splice(waiting.indexOf(w), 1);
              reject(Object.assign(new Error('admission: нет свободного места'), { code: 'model_busy' }));
            }, waitMs);
            waiting.push(w);
          });
        }
      }
      try { return await fn(); } finally { if (concurrency !== Infinity) release(); }
    },
    sweep() { const t = now(); total = total.filter((x) => Math.abs(t - x.at) < DAY_MS); for (const [k, v] of taken) if (!v.some((x) => Math.abs(t - x.at) < DAY_MS)) taken.delete(k); },
  };
}
