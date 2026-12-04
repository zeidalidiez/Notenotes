import { DRUM_KITS } from '../instruments/SketchKit.js';
import { PRESETS } from '../instruments/WebAudioSynth.js';
import { applyMasterGlue } from '../engine/MasterGlue.js';
import { secondsPerTickForMeter, ticksPerBarForMeter } from '../engine/Meter.js';
import { normalizeClipTimeScale } from '../engine/ClipTimeScale.js';
import { normalizeVelocityResponse } from '../engine/VelocityResponse.js';
import { normalizeStereoWidth, normalizeTrackPan, stereoGainsForPan } from '../engine/StereoWidth.js';
import { normalizeWavChannelMode } from './WavChannelMode.js';
import { fetchSamplePackAsset } from '../instruments/SamplePack.js';
import { recordedInstrumentId, resolveInstrumentDefinition } from '../engine/InstrumentRegistry.js';
import { renderPhraseSamples } from '../engine/offlineVoice.js';

const TICKS_PER_BEAT = 480;
const SAMPLE_RATE = 44100;

function hashSeed(value) {
  let text = '';
  try { text = JSON.stringify(value); } catch { text = String(value || 'notenotes'); }
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededRandom(seed) {
  let state = (Number(seed) >>> 0) || 0x6d2b79f5;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function exportRandom(options, source) {
  return options?.random || seededRandom(options?.seed ?? hashSeed(source));
}

const DEFAULT_EXPORT_PATCH = {
  name: 'Default',
  oscillator: { type: 'triangle', detune: 0 },
  oscillator2: null,
  envelope: { attack: 0.01, decay: 0.15, sustain: 0.6, release: 0.3 },
  filter: { type: 'lowpass', frequency: 8000, Q: 1 },
  gain: 0.5,
  drive: 0,
  filterEnv: null,
  vibrato: null,
  unison: null,
  keyTrack: 0,
  velocityResponse: null,
  stereoWidth: 0,
  schemaVersion: 1,
};

function secondsPerTickFor(projectOrSnippet = {}, bpm = 120) {
  return secondsPerTickForMeter(projectOrSnippet.meter || projectOrSnippet.timeSignature, bpm, TICKS_PER_BEAT);
}

function ticksPerBar(projectOrSnippet = {}) {
  return ticksPerBarForMeter(projectOrSnippet.meter || projectOrSnippet.timeSignature, TICKS_PER_BEAT);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeExportPatch(patch = {}) {
  return {
    ...DEFAULT_EXPORT_PATCH,
    ...patch,
    oscillator: { ...DEFAULT_EXPORT_PATCH.oscillator, ...(patch.oscillator || {}) },
    oscillator2: patch.oscillator2 ? { ...patch.oscillator2 } : null,
    envelope: { ...DEFAULT_EXPORT_PATCH.envelope, ...(patch.envelope || {}) },
    filter: { ...DEFAULT_EXPORT_PATCH.filter, ...(patch.filter || {}) },
    filterEnv: patch.filterEnv ? { ...patch.filterEnv } : null,
    vibrato: patch.vibrato ? { ...patch.vibrato } : null,
    unison: patch.unison ? { ...patch.unison } : null,
    keyTrack: Number(patch.keyTrack) || 0,
    velocityResponse: patch.velocityResponse ? normalizeVelocityResponse(patch.velocityResponse) : null,
    stereoWidth: normalizeStereoWidth(patch.stereoWidth || 0),
    schemaVersion: patch.schemaVersion || 1,
  };
}

function isStereoBuffer(samples) {
  return !!samples && !!samples.left && !!samples.right;
}

function sampleLength(samples) {
  return isStereoBuffer(samples) ? samples.length : samples?.length || 0;
}

function ensureLength(samples, seconds, stereo = false) {
  const length = Math.max(1, Math.ceil(seconds * SAMPLE_RATE));
  if (isStereoBuffer(samples)) {
    return samples.length >= length ? samples : {
      left: ensureLength(samples.left, seconds),
      right: ensureLength(samples.right, seconds),
      length,
    };
  }
  if (stereo) return { left: new Float32Array(length), right: new Float32Array(length), length };
  return samples?.length >= length ? samples : new Float32Array(length);
}

function withWavChannelMode(samples, mode = 'auto') {
  const channelMode = normalizeWavChannelMode(mode);
  if (channelMode === 'auto') return samples;
  const length = sampleLength(samples);
  if (channelMode === 'mono') {
    if (!isStereoBuffer(samples)) return samples;
    const mono = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      mono[i] = ((samples.left[i] || 0) + (samples.right[i] || 0)) * 0.5;
    }
    return mono;
  }
  if (isStereoBuffer(samples)) return samples;
  const stereo = ensureLength(null, length / SAMPLE_RATE, true);
  for (let i = 0; i < length; i++) {
    const sample = samples[i] || 0;
    stereo.left[i] = sample;
    stereo.right[i] = sample;
  }
  return stereo;
}

function mixSample(buffer, index, value, pan = 0) {
  if (isStereoBuffer(buffer)) {
    if (index >= 0 && index < buffer.length) {
      const gains = stereoGainsForPan(pan);
      buffer.left[index] += value * gains.left;
      buffer.right[index] += value * gains.right;
    }
    return;
  }
  if (index >= 0 && index < buffer.length) {
    buffer[index] += value;
  }
}

function traitAmount(traits, id) {
  if (traits?.[id]?.enabled === false) return 0;
  return Math.max(0, Math.min(1, traits?.[id]?.amount || 0));
}

function hasToneTraits(traits = {}) {
  return ['crush', 'echo', 'space', 'wobble', 'drive', 'noise'].some(id => traitAmount(traits, id) > 0);
}

function hasSnippetTone(snippet, fallbackTraits = {}) {
  return hasToneTraits(fallbackTraits)
    || hasToneTraits(snippet?.soundTraits)
    || (snippet?.notes || []).some(note => hasToneTraits(note.soundTraits))
    || (snippet?.hits || []).some(hit => hasToneTraits(hit.soundTraits));
}

function clampGain(value, fallback = 1) {
  const gain = Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.min(1.5, gain));
}

function mixBuffer(target, source, startSec = 0, gain = 1, pan = 0) {
  const offset = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
  const length = sampleLength(source);
  const trackPan = normalizeTrackPan(pan);
  for (let i = 0; i < length; i++) {
    if (isStereoBuffer(source)) {
      if (isStereoBuffer(target)) {
        if (trackPan) {
          const mono = ((source.left[i] || 0) + (source.right[i] || 0)) * 0.5;
          mixSample(target, offset + i, mono * gain, trackPan);
        } else {
          mixSample(target.left, offset + i, source.left[i] * gain);
          mixSample(target.right, offset + i, source.right[i] * gain);
        }
      } else {
        mixSample(target, offset + i, ((source.left[i] || 0) + (source.right[i] || 0)) * 0.5 * gain);
      }
    } else {
      mixSample(target, offset + i, source[i] * gain, trackPan);
    }
  }
}


async function mixRenderedVoices(target, phrase, startSec = 0) {
  const rendered = await renderPhraseSamples({
    ...phrase,
    durationSec: phrase.durationSec || (sampleLength(target) / SAMPLE_RATE - startSec),
  });
  mixBuffer(target, rendered, startSec);
}

function timedNotes(snippet, secPerTick, timeScale, gain = 1) {
  return (snippet.notes || []).map(note => ({
    pitch: note.pitch ?? 60,
    velocity: (note.velocity ?? 0.8) * gain,
    time: (note.startTick ?? 0) * secPerTick * timeScale,
    duration: Math.max(secPerTick, (note.durationTick ?? TICKS_PER_BEAT) * secPerTick * timeScale),
  }));
}

function timedBends(snippet, secPerTick, timeScale) {
  return (snippet.modulation || []).map(point => ({
    time: (point.tick || 0) * secPerTick * timeScale,
    cents: (point.pitchBend || 0) * 200,
  }));
}

function timedHits(snippet, secPerTick, timeScale, gain = 1) {
  return (snippet.hits || []).map(hit => ({
    type: hit.type || 'kick',
    velocity: (hit.velocity ?? 0.8) * gain,
    time: (hit.startTick ?? 0) * secPerTick * timeScale,
  }));
}

function samplePatchFromMeta(meta = {}) {
  return {
    type: 'sample',
    name: meta.name || 'Sample',
    playbackMode: meta.playbackMode || 'oneShot',
    gain: meta.gain ?? 0.5,
    filter: meta.filter || { type: 'lowpass', frequency: 12000, Q: 0.7 },
    envelope: {
      attack: meta.attack ?? meta.envelope?.attack ?? 0.002,
      decay: meta.decay ?? meta.envelope?.decay ?? 0.08,
      sustain: meta.sustain ?? meta.envelope?.sustain ?? 0.85,
      release: meta.release ?? meta.envelope?.release ?? 0.3,
    },
    rootMidi: meta.rootMidi ?? 60,
  };
}

async function renderDrumVoices(target, snippet, startSec, bpm, traits = {}, gain = 1, options = {}) {
  const sourceBpm = options.useSnippetBpm === false ? bpm : (snippet.bpm ?? bpm);
  const secPerTick = secondsPerTickFor(snippet, sourceBpm);
  const timeScale = normalizeClipTimeScale(options.timeScale);
  await mixRenderedVoices(target, {
    durationSec: Math.max(0.05, sampleLength(target) / SAMPLE_RATE - startSec),
    hits: timedHits(snippet, secPerTick, timeScale, 1),
    kitId: options.kitId || 'classic',
    traits,
    pan: options.pan || 0,
    gain: clampGain(gain),
    random: options.random,
  }, startSec);
}

async function renderMidiWithTone(target, snippet, startSec, bpm, baseTraits = {}, gain = 1, options = {}) {
  const sourceBpm = options.useSnippetBpm === false ? bpm : (snippet.bpm ?? bpm);
  const secPerTick = secondsPerTickFor(snippet, sourceBpm);
  const timeScale = normalizeClipTimeScale(options.timeScale);
  const renderGain = clampGain(gain);
  const patch = normalizeExportPatch(options.patch || PRESETS.chip_lead);
  await mixRenderedVoices(target, {
    durationSec: Math.max(0.05, sampleLength(target) / SAMPLE_RATE - startSec),
    patch,
    traits: baseTraits,
    pan: options.pan || 0,
    gain: renderGain,
    random: options.random,
    notes: timedNotes(snippet, secPerTick, timeScale, 1),
    bends: timedBends(snippet, secPerTick, timeScale),
    sampleBuffer: options.sampleBuffer || null,
    sampleMap: options.sampleMap || null,
  }, startSec);
}

function patchForSnippetExport(snippet, options = {}) {
  if (options.patch) return options.patch;
  if (snippet?.patchRecorded?.patchSnapshot) return snippet.patchRecorded.patchSnapshot;
  const recordedId = snippet?.patchRecorded?.instrumentId || snippet?.instrumentId || snippet?.patchId;
  return PRESETS[recordedId] || PRESETS.chip_lead;
}

function audioSource(snippet) {
  return snippet?.audioDataUrl || snippet?.audioUrl || '';
}

async function decodeAudioSnippet(snippet, options = {}) {
  const source = audioSource(snippet);
  if (!source && !snippet?.audioAssetId) {
    if (options.stats) options.stats.skippedAudio = (options.stats.skippedAudio || 0) + 1;
    return null;
  }
  try {
    let arrayBuffer = null;
    if (options.store?.audioSnippetToArrayBuffer) {
      arrayBuffer = await options.store.audioSnippetToArrayBuffer(snippet);
    } else if (source && !source.startsWith('blob:')) {
      const response = await fetch(source);
      arrayBuffer = await response.arrayBuffer();
    }
    if (!arrayBuffer) {
      if (options.stats) options.stats.skippedAudio = (options.stats.skippedAudio || 0) + 1;
      return null;
    }
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(1, 1, SAMPLE_RATE);
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } catch (err) {
    console.warn('[WavExporter] Skipping unavailable audio snippet:', snippet?.name || snippet?.id, err);
    if (options.stats) options.stats.skippedAudio = (options.stats.skippedAudio || 0) + 1;
    return null;
  }
}

function mixAudioBuffer(target, decoded, startSec, gain = 1, timeScale = 1, pan = 0) {
  if (!decoded) return;
  const offset = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
  const channels = decoded.numberOfChannels || 1;
  const renderGain = clampGain(gain);
  const scale = normalizeClipTimeScale(timeScale);
  const outputLength = Math.max(1, Math.floor(decoded.length * scale * (SAMPLE_RATE / decoded.sampleRate)));
  const trackPan = normalizeTrackPan(pan);
  if (isStereoBuffer(target) && channels >= 2 && trackPan === 0) {
    const left = decoded.getChannelData(0);
    const right = decoded.getChannelData(1);
    for (let i = 0; i < outputLength; i++) {
      const sourceIndex = (i / scale) * (decoded.sampleRate / SAMPLE_RATE);
      const i0 = Math.floor(sourceIndex);
      if (i0 >= left.length) break;
      const i1 = Math.min(left.length - 1, i0 + 1);
      const frac = sourceIndex - i0;
      const leftSample = (left[i0] || 0) * (1 - frac) + (left[i1] || 0) * frac;
      const rightSample = (right[i0] || 0) * (1 - frac) + (right[i1] || 0) * frac;
      mixSample(target.left, offset + i, leftSample * 0.7 * renderGain);
      mixSample(target.right, offset + i, rightSample * 0.7 * renderGain);
    }
    return;
  }
  for (let ch = 0; ch < channels; ch++) {
    const data = decoded.getChannelData(ch);
    const channelGain = (0.7 * renderGain) / channels;
    for (let i = 0; i < outputLength; i++) {
      const sourceIndex = (i / scale) * (decoded.sampleRate / SAMPLE_RATE);
      const i0 = Math.floor(sourceIndex);
      if (i0 >= data.length) break;
      const i1 = Math.min(data.length - 1, i0 + 1);
      const frac = sourceIndex - i0;
      const sample = (data[i0] || 0) * (1 - frac) + (data[i1] || 0) * frac;
      mixSample(target, offset + i, sample * channelGain, pan);
    }
  }
}

async function decodeCustomInstrument(instrument, options = {}) {
  if (!instrument?.audioAssetId || !options.store?.getAudioAssetBlob) return null;
  try {
    const blob = await options.store.getAudioAssetBlob(instrument.audioAssetId);
    if (!blob) return null;
    const arrayBuffer = await blob.arrayBuffer();
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(1, 1, SAMPLE_RATE);
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } catch (err) {
    console.warn('[WavExporter] Custom instrument decode failed:', instrument?.name || instrument?.id, err);
    return null;
  }
}

function customInstrumentForTrack(project, track) {
  const id = track?.instrumentId || '';
  if (!id.startsWith('custom:')) return null;
  return (project?.settings?.customInstruments || [])
    .find(instrument => instrument.id === id.slice(7) && instrument.type === 'patch') || null;
}

function builtinInstrumentId(track) {
  const id = track?.instrumentId || '';
  return id.startsWith('builtin:') ? id.slice(8) : null;
}

/** Fetch + decode a bundled CC0 sample pack's zones for offline export. */
async function decodeBuiltinInstrument(id) {
  try {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(1, 1, SAMPLE_RATE);
    const manifest = await (await fetchSamplePackAsset(`${id}/manifest.json`)).json();
    const zones = [];
    for (const z of manifest.zones || []) {
      const res = await fetchSamplePackAsset(`${id}/${z.file}`);
      const decoded = await ctx.decodeAudioData(await res.arrayBuffer());
      zones.push({ rootMidi: z.midi, decoded });
    }
    zones.sort((a, b) => a.rootMidi - b.rootMidi);
    if (!zones.length) return null;
    const brightness = manifest.brightness ?? 0.8;
    const meta = {
      name: manifest.name,
      playbackMode: manifest.playbackMode || 'oneShot',
      gain: manifest.gain ?? 0.5,
      brightness,
      attack: manifest.envelope?.attack ?? 0.002,
      release: manifest.envelope?.release ?? 0.3,
      filter: { type: 'lowpass', frequency: 1200 + brightness * 12000, Q: 0.7 },
    };
    return { meta, zones };
  } catch (err) {
    console.warn('[WavExporter] Built-in instrument decode failed:', id, err);
    return null;
  }
}


function normalize(buffer, targetPeak = 0.98) {
  let peak = 0;
  if (isStereoBuffer(buffer)) {
    for (let i = 0; i < buffer.length; i++) {
      peak = Math.max(peak, Math.abs(buffer.left[i] || 0), Math.abs(buffer.right[i] || 0));
    }
  } else {
    for (let i = 0; i < buffer.length; i++) peak = Math.max(peak, Math.abs(buffer[i]));
  }
  if (peak <= targetPeak) return buffer;
  const gain = targetPeak / peak;
  if (isStereoBuffer(buffer)) {
    for (let i = 0; i < buffer.length; i++) {
      buffer.left[i] *= gain;
      buffer.right[i] *= gain;
    }
  } else {
    for (let i = 0; i < buffer.length; i++) buffer[i] *= gain;
  }
  return buffer;
}

function encodeWav(samples) {
  // Mix into floating-point headroom without clipping individual additions.
  // Bring dense arrangements into the master shaper's designed input range
  // once, then apply glue and a final safety normalization.
  normalize(samples, 0.98);
  applyMasterGlue(samples);
  normalize(samples, 0.98);
  const channels = isStereoBuffer(samples) ? 2 : 1;
  const frameCount = sampleLength(samples);
  const bytesPerSample = 2;
  const blockAlign = bytesPerSample * channels;
  const dataSize = frameCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  let offset = 0;
  const writeString = (s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset++, s.charCodeAt(i));
  };

  writeString('RIFF');
  view.setUint32(offset, 36 + dataSize, true); offset += 4;
  writeString('WAVE');
  writeString('fmt ');
  view.setUint32(offset, 16, true); offset += 4;
  view.setUint16(offset, 1, true); offset += 2;
  view.setUint16(offset, channels, true); offset += 2;
  view.setUint32(offset, SAMPLE_RATE, true); offset += 4;
  view.setUint32(offset, SAMPLE_RATE * blockAlign, true); offset += 4;
  view.setUint16(offset, blockAlign, true); offset += 2;
  view.setUint16(offset, 16, true); offset += 2;
  writeString('data');
  view.setUint32(offset, dataSize, true); offset += 4;

  for (let i = 0; i < frameCount; i++) {
    if (isStereoBuffer(samples)) {
      const left = Math.max(-1, Math.min(1, samples.left[i] || 0));
      const right = Math.max(-1, Math.min(1, samples.right[i] || 0));
      view.setInt16(offset, left < 0 ? left * 0x8000 : left * 0x7fff, true); offset += 2;
      view.setInt16(offset, right < 0 ? right * 0x8000 : right * 0x7fff, true); offset += 2;
    } else {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true); offset += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export async function snippetToWavBlob(snippet, project = {}, options = {}) {
  const random = exportRandom(options, { snippet, projectBpm: project?.bpm });
  const bpm = snippet?.bpm || project?.bpm || 120;
  const traits = snippet?.soundTraits || project?.settings?.soundTraits || {};
  const channelMode = normalizeWavChannelMode(options.channelMode, 'auto');
  const toneTail = (snippet?.type === 'midi' || snippet?.type === 'drum') && hasSnippetTone(snippet, traits) ? 3 : 0.75;
  let durationSec = Math.max(1, (snippet?.durationTicks || ticksPerBar(snippet)) * secondsPerTickFor(snippet, bpm)) + toneTail;
  let decoded = null;
  let customDecoded = null;
  let builtinPack = null;
  const instrumentId = snippet?.type === 'midi' ? recordedInstrumentId(snippet) : null;
  const instrument = instrumentId ? resolveInstrumentDefinition(instrumentId, project) : null;
  if (snippet?.type === 'audio') {
    decoded = await decodeAudioSnippet(snippet, options);
    if (!decoded) throw new Error('Audio recording is unavailable');
    durationSec = Math.max(durationSec, decoded?.duration || 0);
  } else if (snippet?.type === 'midi' && instrument?.customInstrument) {
    customDecoded = await decodeCustomInstrument(instrument.customInstrument, options);
    if (!customDecoded) throw new Error('Custom instrument audio is unavailable');
    durationSec = Math.max(durationSec, customDecoded.duration + toneTail);
  } else if (snippet?.type === 'midi' && instrument?.samplePackId) {
    builtinPack = await decodeBuiltinInstrument(instrument.samplePackId);
    if (!builtinPack) throw new Error('Built-in instrument audio is unavailable');
    const longest = Math.max(...builtinPack.zones.map(zone => zone.decoded.duration || 0), 0.5);
    durationSec = Math.max(durationSec, longest + toneTail);
  }
  const patch = snippet?.type === 'midi' ? patchForSnippetExport(snippet, options) : null;
  const autoStereo = normalizeStereoWidth(patch?.stereoWidth || 0) > 0
    || (decoded?.numberOfChannels || 0) > 1
    || (customDecoded?.numberOfChannels || 0) > 1
    || normalizeTrackPan(options.pan) !== 0;
  const samples = ensureLength(null, durationSec, channelMode === 'stereo' || (channelMode === 'auto' && autoStereo));
  if (decoded) mixAudioBuffer(samples, decoded, 0, 1, 1, options.pan || 0);
  else if (builtinPack) {
    await renderMidiWithTone(samples, snippet || {}, 0, bpm, traits, 1, {
      patch: samplePatchFromMeta(builtinPack.meta),
      sampleMap: builtinPack.zones.map(zone => ({ rootMidi: zone.rootMidi, buffer: zone.decoded })),
      pan: options.pan || 0,
      random,
    });
  } else if (customDecoded) {
    await renderMidiWithTone(samples, snippet || {}, 0, bpm, traits, 1, {
      patch: samplePatchFromMeta(instrument.customInstrument),
      sampleBuffer: customDecoded,
      pan: options.pan || 0,
      random,
    });
  }
  else if (snippet?.type === 'midi') {
    await renderMidiWithTone(samples, snippet || {}, 0, bpm, traits, 1, { patch, pan: options.pan || 0, random });
  } else {
    const kitId = recordedInstrumentId(snippet, 'classic');
    if (snippet?.type === 'drum' && kitId !== 'kit' && !DRUM_KITS[kitId]) {
      throw new Error('Recorded drum kit is unavailable');
    }
    await renderDrumVoices(samples, snippet || {}, 0, bpm, traits, 1, { pan: options.pan || 0, kitId, random });
  }
  return encodeWav(withWavChannelMode(samples, channelMode));
}

export async function debugRenderBuiltInPatchWav(presetId = 'chip_lead', options = {}) {
  const patch = PRESETS[presetId] || PRESETS.chip_lead;
  const midi = options.midi ?? 60;
  const durationSec = options.durationSec || 1.5;
  const traits = options.traits || {};
  const samples = ensureLength(null, durationSec + 2.2, normalizeStereoWidth(patch.stereoWidth || 0) > 0 || normalizeTrackPan(options.pan) !== 0);
  const random = exportRandom(options, { presetId, midi, durationSec });
  await mixRenderedVoices(samples, {
    durationSec: sampleLength(samples) / SAMPLE_RATE,
    patch,
    traits,
    pan: options.pan ?? 0,
    random,
    notes: [{ pitch: midi, velocity: options.velocity ?? 0.85, time: 0, duration: durationSec }],
  });
  return encodeWav(samples);
}

export async function debugRenderAllBuiltInPatchWavs(options = {}) {
  const entries = await Promise.all(Object.keys(PRESETS).map(async id => [id, await debugRenderBuiltInPatchWav(id, options)]));
  return Object.fromEntries(entries);
}

export async function projectToWavBlob(project, options = {}) {
  const random = exportRandom(options, project);
  const bpm = project?.bpm || 120;
  const channelMode = normalizeWavChannelMode(options.channelMode, 'stereo');
  const secPerTick = secondsPerTickFor(project, bpm);
  const barTicks = ticksPerBar(project);
  const hasSolo = (project?.tracks || []).some(track => track.solo);
  const audibleTracks = (project?.tracks || []).filter(track => !track.muted && (!hasSolo || track.solo));
  const jobs = [];
  let maxSec = barTicks * secPerTick;

  for (const track of audibleTracks) {
    const trackType = track.type || (track.instrumentId === 'kit' || DRUM_KITS[track.instrumentId] ? 'drum' : 'midi');
    const kitId = trackType === 'drum' && DRUM_KITS[track.instrumentId] ? track.instrumentId : 'classic';
    const gain = clampGain(track.volume, 1);
    for (const clip of track.clips || []) {
      const snippet = clip.snippet;
      if (!snippet) continue;
      if (trackType === 'audio' && snippet.type !== 'audio') {
        if (options.stats) options.stats.skippedMismatchedClips = (options.stats.skippedMismatchedClips || 0) + 1;
        continue;
      }
      if (trackType === 'drum' && snippet.type !== 'drum') {
        if (options.stats) options.stats.skippedMismatchedClips = (options.stats.skippedMismatchedClips || 0) + 1;
        continue;
      }
      if (trackType === 'midi' && snippet.type !== 'midi') {
        if (options.stats) options.stats.skippedMismatchedClips = (options.stats.skippedMismatchedClips || 0) + 1;
        continue;
      }

      const startSec = (clip.startBar || 0) * barTicks * secPerTick;
      const timeScale = normalizeClipTimeScale(clip.timeScale);
      const durationSec = (snippet.durationTicks || barTicks) * secPerTick * timeScale;
      const traits = clip.soundTraits || snippet.soundTraits || project?.settings?.soundTraits || {};
      const customInstrument = trackType === 'midi' ? customInstrumentForTrack(project, track) : null;
      const builtinId = trackType === 'midi' && !customInstrument ? builtinInstrumentId(track) : null;
      const patch = trackType === 'midi' && !customInstrument && !builtinId ? (PRESETS[track.instrumentId] || PRESETS.chip_lead) : null;
      const pan = normalizeTrackPan(track.pan);
      const job = { trackType, snippet, startSec, durationSec, gain, traits, customInstrument, builtinId, patch, kitId, timeScale, pan };

      if (snippet.type === 'audio') {
        job.decoded = await decodeAudioSnippet(snippet, options);
        if (!job.decoded) continue;
        job.durationSec = Math.max(durationSec, (job.decoded.duration || 0) * timeScale);
      }
      if (customInstrument) {
        job.customDecoded = await decodeCustomInstrument(customInstrument, options);
        if (job.customDecoded) {
          job.durationSec = Math.max(job.durationSec, durationSec + Math.min(8, job.customDecoded.duration * 2));
        }
      }
      if (builtinId) {
        job.builtinPack = await decodeBuiltinInstrument(builtinId);
        if (job.builtinPack) {
          const longest = Math.max(...job.builtinPack.zones.map(z => z.decoded.duration || 0), 0.5);
          job.durationSec = Math.max(job.durationSec, durationSec + Math.min(8, longest * 2));
        }
      }

      jobs.push(job);
      maxSec = Math.max(maxSec, startSec + job.durationSec);
    }
  }

  const hasAnyClipTone = jobs.some(job => hasSnippetTone(job.snippet, job.traits));
  const samples = ensureLength(null, maxSec + (hasAnyClipTone ? 3 : 1), channelMode !== 'mono');
  if (options.stats) options.stats.renderedClips = jobs.length;

  for (const job of jobs) {
    const { trackType, snippet, startSec, gain, traits, pan } = job;
    if (snippet.type === 'audio') {
      mixAudioBuffer(samples, job.decoded, startSec, gain, job.timeScale, pan);
    } else if (trackType === 'midi' && snippet.type === 'midi') {
      if (job.builtinPack) {
        await renderMidiWithTone(samples, snippet, startSec, bpm, traits, gain, {
          useSnippetBpm: false,
          patch: samplePatchFromMeta(job.builtinPack.meta),
          sampleMap: job.builtinPack.zones.map(zone => ({ rootMidi: zone.rootMidi, buffer: zone.decoded })),
          timeScale: job.timeScale,
          pan,
          random,
        });
      } else if (job.customInstrument && job.customDecoded) {
        await renderMidiWithTone(samples, snippet, startSec, bpm, traits, gain, {
          useSnippetBpm: false,
          patch: samplePatchFromMeta(job.customInstrument),
          sampleBuffer: job.customDecoded,
          timeScale: job.timeScale,
          pan,
          random,
        });
      } else {
        await renderMidiWithTone(samples, snippet, startSec, bpm, traits, gain, { useSnippetBpm: false, patch: job.patch, timeScale: job.timeScale, pan, random });
      }
    } else {
      await renderDrumVoices(samples, snippet, startSec, bpm, traits, gain, { useSnippetBpm: false, kitId: job.kitId, timeScale: job.timeScale, pan, random });
    }
  }

  return encodeWav(withWavChannelMode(samples, channelMode));
}
