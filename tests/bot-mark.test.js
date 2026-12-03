// Метка ролика (решение Дмитрия 03.12, Н4 «А»): «@имя бота» в каждом кадре вместо «сделано в титрах»,
// крупный призыв — только в последней сцене. Имя задаёт TITRY_BOT_HANDLE; здесь только вымышленные имена.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { drawFrame, timeline, botMark, checkBotHandle, DEFAULT_MARK } from '../engine/draw.js';

// Контекст-заглушка: записывает весь текст кадра, остальные вызовы ничего не делают.
function fakeCtx(texts) {
  const stub = () => new Proxy(() => stub(), { get: (_, k) => (k === 'width' || k === 'height' ? 192 : k === 'data' ? new Uint8ClampedArray(192 * 192 * 4) : stub()) });
  return new Proxy({}, {
    get(o, k) {
      if (k in o) return o[k];
      if (k === 'fillText') return (t) => texts.push(String(t));
      if (k === 'measureText') return (t) => ({ width: String(t).length * 10 });
      return stub();
    },
    set(o, k, v) { o[k] = v; return true; },
  });
}
globalThis.OffscreenCanvas ??= class { constructor() { return { width: 192, height: 192, getContext: () => fakeCtx([]) }; } };

const ex = JSON.parse(await fs.readFile(new URL('../examples/day-quiet.json', import.meta.url), 'utf8'));
const textsAt = (t, watermark) => { const texts = []; drawFrame(fakeCtx(texts), 720, 1280, ex.episode, t, { watermark }); return texts; };
const T = timeline();
const lastFrame = T.duration - T.fadeOut - 0.1;

test('метка из настройки: «@имя» в каждом кадре, без перевода в заглавные', () => {
  const mark = botMark(checkBotHandle('Example_titry_bot'));
  assert.equal(mark, '@Example_titry_bot');
  for (const t of [1, 5, 12, 18, lastFrame]) assert.ok(textsAt(t, mark).includes(mark), `метка в кадре ${t} с`);
  assert.equal(botMark(checkBotHandle('@example_titry_bot')), '@example_titry_bot', '«@» в настройке допустим');
});

test('пустая настройка — прежняя подпись, призыв без «@»', () => {
  assert.equal(checkBotHandle(undefined), '');
  assert.equal(checkBotHandle('  '), '');
  assert.equal(botMark(''), DEFAULT_MARK);
  assert.ok(textsAt(5, DEFAULT_MARK).includes(DEFAULT_MARK.toUpperCase()));
  const last = textsAt(lastFrame, DEFAULT_MARK);
  assert.ok(last.includes('ТИТРЫ СВОЕГО ДНЯ'));
  assert.ok(!last.some((s) => s.includes('@')), 'без имени бота «@» в кадре нет');
});

test('призыв — только в последней сцене', () => {
  const mark = '@example_titry_bot';
  for (const t of [1, 5, 12, T.blackStart, T.postStart - 0.05]) {
    const texts = textsAt(t, mark);
    assert.ok(!texts.includes('ТИТРЫ СВОЕГО ДНЯ'), `нет призыва в ${t} с`);
    assert.equal(texts.filter((s) => s === mark).length, 1, `только метка в углу в ${t} с`);
  }
  const last = textsAt(lastFrame, mark);
  assert.ok(last.includes('ТИТРЫ СВОЕГО ДНЯ'));
  assert.equal(last.filter((s) => s === mark).length, 2, 'метка в углу и крупно в призыве');
  assert.ok(!textsAt(lastFrame, false).includes('ТИТРЫ СВОЕГО ДНЯ'), 'подпись выключена — призыва нет');
  const quiet = []; drawFrame(fakeCtx(quiet), 720, 1280, ex.episode, lastFrame, { watermark: mark, cta: false });
  assert.ok(!quiet.includes('ТИТРЫ СВОЕГО ДНЯ'), 'cta: false — призыва нет');
  assert.equal(quiet.filter((s) => s === mark).length, 1, 'cta: false — метка в углу остаётся');
  const year = []; drawFrame(fakeCtx(year), 720, 1280, { ...ex.episode, period: 'year' }, lastFrame, { watermark: mark });
  assert.ok(year.includes('ТИТРЫ СВОЕГО ГОДА'), 'ролик за год — призыв про год');
});

test('неверное имя — отказ с понятной ошибкой', () => {
  for (const bad of ['abc', '12345', '_titry_bot', 'a'.repeat(33), 'имя_бота', 'bad-name', 'bad name', '@@double_bot']) {
    assert.throws(() => checkBotHandle(bad), (e) => e.code === 'bot_handle' && /TITRY_BOT_HANDLE/.test(e.message), bad);
  }
});

test('монтажная не запускается с неверным TITRY_BOT_HANDLE', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../server/app.js', import.meta.url))], {
    env: { ...process.env, TITRY_BOT_HANDLE: 'bad-name', PORT: '0' }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /TITRY_BOT_HANDLE/);
});
