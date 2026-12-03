// Темы C («Комедия дня») и T («Трейлер обычного дня»): собственный синтез по заданию
// Саунд-дизайнера GPT v1 и cue-map v2 от 03.12.2026. Только осцилляторы, огибающие и шум с seed — без семплов.
// Запуск: node scripts/music-themes.js [--stems папка] — пишет assets/audio/{comedy,trailer}.wav и themes.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { timeline } from '../engine/draw.js';

export const VERSION = '2.0.0';
export const SEED = 20261203;
export const SR = 48000;
export const FRAMES = SR * 24; // 1 152 000
// Опоры рендера (timeline v1, 24 с): знак «Конец сцены» и сцена после титров.
const T1 = timeline(24);
export const SIGN_AT = T1.rollEnd; // 17,8
export const POST_FROM = T1.postStart; // 20,6: с этой секунды звучат только ноты сцены после титров
const FADE = [22.8, 23.8]; // выходной спад, затем ноль до 24,0
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIO = path.join(ROOT, 'assets', 'audio');

const hz = (n) => 440 * 2 ** ((n - 69) / 12); // MIDI → Гц, A4 = 440
const N = { G2: 43, A2: 45, B2: 47, D3: 50, A3: 57, C4: 60, D4: 62, E4: 64, A4: 69, B4: 71, D5: 74, E5: 76, 'F#5': 78 };
const db = (x) => 10 ** (x / 20);
const TAU = 2 * Math.PI;
const tri = (ph) => (2 / Math.PI) * Math.asin(Math.sin(ph));

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Биквады RBJ: полоса (0 дБ в центре) и ФВЧ Баттерворта.
function biquad(kind, f, q) {
  const w = TAU * f / SR, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  const [b0, b1, b2] = kind === 'bp' ? [al, 0, -al] : [(1 + c) / 2, -(1 + c), (1 + c) / 2];
  const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return (x) => {
    const y = (b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  };
}
const bandpass = (lo, hi) => { const f = Math.sqrt(lo * hi); return biquad('bp', f, f / (hi - lo)); };
const lowpass1 = (f) => { const k = 1 - Math.exp(-TAU * f / SR); let y = 0; return (x) => (y += k * (x - y)); };

// ADSR в миллисекундах; gate — длительность удержания, с. Атака — поднятый косинус, без острого фронта.
function env(t, { a, d, s, r }, gate) {
  const A = a / 1000, D = d / 1000, R = r / 1000;
  const lvl = (u) => u < A ? 0.5 - 0.5 * Math.cos(Math.PI * u / A) : u < A + D ? 1 + (s - 1) * (u - A) / D : s;
  if (t < gate) return lvl(t);
  return R > 0 && t < gate + R ? lvl(gate) * (1 - (t - gate) / R) : 0;
}

class Bus {
  constructor() { this.L = new Float64Array(FRAMES); this.R = new Float64Array(FRAMES); }
  // Нота: voice(t) — сигнал, e — огибающая, pan от −1 до 1 (равная мощность), filter — фильтр на одну ноту.
  note(t0, len, voice, gain, pan = 0, filter = null) {
    const i0 = Math.round(t0 * SR), n = Math.round(len * SR);
    const gl = gain * Math.cos((pan + 1) * Math.PI / 4) * Math.SQRT2, gr = gain * Math.sin((pan + 1) * Math.PI / 4) * Math.SQRT2;
    for (let i = 0; i < n && i0 + i < FRAMES; i++) {
      let x = voice(i / SR);
      if (filter) x = filter(x);
      this.L[i0 + i] += x * gl; this.R[i0 + i] += x * gr;
    }
  }
}

// Щелчок проектора: 35 мс полосового шума, атака 2 мс.
const click = (bus, noise, gain) => bus.note(0, 0.035, (t) => (noise() * 2 - 1) * env(t, { a: 2, d: 33, s: 0, r: 0 }, 0.035), gain, 0, bandpass(800, 3000));
// «Конец сцены»: 660 и 880 Гц по 110 мс, между началами 350 мс; атака 8, затухание 100.
const endTones = (bus, at, gain) => [[at, 660], [at + 0.35, 880]].forEach(([t0, f]) =>
  bus.note(t0, 0.11, (t) => Math.sin(TAU * f * t) * env(t, { a: 8, d: 100, s: 0, r: 0 }, 0.11), gain));

const C_D4 = 17.4, C_END = 17.7, C_POST = [21.3, 22.5]; // C: тихий D4, тишина основной музыки, ноты post

function comedy({ post, noise }) {
  const music = new Bus(), sign = new Bus();
  const B = 0.6, BAR = 2.4; // 100 BPM, 4/4: такты 1–7 полные, такт 8 сокращён
  const PLUCK = { a: 5, d: 80, s: 0, r: 100 };
  let side = 1;
  const pluck = (t0, n, g = 1, isPost = false) => {
    if (isPost && !post) return;
    const f = hz(N[n]);
    side = -side; // щипок ±10% по панораме
    music.note(t0, 0.2, (t) => (3 * tri(TAU * f * t) + Math.sin(TAU * f * t) + 0.25 * Math.sin(TAU * 2 * f * t)) / 4.25 * env(t, PLUCK, 0.085), g, 0.1 * side, lowpass1(3500));
  };
  const motifA = (bar, skipFirst = false, first = 0) => {
    const t = bar * BAR;
    if (!skipFirst) pluck(t + first, 'D5');
    pluck(t + 1.5 * B, 'F#5'); pluck(t + 3 * B, 'E5');
  };
  const motifB = (bar) => { const t = bar * BAR; pluck(t, 'A4'); pluck(t + 1.5 * B, 'B4'); };
  motifA(0, false, 0.12); motifB(1); motifA(2); motifB(3); motifA(4); motifB(5);
  motifA(6, true); // такт 7 (14,4 с): ожидаемая нота пропущена, бас остаётся
  pluck(7 * BAR, 'A4'); // такт 8 сокращён: A4 и бас в 16,8
  // Вместо такта 9: тихий D4 в 17,4, атака 20 мс, удержание до 100 мс, release 200 — тишина к 17,7.
  const fD4 = hz(N.D4);
  music.note(C_D4, 0.3, (t) => (Math.sin(TAU * fD4 * t) + 0.3 * tri(TAU * fD4 * t)) * env(t, { a: 20, d: 0, s: 1, r: 200 }, 0.1), db(-6));
  // Бас: синус на первую долю тактов 1–8, 350 мс, на 10 дБ ниже мелодии.
  ['D3', 'D3', 'B2', 'B2', 'G2', 'G2', 'A2', 'A2'].forEach((n, bar) => {
    const f = hz(N[n]);
    music.note(bar * BAR, 0.43, (t) => Math.sin(TAU * f * t) * env(t, { a: 12, d: 0, s: 1, r: 80 }, 0.35), db(-10));
  });
  // Перкуссия: шум 0,7–2,5 кГц, 25 мс, доли 2 и 4 в тактах 2–7, на 14 дБ ниже мелодии.
  for (let bar = 1; bar <= 6; bar++) for (const beat of [1, 3]) {
    music.note(bar * BAR + beat * B, 0.025, (t) => (noise() * 2 - 1) * env(t, { a: 3, d: 22, s: 0, r: 0 }, 0.025), db(-14) * 2.5, 0, bandpass(700, 2500));
  }
  pluck(C_POST[0], 'E5', db(-6), true); pluck(C_POST[1], 'D5', db(-6), true); // только при непустом post; тишина к 22,7
  click(sign, noise, db(-8));
  endTones(sign, SIGN_AT, db(-5));
  // Хвост ФВЧ после D4 держится ещё ~40 мс на уровне младшего бита: гасим основную музыку к 17,7 ровно.
  return { music, sign, cut: C_END - 0.012 };
}

const CUT = 17.4; // обрыв T за 12 мс: кадры 835200–835776

function trailer({ post, noise }) {
  const music = new Bus(), sign = new Bus();
  const B = 0.75, BAR = 3; // 80 BPM, 4/4: такты 1–5 полные, такт 6 сокращён
  const PULSE = { a: 10, d: 120, s: 0, r: 130 };
  const pulse = (t0, n, g = 1) => {
    const f = hz(N[n]);
    music.note(t0, 0.3, (t) => tri(TAU * f * t) * env(t, PULSE, 0.13), g, 0, lowpass1(2000));
  };
  pulse(0.12, 'D3'); pulse(2 * B, 'A3'); // такт 1
  pulse(BAR, 'D3'); pulse(BAR + 2 * B, 'A3'); // такт 2
  const seq = ['D3', 'A3', 'C4', 'A3'];
  for (let bar = 2; bar <= 3; bar++) seq.forEach((n, k) => pulse(bar * BAR + k * B, n)); // такты 3–4 четвертями
  for (let k = 0; k < 14; k++) pulse(4 * BAR + k * B / 2, seq[k % 4], k % 2 ? db(-3) : 1); // такт 5 и 15,0–16,875 восьмыми
  // Подкладка: синус D3+A3 с такта 2, E4 в тактах 4–6; атака 600, release 800; на 12 дБ ниже пульса, моно.
  const pad = (t0, gate, freqs) => music.note(t0, gate + 0.8, (t) => freqs.reduce((s, f) => s + Math.sin(TAU * f * t), 0) / freqs.length * env(t, { a: 600, d: 0, s: 1, r: 800 }, gate), db(-12));
  pad(BAR, CUT - BAR, [hz(N.D3), hz(N.A3)]);
  pad(3 * BAR, CUT - 3 * BAR, [hz(N.E4)]);
  // Рост: шум 0,8–2,2 кГц, от тишины к −18 дБ к пульсу за 9,0–17,2 с.
  music.note(9, CUT - 9 + 0.1, (t) => (noise() * 2 - 1) * Math.min(1, t / 8.2), db(-18) * 3, 0, bandpass(800, 2200));
  if (post) {
    const f = hz(N.D4);
    music.note(POST_FROM, 0.8, (t) => (Math.sin(TAU * f * t) + 0.3 * tri(TAU * f * t)) * env(t, { a: 40, d: 700, s: 0, r: 0 }, 0.74), db(-3));
  }
  click(sign, noise, db(-8));
  endTones(sign, SIGN_AT, db(-5));
  return { music, sign, cut: CUT };
}

export const THEMES = {
  comedy: { id: 'comedy', code: 'C', title: 'Не туда положили', file: 'comedy.wav', gain: 0.59, build: comedy,
    params: { bpm: 100, meter: '4/4', form: 'такты 1–7 полные, такт 8 сокращён (A4 16,8; D4 17,4–17,7), знак, пауза, post', key: 'D major, пентатоника D–E–F#–A–B', tuning: 'A4=440' } },
  trailer: { id: 'trailer', code: 'T', title: 'Сейчас найдётся', file: 'trailer.wav', gain: 0.43, build: trailer,
    params: { bpm: 80, meter: '4/4', form: 'такты 1–5 полные, такт 6 сокращён (пульсы до 16,875), обрыв 17,4, знак, пауза, post', key: 'D dorian, основа D–A–C–E', tuning: 'A4=440', cutAt: CUT } },
};

/** Каналы темы: { music: [L, R], sign: [L, R], mix: [L, R] }. post=false — без нот сцены после титров. */
export function renderTheme(id, { post = true } = {}) {
  const th = THEMES[id];
  const { music, sign, cut } = th.build({ post, noise: rng(SEED) });
  const hp = [biquad('hp', 45, Math.SQRT1_2), biquad('hp', 45, Math.SQRT1_2)];
  const out = { music: [music.L, music.R], sign: [sign.L, sign.R], mix: [new Float64Array(FRAMES), new Float64Array(FRAMES)] };
  const at = (sec) => Math.round(sec * SR);
  const [cutI, postI, fadeI, endI] = [at(cut ?? 24), at(POST_FROM), at(FADE[0]), at(FADE[1])];
  const cutN = at(0.012), fadeN = endI - fadeI;
  for (let ch = 0; ch < 2; ch++) {
    const m = out.music[ch], s = out.sign[ch];
    for (let i = 0; i < FRAMES; i++) {
      let x = hp[ch](m[i]);
      // Обрыв основной музыки (поднятый косинус за 12 мс) действует только до post.
      if (i >= cutI && i < postI) x *= i < cutI + cutN ? 0.5 + 0.5 * Math.cos(Math.PI * (i - cutI) / cutN) : 0;
      m[i] = x * th.gain; s[i] *= th.gain;
      const y = m[i] + s[i];
      out.mix[ch][i] = i < fadeI ? y : i < endI ? y * (1 - (i - fadeI) / fadeN) : 0;
    }
  }
  return out;
}

/** WAV PCM 24 бит, 48 кГц, стерео. */
export function wav([L, R]) {
  const buf = Buffer.alloc(44 + FRAMES * 6);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + FRAMES * 6, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 6, 28); buf.writeUInt16LE(6, 32); buf.writeUInt16LE(24, 34);
  buf.write('data', 36); buf.writeUInt32LE(FRAMES * 6, 40);
  for (let i = 0, o = 44; i < FRAMES; i++) {
    for (const ch of [L, R]) { buf.writeIntLE(Math.round(Math.max(-1, Math.min(1, ch[i])) * 8388607), o, 3); o += 3; }
  }
  return buf;
}

