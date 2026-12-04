import test from 'node:test';
import assert from 'node:assert/strict';

import { AudioEngine } from '../../src/engine/AudioEngine.js';
import { ModulationManager } from '../../src/engine/ModulationManager.js';
import { PlaybackEngine } from '../../src/engine/PlaybackEngine.js';
import { WebAudioSynth, PRESETS } from '../../src/instruments/WebAudioSynth.js';

function freshEngine() {
  const engine = AudioEngine.getInstance();
  engine._initialized = false;
  engine.ctx = null;
  engine.initSync();
  return { engine, ctx: globalThis.__lastAudioContext };
}

function tunedSynth() {
  freshEngine();
  const synth = new WebAudioSynth();
  synth.init();
  synth.loadPatch({
    oscillator: { type: 'sawtooth', detune: 0 },
    oscillator2: { type: 'sine', detune: 1200, gain: 0.2 },
    unison: { voices: 1, spread: 12 },
  });
  return synth;
}

function sampleSynth(durationSec, playbackMode) {
  const { ctx } = freshEngine();
  const sampleBuffer = ctx.createBuffer(1, Math.floor(durationSec * ctx.sampleRate), ctx.sampleRate);
  const synth = new WebAudioSynth();
  synth.init();
  synth.loadPatch({ type: 'sample', sampleBuffer, rootMidi: 60, playbackMode, gain: 0.4 });
  return { synth, ctx };
}

test('pitch bend adds to preset tuning and restores it at zero', () => {
  const synth = tunedSynth();
  synth.noteOn(60, 0.8, 0);
  const voice = synth._voices.get(60);
  assert.equal(voice.oscillators2[0]._baseDetune - voice.oscillators[0]._baseDetune, 1200);

  const bend = new ModulationManager(synth);
  bend.setPitchBend(1);
  for (const osc of [...voice.oscillators, ...voice.oscillators2]) {
    assert.equal(osc.detune.value, osc._baseDetune + 200);
  }
  bend.setPitchBend(0);
  for (const osc of [...voice.oscillators, ...voice.oscillators2]) {
    assert.equal(osc.detune.value, osc._baseDetune);
  }
});

test('FM bend moves the modulator with the carrier', () => {
  freshEngine();
  const synth = new WebAudioSynth();
  synth.init();
  synth.loadPatch(PRESETS.fm_epiano);
  synth.noteOn(67, 0.8, 0);
  const voice = synth._voices.get(67);
  new ModulationManager(synth).setPitchBend(0.5);
  assert.equal(voice.oscillators[0].detune.value, 100);
  assert.equal(voice.fmMod.detune.value, 100);
});

test('a note started after the bend is already held uses that bend', () => {
  const synth = tunedSynth();
  new ModulationManager(synth).setPitchBend(1);
  synth.noteOn(64, 0.8, 0);
  const voice = synth._voices.get(64);
  for (const osc of [...voice.oscillators, ...voice.oscillators2]) {
    assert.equal(osc.detune.value, osc._baseDetune + 200);
  }
});

test('a note that starts between recorded bend points keeps the current bend', () => {
  const { synth } = sampleSynth(0.4, 'gated');
  const playback = Object.create(PlaybackEngine.prototype);
  playback._engine = { ctx: { currentTime: 0 } };
  playback._lastModIdx = new Map();
  const snippet = { id: 'clip', modulation: [{ tick: 0, pitchBend: 1, modulation: 0 }] };

  synth.noteOn(60, 0.8, 0);
  playback._applyModulation(snippet, synth, 0, 'clip', 0);
  synth.noteOn(64, 0.8, 0.25);
  playback._applyModulation(snippet, synth, 240, 'clip', 0.25);

  const later = synth._voices.get(64);
  const expected = later.playbackRateBase * Math.pow(2, 200 / 1200);
  assert.ok(Math.abs(later.source.playbackRate.value - expected) < 1e-6);
});

test('bending a one-shot sample down does not schedule an early stop', () => {
  const { synth, ctx } = sampleSynth(1, 'oneShot');
  const stopsBefore = ctx._registry.stops;
  synth.noteOn(60, 0.8, 0);
  assert.equal(ctx._registry.stops, stopsBefore);
  new ModulationManager(synth).setPitchBend(-1);
  ctx.advance(1.05);
  assert.equal(ctx.liveSourceCount('BufferSource'), 1);
  ctx.advance(0.3);
  assert.equal(ctx.liveSourceCount('BufferSource'), 0);
});
