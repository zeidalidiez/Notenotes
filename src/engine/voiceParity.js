/**
 * Compare a phrase scheduled directly on the live instruments with the same
 * phrase rendered through the offline export entry. Both use whichever
 * OfflineAudioContext this environment provides.
 */
import { PRESETS } from '../instruments/synthPresets.js';
import { WebAudioSynth } from '../instruments/WebAudioSynth.js';
import { SketchKit } from '../instruments/SketchKit.js';
import { applyVoiceBend } from './voiceBend.js';
import {
  OFFLINE_SAMPLE_RATE,
  createVoiceEngine,
  renderPhraseSamples,
  withSeededRandom,
} from './offlineVoice.js';
import { createOfflineContext } from './OfflineAudioContextShim.js';

function randomFrom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function sampleData() {
  return Float32Array.from({ length: 128 }, (_, i) => Math.sin((i / 128) * Math.PI * 8) * 0.8);
}

export function parityPhrase(bend = true) {
  return {
    durationSec: 1.7,
    random: randomFrom(0x51ed),
    parts: [
      { patch: PRESETS.chip_lead, notes: [{ pitch: 60, velocity: 0.8, time: 0, duration: 0.22 }] },
      { patch: PRESETS.modern_keys, notes: [{ pitch: 64, velocity: 0.75, time: 0.28, duration: 0.22 }] },
      {
        patch: PRESETS.fm_epiano,
        notes: [{ pitch: 67, velocity: 0.8, time: 0.56, duration: 0.28 }],
        bends: bend ? [{ time: 0.62, cents: 300 }] : [],
      },
      {
        patch: {
          type: 'sample',
          gain: 0.45,
          playbackMode: 'oneShot',
          rootMidi: 60,
          filter: { type: 'lowpass', frequency: 8000, Q: 0.7 },
          envelope: { attack: 0.001, decay: 0.04, sustain: 0.8, release: 0.05 },
        },
        sampleData: sampleData(),
        notes: [{ pitch: 60, velocity: 0.9, time: 0.92, duration: 0.18 }],
      },
      {
        kitId: 'classic',
        hits: [
          { type: 'kick', velocity: 0.85, time: 1.2 },
          { type: 'snare', velocity: 0.7, time: 1.4 },
        ],
      },
    ],
  };
}

async function renderLivePhrase(phrase) {
  const sampleRate = phrase.sampleRate || OFFLINE_SAMPLE_RATE;
  const length = Math.max(1, Math.ceil(phrase.durationSec * sampleRate));
  const ctx = createOfflineContext(2, length, sampleRate);
  const engine = createVoiceEngine(ctx);
  withSeededRandom(phrase.random, () => {
    for (const part of phrase.parts || []) {
      let sampleBuffer = null;
      if (part.sampleData) {
        sampleBuffer = ctx.createBuffer(1, part.sampleData.length, sampleRate);
        sampleBuffer.getChannelData(0).set(part.sampleData);
      }
      if (part.patch || sampleBuffer) {
        const synth = new WebAudioSynth(engine);
        synth.init();
        const patch = { ...(part.patch || {}) };
        if (sampleBuffer) {
          patch.type = 'sample';
          patch.sampleBuffer = sampleBuffer;
          patch.playbackMode = patch.playbackMode || 'oneShot';
        }
        synth.loadPatch(patch);
        synth.setSoundTraits(part.traits || {});
        synth.setPan(part.pan || 0);
        synth.setTrackVolume(part.gain ?? 1);
        for (const note of part.notes || []) synth.noteOn(note.pitch ?? 60, note.velocity ?? 0.8, note.time || 0);
        for (const bend of part.bends || []) applyVoiceBend(synth, bend.cents || 0, bend.time || 0);
        for (const note of part.notes || []) synth.noteOff(note.pitch ?? 60, (note.time || 0) + (note.duration || 0.25));
      }
      if (part.hits?.length) {
        const kit = new SketchKit(null, { engine, headless: true });
        kit._kitId = part.kitId || 'classic';
        kit.init();
        kit.setSoundTraits(part.traits || {});
        kit.setPan(part.pan || 0);
        kit.setTrackVolume(part.gain ?? 1);
        for (const hit of part.hits) kit._triggerSound(hit.type || 'kick', hit.time || 0, hit.velocity ?? 0.8);
      }
    }
  });
  const rendered = await ctx.startRendering();
  return rendered.getChannelData(0);
}

function peakOf(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i] || 0));
  return peak;
}

function driftOf(left, right) {
  const length = Math.min(left.length, right.length);
  let drift = 0;
  for (let i = 0; i < length; i++) drift = Math.max(drift, Math.abs((left[i] || 0) - (right[i] || 0)));
  return drift;
}

export async function measureVoiceDrift() {
  const phrase = parityPhrase(true);
  const exported = await renderPhraseSamples({ ...phrase, random: randomFrom(0x51ed) });
  const live = await renderLivePhrase({ ...parityPhrase(true), random: randomFrom(0x51ed) });
  const unbent = await renderPhraseSamples({ ...parityPhrase(false), random: randomFrom(0x51ed) });
  return {
    maxDrift: driftOf(exported.left, live),
    peak: peakOf(exported.left),
    bendChanges: driftOf(exported.left, unbent.left) > 0.01,
  };
}