export const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Измерения ffmpeg: длительность (ffprobe), интегральная громкость, true peak и LRA (loudnorm), то же для моно-сведения. */
export function measure(file) {
  const ln = (pre) => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', `${pre}loudnorm=I=-18:TP=-1.5:print_format=json`, '-f', 'null', '-'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr.slice(-300)}`);
    return JSON.parse(/\{[^{}]*"input_i"[^{}]*\}/.exec(r.stderr)[0]);
  };
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file]).toString()).streams[0];
  const st = ln(''), mono = ln('pan=mono|c0=0.5*c0+0.5*c1,');
  return {
    durationSec: Number(probe.duration), frames: Number(probe.duration_ts), sampleRate: Number(probe.sample_rate),
    channels: probe.channels, bitsPerSample: probe.bits_per_sample,
    lufsI: Number(st.input_i), truePeakDbtp: Number(st.input_tp), lraLu: Number(st.input_lra),
    mono: { lufsI: Number(mono.input_i), truePeakDbtp: Number(mono.input_tp) },
  };
}

// cue-map v2: границы кадров рендера (timeline v1, 24 с, 30 кадров/с) и точки тем, привязанные к ним.
export function cueMap() {
  const T = T1;
  const render = {
    titleIn: T.fadeIn, rollStart: T.titleHold, endSceneCenter: T.rollEnd, blackStart: T.blackStart,
    textGone: +(T.blackStart + T.sceneFade).toFixed(3), postStart: T.postStart, postFull: +(T.postStart + T.postFadeIn).toFixed(3),
    fadeOut: T.duration - T.fadeOut, end: T.duration,
    // Фейды, которые рендер сейчас накладывает на любую дорожку (server/render.js). Для C и T при подключении
    // их нужно отключить: иначе щелчок в 0 с не слышен, post C тише задания и спадов два.
    audioFadeInUntil: 0.6, audioFadeOutFrom: +(T.duration - 2.6).toFixed(3), audioFadeOutUntil: +(T.duration - 0.2).toFixed(3),
  };
  const cues = {
    click: 0, firstNote: 0.12, cBar7Skip: 14.4, cBar8: 16.8, cD4: C_D4, cD4End: C_END, tEighths: 12, tLastPulse: 16.875,
    tCut: CUT, tCutEnd: CUT + 0.012, sign1: SIGN_AT, sign2: +(SIGN_AT + 0.35).toFixed(3), signEnd: +(SIGN_AT + 0.46).toFixed(3),
    post: POST_FROM, cPostE5: C_POST[0], cPostD5: C_POST[1], cPostEnd: +(C_POST[1] + 0.2).toFixed(3), tPostEnd: +(POST_FROM + 0.8).toFixed(3), fadeFrom: FADE[0], zeroFrom: FADE[1],
  };
  return { version: 2, timing: T.variant, render, cues };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const si = process.argv.indexOf('--stems');
  const stems = si > 0 && process.argv[si + 1] ? path.resolve(process.argv[si + 1]) : null;
  const manifest = {
    version: VERSION, generator: 'scripts/music-themes.js', seed: SEED,
    author: 'Claude-код, собственный синтез по заданию Саунд-дизайнера GPT v1 и cue-map v2 (03.12.2026)',
    provenance: 'Все звуки синтезированы этим скриптом: осцилляторы sine/triangle, огибающие ADSR, шум mulberry32 с seed, фильтры RBJ. Внешних семплов, записей, голоса и чужих мелодий нет.',
    license: 'assets/audio/LICENSE-themes.txt',
    format: { container: 'WAV PCM', bitsPerSample: 24, sampleRate: SR, channels: 2, frames: FRAMES },
    postFrom: POST_FROM, themes: {}, cueMap: cueMap(),
  };
  for (const th of Object.values(THEMES)) {
    const r = renderTheme(th.id);
    const file = path.join(AUDIO, th.file);
    const bytes = wav(r.mix);
    fs.writeFileSync(file, bytes);
    if (stems) {
      fs.mkdirSync(stems, { recursive: true });
      fs.writeFileSync(path.join(stems, `${th.id}-music.wav`), wav(r.music));
      fs.writeFileSync(path.join(stems, `${th.id}-sign.wav`), wav(r.sign));
    }
    manifest.themes[th.id] = { code: th.code, title: th.title, file: `assets/audio/${th.file}`, sha256: sha256(bytes), bytes: bytes.length,
      gain: th.gain, params: th.params, measured: measure(file) };
    console.log(th.file, JSON.stringify(manifest.themes[th.id].measured));
  }
  fs.writeFileSync(path.join(AUDIO, 'themes.json'), JSON.stringify(manifest, null, 2) + '\n');
}
