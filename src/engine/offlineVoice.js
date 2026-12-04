/**
 * Schedule the live instrument voices into an OfflineAudioContext and render
 * them. WAV export uses this so the file is the same graph as playback.
 */
import { WebAudioSynth } from '../instruments/WebAudioSynth.js';
import { SketchKit } from '../instruments/SketchKit.js';
import { applyVoiceBend } from './voiceBend.js';
import { createOfflineContext } from './OfflineAudioContextShim.js';

export const OFFLINE_SAMPLE_RATE = 44100;

export function withSeededRandom(random, fn) {
  if (!random) return fn();
  const original = Math.random;
  Math.random = random;
  try { return fn(); }
  finally { Math.random = original; }
}

export function createVoiceEngine(ctx) {
  const master = ctx.createGain();
  master.gain.value = 1;
  master.connect(ctx.destination);
  return {
    ctx,
    get currentTime() { return ctx.currentTime || 0; },
    initSync() {},
    createTrackBus() {
      const input = ctx.createGain();
      const level = ctx.createGain();
      level.gain.value = 1;
      const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
      input.connect(level);
      if (panner) {
        level.connect(panner);
        panner.connect(master);
      } else {
        level.connect(master);
      }
      input._notenotesBus = { level, panner };
      return input;
    },
    setTrackBusPan(input, pan = 0) {
      const panner = input?._notenotesBus?.panner;
      if (!panner) return;
      const numeric = Number(pan);
      const value = Math.max(-1, Math.min(1, Number.isFinite(numeric) ? numeric : 0));
      panner.pan.setValueAtTime(value, this.currentTime);
    },
    setTrackBusVolume(input, volume = 1) {
      const level = input?._notenotesBus?.level;
      if (!level) return;
      const numeric = Number(volume);
      const value = Math.max(0, Math.min(1.5, Number.isFinite(numeric) ? numeric : 1));
      level.gain.setValueAtTime(value, this.currentTime);
    },
    destroyTrackBus() {},
  };
}

function schedulePart(engine, ctx, phrase = {}) {
  const traits = phrase.traits || {};
  const pan = phrase.pan || 0;
  const gain = phrase.gain ?? 1;
  let sampleBuffer = phrase.sampleBuffer || null;
  if (!sampleBuffer && phrase.sampleData) {
    sampleBuffer = ctx.createBuffer(1, phrase.sampleData.length, ctx.sampleRate);
    sampleBuffer.getChannelData(0).set(phrase.sampleData);
  }
  if (phrase.patch || sampleBuffer || phrase.sampleMap) {
    const synth = new WebAudioSynth(engine);
    synth._random = phrase.random || Math.random;
    synth.init();
    const patch = { ...(phrase.patch || {}) };
    if (sampleBuffer || phrase.sampleMap) {
      patch.type = 'sample';
      patch.sampleBuffer = sampleBuffer;
      patch.sampleMap = phrase.sampleMap || null;
      patch.playbackMode = patch.playbackMode || 'oneShot';
    }
    synth.loadPatch(patch);
    synth.setSoundTraits(traits);
    synth.setPan(pan);
    synth.setTrackVolume(gain);
    for (const note of phrase.notes || []) {
      synth.noteOn(note.pitch ?? 60, note.velocity ?? 0.8, note.time || 0);
    }
    for (const bend of phrase.bends || []) applyVoiceBend(synth, bend.cents || 0, bend.time || 0);
    for (const note of phrase.notes || []) {
      if (note.bendCents) applyVoiceBend(synth, note.bendCents, (note.time || 0) + (note.bendAt ?? 0.02));
    }
    for (const note of phrase.notes || []) {
      synth.noteOff(note.pitch ?? 60, (note.time || 0) + (note.duration || 0.25));
    }
  }
  if (phrase.hits?.length) {
    const kit = new SketchKit(null, { engine, headless: true });
    kit._random = phrase.random || Math.random;
    kit._kitId = phrase.kitId || 'classic';
    kit.init();
    kit.setSoundTraits(traits);
    kit.setPan(pan);
    kit.setTrackVolume(gain);
    for (const hit of phrase.hits) kit._triggerSound(hit.type || 'kick', hit.time || 0, hit.velocity ?? 0.8);
  }
}

/**
 * Pull an OfflineAudioContext one render quantum at a time. Chrome otherwise
 * sometimes applies a block of automation one quantum late, and two renders of
 * the same graph differ by a few thousandths at that boundary.
 */
export function renderScheduledContext(ctx) {
  const frames = ctx?.length || 0;
  const sampleRate = ctx?.sampleRate || 0;
  if (typeof ctx?.suspend === 'function' && frames > 256 && sampleRate > 0) {
    const last = frames - 128;
    for (let frame = 128; frame < last; frame += 128) {
      ctx.suspend(frame / sampleRate).then(() => ctx.resume());
    }
  }
  return ctx.startRendering();
}

export function schedulePhrase(engine, ctx, phrase = {}) {
  const random = phrase.random;
  for (const part of phrase.parts || [phrase]) {
    schedulePart(engine, ctx, random && !part.random ? { ...part, random } : part);
  }
  return ctx;
}

export async function renderPhraseSamples(phrase = {}) {
  const sampleRate = phrase.sampleRate || OFFLINE_SAMPLE_RATE;
  const durationSec = Math.max(0.05, phrase.durationSec || 1);
  const length = Math.max(1, Math.ceil(durationSec * sampleRate));
  const ctx = createOfflineContext(2, length, sampleRate);
  const engine = createVoiceEngine(ctx);
  schedulePhrase(engine, ctx, phrase);
  const rendered = await renderScheduledContext(ctx);
  const left = new Float32Array(rendered.getChannelData(0));
  const right = rendered.numberOfChannels > 1
    ? new Float32Array(rendered.getChannelData(1))
    : left;
  return { left, right, length: rendered.length };
}
