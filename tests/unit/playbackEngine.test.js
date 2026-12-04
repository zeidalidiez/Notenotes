import test from 'node:test';
import assert from 'node:assert/strict';

import { AudioEngine } from '../../src/engine/AudioEngine.js';
import { PlaybackEngine } from '../../src/engine/PlaybackEngine.js';
import { makeFakeTransport } from '../fixtures/fakeTransport.js';

function freshEngine() {
  const engine = AudioEngine.getInstance();
  engine._initialized = false;
  engine.ctx = null;
  engine.initSync();
  return globalThis.__lastAudioContext;
}

function midiTrackProject({ timeScale = 1, startBar = 0, notes, durationTicks = 3840 }) {
  return {
    settings: { soundTraits: {} },
    tracks: [{
      id: 't1', type: 'midi', instrumentId: 'modern_keys',
      clips: [{ id: 'c1', startBar, timeScale, snippet: { id: 's1', type: 'midi', durationTicks, notes } }],
    }],
  };
}

/** Drive ticks [0, lastTick) and record (pitch, tick) of every noteOn. */
function captureNoteOns(pe, project, ctx, lastTick) {
  const synth = pe._getSynthForTrack(project.tracks[0]);
  pe._trackSynths.set('t1', { synth, instrumentId: 'modern_keys' });
  const events = [];
  const orig = synth.noteOn.bind(synth);
  synth.noteOn = (pitch, vel, time) => { events.push({ pitch, time }); return orig(pitch, vel, time); };
  for (let tick = 0; tick < lastTick; tick++) pe._processTick(tick, ctx.currentTime + tick * 0.001);
  return events;
}

test('each note fires exactly once at its start tick (timeScale 1)', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    notes: [
      { pitch: 60, startTick: 0, durationTick: 120, velocity: 0.8 },
      { pitch: 62, startTick: 480, durationTick: 120, velocity: 0.8 },
      { pitch: 64, startTick: 960, durationTick: 120, velocity: 0.8 },
    ],
  });
  const pe = new PlaybackEngine(transport, project);
  const events = captureNoteOns(pe, project, ctx, 1920);

  assert.equal(events.length, 3, 'three notes, three triggers — none dropped, none doubled');
  assert.deepEqual(events.map(e => e.pitch), [60, 62, 64]);
});

test('a later clip without modulation does not inherit the previous clip bend', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = {
    settings: { soundTraits: {} },
    tracks: [{
      id: 't1', type: 'midi', instrumentId: 'modern_keys',
      clips: [
        {
          id: 'bent', startBar: 0,
          snippet: {
            id: 's-bent', type: 'midi', durationTicks: 1920,
            modulation: [{ tick: 0, pitchBend: 1, modulation: 0 }],
            notes: [{ pitch: 60, startTick: 0, durationTick: 120, velocity: 0.8 }],
          },
        },
        {
          id: 'plain', startBar: 1,
          snippet: {
            id: 's-plain', type: 'midi', durationTicks: 1920,
            notes: [{ pitch: 64, startTick: 0, durationTick: 120, velocity: 0.8 }],
          },
        },
      ],
    }],
  };
  const pe = new PlaybackEngine(transport, project);
  const synth = pe._getSynthForTrack(project.tracks[0]);
  pe._trackSynths.set('t1', { synth, instrumentId: 'modern_keys' });
  for (let tick = 0; tick <= 1920; tick++) pe._processTick(tick, ctx.currentTime + tick * 0.001);
  const later = synth._voices.get(64);
  assert.ok(later, 'the unbent clip played its note');
  for (const osc of [...later.oscillators, ...later.oscillators2]) {
    assert.equal(osc.detune.value, osc._baseDetune);
  }
});

test('recorded bend follows the modulation cursor and skips points still ahead', () => {
  const pe = Object.create(PlaybackEngine.prototype);
  pe._lastModIdx = new Map();
  const snippet = {
    modulation: [
      { tick: 0, pitchBend: 0.5 },
      { tick: 480, pitchBend: 1 },
      { tick: 960, pitchBend: -1 },
    ],
  };
  assert.equal(pe._recordedBendCents(snippet, 100, 'c'), 100);
  assert.equal(pe._recordedBendCents({ modulation: [] }, 100, 'c'), 0);
  pe._lastModIdx.set('c', 1);
  assert.equal(pe._recordedBendCents(snippet, 500, 'c'), 200);
  assert.equal(pe._recordedBendCents(snippet, 200, 'c'), 100);
});

