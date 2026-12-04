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
  renderScheduledContext,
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
  {
    for (const part of phrase.parts || []) {
      let sampleBuffer = null;
      if (part.sampleData) {
        sampleBuffer = ctx.createBuffer(1, part.sampleData.length, sampleRate);
        sampleBuffer.getChannelData(0).set(part.sampleData);
      }
      if (part.patch || sampleBuffer) {
        const synth = new WebAudioSynth(engine);
        synth._random = phrase.random || Math.random;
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
        kit._random = phrase.random || Math.random;
        kit._kitId = part.kitId || 'classic';
        kit.init();
        kit.setSoundTraits(part.traits || {});
        kit.setPan(part.pan || 0);
        kit.setTrackVolume(part.gain ?? 1);
        for (const hit of part.hits) kit._triggerSound(hit.type || 'kick', hit.time || 0, hit.velocity ?? 0.8);
      }
    }
  }
  const rendered = await renderScheduledContext(ctx);
  return new Float32Array(rendered.getChannelData(0));
}

function peakOf(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i] || 0));
  return peak;
}

function driftOf(left, right) {
  const length = Math.min(left.length, right.length);
  let drift = 0;
  let at = 0;
  for (let i = 0; i < length; i++) {
    const delta = Math.abs((left[i] || 0) - (right[i] || 0));
    if (delta > drift) {
      drift = delta;
      at = i;
    }
  }
  return { drift, at };
}

function relativeRms(left, right) {
  const length = Math.min(left.length, right.length);
  let error = 0;
  let energy = 0;
  for (let i = 0; i < length; i++) {
    const a = left[i] || 0;
    const delta = a - (right[i] || 0);
    error += delta * delta;
    energy += a * a;
  }
  if (energy <= 0) return error > 0 ? Infinity : 0;
  return Math.sqrt(error / energy);
}

function correlationOf(left, right) {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftEnergy = 0;
  let rightEnergy = 0;
  for (let i = 0; i < length; i++) {
    const a = left[i] || 0;
    const b = right[i] || 0;
    dot += a * b;
    leftEnergy += a * a;
    rightEnergy += b * b;
  }
  const scale = Math.sqrt(leftEnergy * rightEnergy);
  return scale > 0 ? dot / scale : 1;
}

export async function measureVoiceDrift() {
  const exported = await renderPhraseSamples({ ...parityPhrase(true), random: randomFrom(0x51ed) });
  const live = await renderLivePhrase({ ...parityPhrase(true), random: randomFrom(0x51ed) });
  const unbent = await renderPhraseSamples({ ...parityPhrase(false), random: randomFrom(0x51ed) });
  const compared = driftOf(exported.left, live);
  const bend = driftOf(exported.left, unbent.left);
  return {
    maxDrift: compared.drift,
    driftSec: compared.at / OFFLINE_SAMPLE_RATE,
    relativeRms: relativeRms(exported.left, live),
    correlation: correlationOf(exported.left, live),
    peak: peakOf(exported.left),
    bendChanges: bend.drift > 0.01,
  };
}
