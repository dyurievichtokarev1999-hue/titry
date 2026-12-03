// Темы C и T: детерминированный синтез, формат и громкость по заданию, манифест совпадает с файлами.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { THEMES, SR, FRAMES, SEED, POST_FROM, renderTheme, wav, sha256, measure, cueMap } from '../scripts/music-themes.js';
import { timeline } from '../engine/draw.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../assets/audio/themes.json', import.meta.url), 'utf8'));
let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }

for (const th of Object.values(THEMES)) {
  const m = manifest.themes[th.id];
  const mix = renderTheme(th.id).mix;

  test(`${th.code}: тот же seed — те же байты, что в файле и в манифесте`, () => {
    const bytes = wav(mix);
    assert.equal(manifest.seed, SEED);
    assert.equal(sha256(bytes), sha256(wav(renderTheme(th.id).mix)), 'повторный синтез');
    assert.equal(sha256(bytes), m.sha256, 'манифест');
    assert.equal(sha256(fs.readFileSync(new URL(`../${m.file}`, import.meta.url))), m.sha256, 'файл');
    assert.equal(bytes.length, m.bytes);
  });

  test(`${th.code}: 24,000 с, 48 кГц, 24 бит, стерео; цели громкости; последние 0,2 с — ноль`, () => {
    const x = m.measured;
    assert.deepEqual([x.frames, x.sampleRate, x.channels, x.bitsPerSample, x.durationSec], [FRAMES, SR, 2, 24, 24]);
    assert.ok(Math.abs(x.lufsI + 18) <= 1, `LUFS ${x.lufsI}`);
    assert.ok(x.truePeakDbtp <= -1.5 && x.mono.truePeakDbtp <= -1.5, `true peak ${x.truePeakDbtp}`);
    for (const ch of mix) {
      assert.ok(ch.every((v) => Math.abs(v) < 1), 'без клиппинга');
      assert.ok(ch.subarray(FRAMES - 0.2 * SR).every((v) => v === 0));
    }
  });

  test(`${th.code}: без post — те же звуки до ${POST_FROM} с и тишина после`, () => {
    const bare = wav(renderTheme(th.id, { post: false }).mix), full = wav(mix);
    const at = 44 + Math.round(POST_FROM * SR) * 6; // байт начала post в WAV
    assert.ok(bare.subarray(0, at).equals(full.subarray(0, at)));
    assert.ok(bare.subarray(at).every((b) => b === 0));
    assert.ok(full.subarray(at).some((b) => b !== 0), 'с post после 21,6 с что-то звучит');
  });

  test(`${th.code}: измерения манифеста повторяются через ffmpeg`, { skip: !ffmpeg && 'нет ffmpeg' }, () => {
    const x = measure(fileURLToPath(new URL(`../${m.file}`, import.meta.url)));
    assert.equal(x.frames, FRAMES);
    assert.ok(Math.abs(x.lufsI - m.measured.lufsI) < 0.05 && Math.abs(x.truePeakDbtp - m.measured.truePeakDbtp) < 0.05);
  });
}

test('T: обрыв в 19,5 с за 12 мс, пауза до знака — точный ноль', () => {
  const { mix } = renderTheme('trailer');
  for (const ch of mix) assert.ok(ch.subarray(Math.round(19.515 * SR), Math.round(20.7 * SR)).every((v) => v === 0));
});

test('cue-map в манифесте сверен с текущим таймлайном рендера', () => {
  const T = timeline(24);
  assert.deepEqual(manifest.cueMap, cueMap());
  assert.equal(manifest.cueMap.render.endSceneCenter, T.rollEnd);
  assert.equal(manifest.cueMap.render.postStart, T.postStart);
});