test('a note before the clip start (negative offset) never triggers', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    startBar: 1,
    notes: [{ pitch: 60, startTick: 0, durationTick: 120, velocity: 0.8 }],
  });
  const pe = new PlaybackEngine(transport, project);
  // Only drive ticks within the first bar — the clip starts at bar 1 (tick 1920).
  const synth = pe._getSynthForTrack(project.tracks[0]);
  pe._trackSynths.set('t1', { synth, instrumentId: 'modern_keys' });
  let count = 0;
  const orig = synth.noteOn.bind(synth);
  synth.noteOn = (...a) => { count++; return orig(...a); };
  for (let tick = 0; tick < 1920; tick++) pe._processTick(tick, ctx.currentTime);
  assert.equal(count, 0, 'note in a later-starting clip is silent during the first bar');
});

test('half-time clip (timeScale 0.5) compresses note start ticks and still fires each note', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    timeScale: 0.5,
    notes: [
      { pitch: 60, startTick: 0, durationTick: 120 },
      { pitch: 62, startTick: 480, durationTick: 120 },
      { pitch: 64, startTick: 960, durationTick: 120 },
    ],
  });
  const pe = new PlaybackEngine(transport, project);
  const events = captureNoteOns(pe, project, ctx, 1920);

  // startTick * 0.5 → 0, 240, 480
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(e => e.pitch), [60, 62, 64]);
});

test('double-time clip (timeScale 2) spreads note start ticks across the timeline', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    timeScale: 2,
    notes: [
      { pitch: 60, startTick: 0, durationTick: 120 },
      { pitch: 64, startTick: 480, durationTick: 120 },
    ],
  });
  const pe = new PlaybackEngine(transport, project);
  const events = captureNoteOns(pe, project, ctx, 3840);

  // startTick * 2 → 0, 960
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(e => e.pitch), [60, 64]);
});

test('scheduled noteOff fires after the note duration elapses', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    notes: [{ pitch: 60, startTick: 0, durationTick: 240, velocity: 0.8 }],
  });
  const pe = new PlaybackEngine(transport, project);
  const synth = pe._getSynthForTrack(project.tracks[0]);
  pe._trackSynths.set('t1', { synth, instrumentId: 'modern_keys' });
  let offs = 0;
  const origOff = synth.noteOff.bind(synth);
  synth.noteOff = (...a) => { offs++; return origOff(...a); };

  for (let tick = 0; tick <= 300; tick++) pe._processTick(tick, ctx.currentTime + tick * 0.001);
  assert.equal(offs, 1, 'note released once its duration (240 ticks) elapsed');
});

// Modern and unison voices store oscillators[] / oscillators2[], not voice.osc.
// Recorded pitch bend has to reach those oscillator arrays.

test('recorded modulation reaches modern voice oscillators', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    notes: [{ pitch: 60, startTick: 0, durationTick: 1920, velocity: 0.8 }],
    durationTicks: 1920,
  });
  project.tracks[0].clips[0].snippet.modulation = [
    { tick: 0, pitchBend: 0.5, modulation: 0.5 },
    { tick: 240, pitchBend: -0.5, modulation: 0.2 },
  ];

  const pe = new PlaybackEngine(transport, project);
  const synth = pe._getSynthForTrack(project.tracks[0]);
  pe._trackSynths.set('t1', { synth, instrumentId: 'modern_keys' });

  for (let tick = 0; tick <= 300; tick++) pe._processTick(tick, ctx.currentTime + tick * 0.001);

  const voice = [...synth._voices.values()][0];
  assert.ok(voice, 'a voice is live');
  assert.equal(voice.osc, undefined, 'modern voice has no single .osc — it stores oscillators[]');

  const detuneWrites = (voice.oscillators || [])
    .reduce((n, o) => n + o.detune.automation.filter(a => a.op === 'setTargetAtTime').length, 0);
  assert.ok(
    detuneWrites > 0,
    'modulation should write detune on the voice oscillators'
  );
});

