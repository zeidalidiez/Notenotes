/**
 * OfflineAudioContext stand-in for environments without the Web Audio API
 * (Node unit tests). The browser uses the native OfflineAudioContext. Voice
 * code only sees the BaseAudioContext surface either way.
 */

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function mono(sample) {
  if (typeof sample === 'number') return sample;
  if (!sample) return 0;
  return ((sample.l || 0) + (sample.r || 0)) * 0.5;
}

function stereo(sample) {
  if (typeof sample === 'number') return { l: sample, r: sample };
  return { l: sample?.l || 0, r: sample?.r || 0 };
}

class AudioParamShim {
  constructor(context, defaultValue) {
    this.context = context;
    this.defaultValue = defaultValue;
    this.events = [];
    this.sources = [];
    this._value = defaultValue;
  }

  _insert(event) {
    this.events.push(event);
    this.events.sort((a, b) => a.time - b.time);
  }

  valueAt(time) {
    let value = this.defaultValue;
    const events = this.events;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.time > time) break;
      const next = events[i + 1];
      if (event.type === 'set') {
        value = event.value;
        if (next && time < next.time && next.time > event.time) {
          const u = (time - event.time) / (next.time - event.time);
          if (next.type === 'linear') return value + (next.value - value) * u;
          if (next.type === 'expo') {
            const from = Math.max(1e-5, Math.abs(value));
            const to = Math.max(1e-5, Math.abs(next.value));
            return Math.sign(next.value || 1) * from * Math.pow(to / from, u);
          }
        }
      } else if (event.type === 'target') {
        const tc = Math.max(1e-4, event.tc);
        value = event.value + (event.from - event.value) * Math.exp(-(time - event.time) / tc);
      } else if (event.type === 'curve') {
        const local = time - event.time;
        if (local >= event.duration) value = event.curve[event.curve.length - 1] || 0;
        else if (local >= 0) {
          const x = (local / event.duration) * (event.curve.length - 1);
          const i0 = clamp(Math.floor(x), 0, event.curve.length - 1);
          const i1 = Math.min(event.curve.length - 1, i0 + 1);
          const frac = x - i0;
          value = event.curve[i0] * (1 - frac) + event.curve[i1] * frac;
        }
      } else if (event.type === 'linear' || event.type === 'expo') {
        value = event.value;
      }
      if (!next || time < next.time) return value;
    }
    return value;
  }

  signalAt(frame) {
    let value = this.valueAt(frame / this.context.sampleRate);
    for (const source of this.sources) value += mono(this.context._pull(source, frame));
    return value;
  }

  set value(next) { this.setValueAtTime(next, this.context.currentTime); }
  get value() { return this.valueAt(this.context.currentTime); }

  setValueAtTime(value, time) { this._insert({ type: 'set', time, value }); return this; }
  linearRampToValueAtTime(value, time) { this._insert({ type: 'linear', time, value }); return this; }
  exponentialRampToValueAtTime(value, time) { this._insert({ type: 'expo', time, value }); return this; }
  setTargetAtTime(value, time, tc) {
    this._insert({ type: 'target', time, value, tc, from: this.valueAt(time) });
    return this;
  }
  setValueCurveAtTime(curve, time, duration) {
    this._insert({ type: 'curve', time, duration: Math.max(1e-4, duration), curve });
    return this;
  }
  cancelScheduledValues(time) {
    this.events = this.events.filter(event => event.time < time);
    return this;
  }
  cancelAndHoldAtTime(time) {
    const held = this.valueAt(time);
    this.cancelScheduledValues(time);
    this.setValueAtTime(held, time);
    return this;
  }
}

class AudioNodeShim {
  constructor(context) {
    this.context = context;
    this.inputs = [];
    this._frame = -1;
    this._sample = 0;
    this._last = 0;
    this._visiting = false;
    context._nodes.push(this);
  }

  connect(dest) {
    if (dest instanceof AudioParamShim) dest.sources.push(this);
    else dest.inputs.push(this);
    return dest;
  }

  disconnect() {
    for (const node of this.context._nodes) node.inputs = node.inputs.filter(input => input !== this);
    for (const node of this.context._nodes) {
      for (const key of Object.keys(node)) {
        const value = node[key];
        if (value instanceof AudioParamShim) value.sources = value.sources.filter(source => source !== this);
      }
    }
  }

  addEventListener() {}
  removeEventListener() {}
}

class GainNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this.gain = new AudioParamShim(context, 1);
  }

  _render(frame) {
    const gain = this.gain.signalAt(frame);
    const sum = this.inputs.reduce((acc, input) => {
      const sample = stereo(this.context._pull(input, frame));
      acc.l += sample.l;
      acc.r += sample.r;
      return acc;
    }, { l: 0, r: 0 });
    return { l: sum.l * gain, r: sum.r * gain };
  }
}

class OscillatorNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this.type = 'sine';
    this.frequency = new AudioParamShim(context, 440);
    this.detune = new AudioParamShim(context, 0);
    this._phase = 0;
    this._start = Infinity;
    this._stop = Infinity;
  }

  start(when = 0) { this._start = when; }
  stop(when = 0) { this._stop = when; }

  _wave(phase) {
    const p = phase - Math.floor(phase);
    if (this.type === 'square') return p < 0.5 ? 1 : -1;
    if (this.type === 'sawtooth') return 2 * p - 1;
    if (this.type === 'triangle') return 1 - 4 * Math.abs(p - 0.5);
    return Math.sin(2 * Math.PI * p);
  }

  _render(frame) {
    const time = frame / this.context.sampleRate;
    if (time < this._start || time >= this._stop) return 0;
    const hz = this.frequency.signalAt(frame) * Math.pow(2, this.detune.signalAt(frame) / 1200);
    this._phase += hz / this.context.sampleRate;
    return this._wave(this._phase);
  }
}

class BiquadFilterNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this.type = 'lowpass';
    this.frequency = new AudioParamShim(context, 350);
    this.Q = new AudioParamShim(context, 1);
    this.gain = new AudioParamShim(context, 0);
    this._z1 = 0;
    this._z2 = 0;
    this._coeffKey = '';
    this._coeff = null;
  }

  _coefficients(freq, q) {
    const sampleRate = this.context.sampleRate;
    const w0 = 2 * Math.PI * clamp(freq, 10, sampleRate * 0.49) / sampleRate;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(0.0001, q));
    let b0;
    let b1;
    let b2;
    const a0 = 1 + alpha;
    const a1 = -2 * cos;
    const a2 = 1 - alpha;
    if (this.type === 'highpass') {
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = b0;
    } else if (this.type === 'bandpass') {
      b0 = alpha; b1 = 0; b2 = -alpha;
    } else {
      b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = b0;
    }
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }

  _render(frame) {
    const input = mono(this.inputs.reduce((sum, item) => sum + mono(this.context._pull(item, frame)), 0));
    const freq = this.frequency.signalAt(frame);
    const q = this.Q.signalAt(frame);
    const key = `${this.type}:${freq.toFixed(2)}:${q.toFixed(3)}`;
    if (key !== this._coeffKey) {
      this._coeff = this._coefficients(freq, q);
      this._coeffKey = key;
    }
    const c = this._coeff;
    const output = c.b0 * input + this._z1;
    this._z1 = c.b1 * input - c.a1 * output + this._z2;
    this._z2 = c.b2 * input - c.a2 * output;
    return output;
  }
}

class WaveShaperNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this.curve = null;
    this.oversample = 'none';
  }

  _render(frame) {
    const input = clamp(mono(this.inputs.reduce((sum, item) => sum + mono(this.context._pull(item, frame)), 0)), -1, 1);
    const curve = this.curve;
    if (!curve?.length) return input;
    const x = ((input + 1) / 2) * (curve.length - 1);
    const i0 = clamp(Math.floor(x), 0, curve.length - 1);
    const i1 = Math.min(curve.length - 1, i0 + 1);
    const frac = x - i0;
    return curve[i0] * (1 - frac) + curve[i1] * frac;
  }
}

class AudioBufferShim {
  constructor(channels, length, sampleRate) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._channels = Array.from({ length: channels }, () => new Float32Array(length));
  }

  getChannelData(channel) { return this._channels[channel]; }
}

class BufferSourceNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this.buffer = null;
    this.loop = false;
    this.playbackRate = new AudioParamShim(context, 1);
    this._pos = 0;
    this._start = Infinity;
    this._stop = Infinity;
    this._started = false;
  }

  start(when = 0) { this._start = when; }
  stop(when = 0) { this._stop = when; }

  _render(frame) {
    const time = frame / this.context.sampleRate;
    const data = this.buffer?.getChannelData?.(0);
    if (!data || time < this._start || time >= this._stop) return 0;
    if (!this._started) {
      this._started = true;
      this._pos = 0;
    }
    const index = Math.floor(this._pos);
    const output = data[this.loop ? ((index % data.length) + data.length) % data.length : index] || 0;
    this._pos += this.playbackRate.signalAt(frame);
    if (!this.loop && this._pos >= data.length) this._stop = time;
    return output;
  }
}

class StereoPannerNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this.pan = new AudioParamShim(context, 0);
  }

  _render(frame) {
    const input = mono(this.inputs.reduce((sum, item) => sum + mono(this.context._pull(item, frame)), 0));
    const pan = clamp(this.pan.signalAt(frame), -1, 1);
    const angle = (pan + 1) * Math.PI / 4;
    return { l: input * Math.cos(angle), r: input * Math.sin(angle) };
  }
}

class DelayNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this.delayTime = new AudioParamShim(context, 0);
    this._history = new Float32Array(Math.max(1, context.length + 8));
  }

  _render(frame) {
    const input = mono(this.inputs.reduce((sum, item) => sum + mono(this.context._pull(item, frame)), 0));
    this._history[frame] = input;
    const delay = Math.round(clamp(this.delayTime.signalAt(frame), 0, 4) * this.context.sampleRate);
    return delay > 0 && frame - delay >= 0 ? this._history[frame - delay] : 0;
  }
}

class ConvolverNodeShim extends AudioNodeShim {
  constructor(context) {
    super(context);
    this._taps = [];
    this._history = new Float32Array(Math.max(1, context.length + 8));
  }

  set buffer(value) {
    this._buffer = value;
    const data = value?.getChannelData?.(0);
    this._taps = [];
    if (!data?.length) return;
    const step = Math.max(1, Math.floor(data.length / 32));
    for (let i = 0; i < data.length && this._taps.length < 32; i += step) {
      let gain = 0;
      const count = Math.min(step, data.length - i);
      for (let j = 0; j < count; j++) gain += data[i + j];
      this._taps.push({ at: i, gain: gain / count });
    }
  }

  _render(frame) {
    const input = mono(this.inputs.reduce((sum, item) => sum + mono(this.context._pull(item, frame)), 0));
    this._history[frame] = input;
    let output = 0;
    for (const tap of this._taps) {
      const index = frame - tap.at;
      if (index >= 0) output += this._history[index] * tap.gain;
    }
    return output;
  }
}

class DestinationShim extends AudioNodeShim {
  _render(frame) {
    return this.inputs.reduce((sum, input) => {
      const sample = stereo(this.context._pull(input, frame));
      sum.l += sample.l;
      sum.r += sample.r;
      return sum;
    }, { l: 0, r: 0 });
  }
}

export class ShimOfflineAudioContext {
  constructor(channels, length, sampleRate) {
    this.sampleRate = sampleRate;
    this.length = length;
    this.currentTime = 0;
    this.state = 'suspended';
    this._channels = channels;
    this._nodes = [];
    this.destination = new DestinationShim(this);
  }

  createGain() { return new GainNodeShim(this); }
  createOscillator() { return new OscillatorNodeShim(this); }
  createBiquadFilter() { return new BiquadFilterNodeShim(this); }
  createWaveShaper() { return new WaveShaperNodeShim(this); }
  createBufferSource() { return new BufferSourceNodeShim(this); }
  createStereoPanner() { return new StereoPannerNodeShim(this); }
  createDelay() { return new DelayNodeShim(this); }
  createConvolver() { return new ConvolverNodeShim(this); }
  createDynamicsCompressor() { return new GainNodeShim(this); }
  createBuffer(channels, length, sampleRate) { return new AudioBufferShim(channels, length, sampleRate); }

  _pull(node, frame) {
    if (!node) return 0;
    if (node._frame === frame) return node._sample;
    if (node._visiting) return node._last || 0;
    node._visiting = true;
    const sample = node._render(frame);
    node._sample = sample;
    node._last = sample;
    node._frame = frame;
    node._visiting = false;
    return sample;
  }

  startRendering() {
    const left = new Float32Array(this.length);
    const right = this._channels > 1 ? new Float32Array(this.length) : null;
    for (let frame = 0; frame < this.length; frame++) {
      this.currentTime = frame / this.sampleRate;
      for (const node of this._nodes) node._frame = -1;
      const sample = stereo(this._pull(this.destination, frame));
      left[frame] = Number.isFinite(sample.l) ? sample.l : 0;
      if (right) right[frame] = Number.isFinite(sample.r) ? sample.r : 0;
    }
    this.state = 'closed';
    const buffer = new AudioBufferShim(right ? 2 : 1, this.length, this.sampleRate);
    buffer.getChannelData(0).set(left);
    if (right) buffer.getChannelData(1).set(right);
    return Promise.resolve(buffer);
  }
}

export function createOfflineContext(channels, length, sampleRate) {
  const Native = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (typeof Native === 'function') return new Native(channels, length, sampleRate);
  return new ShimOfflineAudioContext(channels, length, sampleRate);
}
