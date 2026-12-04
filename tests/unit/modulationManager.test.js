import test from 'node:test';
import assert from 'node:assert/strict';

import { AudioEngine } from '../../src/engine/AudioEngine.js';
import { ModulationManager } from '../../src/engine/ModulationManager.js';
import { PRESETS, WebAudioSynth } from '../../src/instruments/WebAudioSynth.js';

function freshEngine() {
  const engine = AudioEngine.getInstance();
  engine._initialized = false;
  engine.ctx = null;
  engine.initSync();
  return engine;
}

test('live pitch bend reaches every oscillator on a modern voice', () => {
  const engine = freshEngine();
  const synth = new WebAudioSynth();
  synth.init();
  synth.loadPatch(PRESETS.modern_keys);
  synth.noteOn(60, 0.8, engine.ctx.currentTime);

  const voice = [...synth._voices.values()][0];
  assert.ok(voice, 'a voice is live');
  assert.equal(voice.osc, undefined, 'modern voices store oscillators[], not voice.osc');
  const oscillators = [...(voice.oscillators || []), ...(voice.oscillators2 || [])];
  assert.ok(oscillators.length > 1);

  new ModulationManager(synth).setPitchBend(0.5);

  for (const osc of oscillators) {
    const writes = osc.detune.automation.filter(entry => entry.op === 'setTargetAtTime');
    assert.equal(writes.at(-1)?.args[0], osc._baseDetune + 100);
  }
  const targets = oscillators.map(osc => osc.detune.value);
  assert.ok(new Set(targets).size > 1, 'preset offsets survive the bend');
});

test('live pitch bend retunes a sample voice from its base playback rate', () => {
  freshEngine();
  const playbackRate = {
    automation: [],
    setTargetAtTime(value, time, constant) {
      this.automation.push({ value, time, constant });
      return this;
    },
  };
  const synth = {
    _voices: new Map([[60, { playbackRateBase: 2, source: { playbackRate } }]]),
  };

  new ModulationManager(synth).setPitchBend(1);

  const written = playbackRate.automation.at(-1).value;
  assert.ok(Math.abs(written - 2 * Math.pow(2, 200 / 1200)) < 1e-9);
});