// --- INSPECT MODE PLAYBACK ---
//
// The "play only the inspected clip" path uses setInspectSource(snippet) to
// route _processTick through
// _processInspectTick, which schedules notes/hits from the snippet
// (not Canvas tracks) and loops the clip over its own durationTicks.

test('inspect source schedules the snippet notes and ignores Canvas tracks', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    notes: [
      { pitch: 60, startTick: 0, durationTick: 120, velocity: 0.8 },
      { pitch: 64, startTick: 480, durationTick: 120, velocity: 0.8 },
    ],
  });
  const pe = new PlaybackEngine(transport, project);
  const inspectSnippet = {
    id: 'inspect-1',
    type: 'midi',
    durationTicks: 960,
    notes: [
      { pitch: 67, startTick: 0, durationTick: 240, velocity: 0.9 },
      { pitch: 72, startTick: 480, durationTick: 240, velocity: 0.9 },
    ],
  };
  pe.setInspectSource(inspectSnippet);

  const events = [];
  const orig = pe._getInspectSynth().noteOn.bind(pe._getInspectSynth());
  pe._getInspectSynth().noteOn = (pitch, vel, time) => { events.push({ pitch, time }); return orig(pitch, vel, time); };

  for (let tick = 0; tick < 960; tick++) pe._processTick(tick, ctx.currentTime + tick * 0.001);

  // Only the inspect snippet's notes fire — no Canvas-track notes.
  assert.equal(events.length, 2, 'inspect source fires only the snippet notes');
  assert.deepEqual(events.map(e => e.pitch), [67, 72]);
});

test('inspect source loops the clip over its durationTicks', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = { tracks: [], settings: {} };
  const pe = new PlaybackEngine(transport, project);
  pe.setInspectSource({
    id: 'loop-test',
    type: 'midi',
    durationTicks: 240,
    notes: [{ pitch: 60, startTick: 0, durationTick: 120, velocity: 0.8 }],
  });

  const events = [];
  const orig = pe._getInspectSynth().noteOn.bind(pe._getInspectSynth());
  pe._getInspectSynth().noteOn = (pitch, vel, time) => { events.push({ pitch, time }); return orig(pitch, vel, time); };

  // Drive 1.5 loops. The same note should fire on the start of each loop:
  // tick 0 (local 0) and tick 240 (local 0 after wrap). The third candidate
  // would be tick 480, which is out of the 0..359 range.
  for (let tick = 0; tick < 360; tick++) pe._processTick(tick, ctx.currentTime + tick * 0.001);

  assert.equal(events.length, 2, 'looped note fires at the start of each loop iteration');
});

test('inspect drum playback preserves the recorded hit velocity', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const pe = new PlaybackEngine(transport, { tracks: [], settings: {} });
  pe.setInspectSource({
    id: 'drum-velocity',
    type: 'drum',
    durationTicks: 480,
    hits: [{ type: 'snare', startTick: 0, velocity: 0.35 }],
  });

  const events = [];
  pe._getInspectKit()._triggerSound = (soundId, atTime, velocity) => {
    events.push({ soundId, atTime, velocity });
  };

  pe._processTick(0, ctx.currentTime);

  assert.equal(events.length, 1);
  assert.equal(events[0].soundId, 'snare');
  assert.equal(events[0].velocity, 0.35);
});

test('clearing the inspect source returns to Canvas-track playback', () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({
    notes: [{ pitch: 60, startTick: 0, durationTick: 120, velocity: 0.8 }],
  });
  const pe = new PlaybackEngine(transport, project);

  // First: arm inspect source with a DIFFERENT note so we can prove it
  // didn't fire while inspect was active.
  pe.setInspectSource({
    id: 'inspect-x',
    type: 'midi',
    durationTicks: 480,
    notes: [{ pitch: 80, startTick: 0, durationTick: 240, velocity: 0.8 }],
  });
  for (let tick = 0; tick < 240; tick++) pe._processTick(tick, ctx.currentTime + tick * 0.001);

  // Now clear inspect source and drive a tick that should hit the
  // Canvas track's note at tick 0.
  pe.setInspectSource(null);
  const canvasEvents = [];
  const synth = pe._getSynthForTrack(project.tracks[0]);
  pe._trackSynths.set('t1', { synth, instrumentId: 'modern_keys' });
  const orig = synth.noteOn.bind(synth);
  synth.noteOn = (pitch, vel, time) => { canvasEvents.push({ pitch, time }); return orig(pitch, vel, time); };

  pe._processTick(0, ctx.currentTime);

  assert.equal(canvasEvents.length, 1);
  assert.equal(canvasEvents[0].pitch, 60, 'Canvas-track note fires once inspect source is cleared');
});

test('live track volume is independent from preset gain and preserves zero', () => {
  freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const project = midiTrackProject({ notes: [] });
  project.tracks[0].volume = 0;
  const pe = new PlaybackEngine(transport, project);

  const synth = pe._getSynthForTrack(project.tracks[0]);
  assert.equal(synth._output.gain.value, synth.patch.gain, 'preset keeps its own output gain');
  assert.equal(synth._output._notenotesBus.level.gain.value, 0, 'track bus applies an intentional mute');

  project.tracks[0].volume = 0.45;
  pe.onTrackMixChanged(project.tracks[0].id);
  assert.equal(synth._output._notenotesBus.level.gain.value, 0.45);
});

test('audio clips are decoded ahead, owned by transport, and stopped by panic', async () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const snippet = {
    id: 'audio-1',
    type: 'audio',
    durationTicks: 1920,
    audioAssetId: 'asset-1',
  };
  const project = {
    snippets: [snippet],
    tracks: [{
      id: 'audio-track',
      type: 'audio',
      volume: 0,
      pan: -0.5,
      clips: [{ id: 'audio-clip', startBar: 0, snippet }],
    }],
  };
  const store = {
    async audioSnippetToArrayBuffer() { return new ArrayBuffer(44100 * 4); },
  };
  const pe = new PlaybackEngine(transport, project, store);
  await pe.prepareAudioAssets();

  pe._processTick(0, ctx.currentTime + 0.05);

  assert.equal(pe._activeAudioSources.size, 1);
  assert.equal(ctx.liveSourceCount('BufferSource'), 1);
  const bus = pe._trackAudioBuses.get('audio-track');
  assert.equal(bus._notenotesBus.level.gain.value, 0, 'audio tracks honor zero volume too');
  assert.equal(bus._notenotesBus.panner.pan.value, -0.5);

  pe.panic();
  assert.equal(pe._activeAudioSources.size, 0);
  assert.equal(ctx.liveSourceCount('BufferSource'), 0, 'panic stops the scheduled audio source');
});

test('an uncached audio clip is never started late after asynchronous decoding', async () => {
  const ctx = freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const snippet = { id: 'late-audio', type: 'audio', audioAssetId: 'late-asset' };
  let resolveBytes;
  const bytes = new Promise(resolve => { resolveBytes = resolve; });
  const store = { audioSnippetToArrayBuffer: () => bytes };
  const pe = new PlaybackEngine(transport, { tracks: [] }, store);

  const result = pe._playAudioClip(snippet, ctx.currentTime + 0.01);
  assert.equal(result, undefined, 'the scheduled callback returns without awaiting storage');
  assert.equal(ctx.createdCount('BufferSource'), 0);

  resolveBytes(new ArrayBuffer(44100 * 4));
  await Promise.all([...pe._audioBufferLoads.values()]);
  assert.equal(ctx.createdCount('BufferSource'), 0, 'load completion only warms the cache');

  pe._playAudioClip(snippet, ctx.currentTime + 0.1);
  assert.equal(ctx.createdCount('BufferSource'), 1, 'a later, correctly scheduled play uses the cache');
});

test('destroy unsubscribes PlaybackEngine from transport callbacks', () => {
  freshEngine();
  const transport = makeFakeTransport({ ticksPerBar: 1920 });
  const pe = new PlaybackEngine(transport, { tracks: [] });
  pe.init();
  assert.deepEqual(transport.listenerCounts(), { state: 1, tick: 1, loop: 1 });

  pe.destroy();
  assert.deepEqual(transport.listenerCounts(), { state: 0, tick: 0, loop: 0 });
});
