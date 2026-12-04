/**
 * SketchKit — Synthesized drum kit with selectable kits.
 * All sounds generated via Web Audio. Settings-driven pad count.
 * Supports multiple drum kit presets (Classic, 808, Electronic, Acoustic).
 */

import { AudioEngine } from '../engine/AudioEngine.js';
import { SOUND_TRAITS, normalizeSoundTraits, soundTraitsEqual } from './WebAudioSynth.js';
import { showToast } from '../ui/Toast.js';
import { ChoicePicker } from '../ui/ChoicePicker.js';
import { dwellSettings, tremorAllows } from '../ui/AccessibilityProfiles.js';
import { icon } from '../ui/icons.js';
import { performanceKeyLabel } from '../ui/PerformanceKeys.js';
import { createDrumNoiseState, shapedDrumNoiseSample } from '../engine/DrumSynthesis.js';
import { drumHumanize } from '../engine/Humanize.js';
import { rendersOffline, stopAfterSilence } from '../engine/sourceStop.js';
import { HEIGHT_VELOCITY_ZONES, velocityFromPointer } from '../engine/HeightVelocity.js';
import { DRUM_KITS, SOUNDS, GM_DRUM_NOTES } from './drumKits.js';
import './heightVelocity.css';

// Drum kit / pad sound / GM note data extracted to ./drumKits.js.
// DRUM_KITS is re-exported for backward compatibility (consumers import it from SketchKit.js).
export { DRUM_KITS };

const IMPULSE_CACHE = new WeakMap();

function titleCase(value = '') {
  return String(value).toLowerCase().replace(/\b\w/g, char => char.toUpperCase());
}

export function normalizeDrumVelocity(value, fallback = 0.8) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, Math.min(1, numeric)) : fallback;
}

export function drumVelocityGain(value) {
  return normalizeDrumVelocity(value) / 0.8;
}

export class SketchKit {
  constructor(project, options = {}) {
    this.engine = options.engine || AudioEngine.getInstance();
    this._project = project;
    this.el = null;
    this._output = null;
    this._toneInput = null;
    this._effectNodes = [];
    this._lfo = null;
    this._lfoGain = null;
    this.soundTraits = normalizeSoundTraits();
    this._kitId = 'classic';
    this._onHit = null;
    this._onBeforeHit = null;
    this._onControllerLearnTarget = null;
    this.onSoundTraitsChanged = null;
    this.onKitChanged = null;
    this.onAISeedClick = null;
    this.onControllerMapperClick = null;
    this.onStageClick = null;
    this._activePadTimers = new Map();
    this._dwellTimers = new Map();
    this._toneClickOutsideHandler = null;
    this._liveSources = new Set();
    this._random = Math.random;

    if (!options.headless && typeof window !== 'undefined') {
      window.addEventListener('settings-pads-changed', () => {
        if (this.el) this._refreshPads();
      });
      window.addEventListener('project-tone-presets-changed', () => this._refreshTonePresetControls());
    }
  }

  set project(p) {
    this._project = p;
    if (this.el) this._refreshPads();
  }
  get project() { return this._project; }

  loadKit(kitId) {
    if (DRUM_KITS[kitId]) {
      this._kitId = kitId;
      this._refreshKitSelector();
    }
  }

  get _activeKit() { return DRUM_KITS[this._kitId] || DRUM_KITS.classic; }

  _rng() {
    return (this._random || Math.random)();
  }
  get selectedKitId() { return this._kitId; }

  setHitCallback(onHit) { this._onHit = onHit; }
  setBeforeHitCallback(fn) { this._onBeforeHit = fn; }
  setControllerLearnCallback(fn) { this._onControllerLearnTarget = fn; }

  init() {
    if (this._output && this._toneInput) return;
    if (!this.engine.ctx) this.engine.initSync();
    this._output = this.engine.createTrackBus();
    this._output.gain.value = 0.7;
    this._toneInput = this.engine.ctx.createGain();
    this._rebuildEffects();
  }

  setSoundTraits(traits = {}) {
    const normalized = normalizeSoundTraits(traits);
    const changed = !soundTraitsEqual(this.soundTraits, normalized);
    this.soundTraits = normalized;
    if (changed && this._toneInput && this._output) this._rebuildEffects();
    this._syncToneSliders();
    return changed;
  }

  setPan(pan = 0) {
    if (!this._output) this.init();
    this.engine.setTrackBusPan?.(this._output, pan);
  }

  setTrackVolume(volume = 1) {
    if (!this._output) this.init();
    this.engine.setTrackBusVolume?.(this._output, volume);
  }

  get _padCount() {
    return Math.min(this.project?.settings?.drumPads || 10, SOUNDS.length);
  }

  _visibleSounds() {
    return SOUNDS.slice(0, this._padCount);
  }

  render() {
    this.el = document.createElement('div');
    this.el.className = 'sketchkit';
    this.el.id = 'sketchkit';

    this.el.innerHTML = `
      <div class="sk-kit-selector" id="sk-kit-selector">
        <label class="sk-kit-selector__label">Kit</label>
        <select class="sk-kit-selector__select" id="sk-kit-select" aria-label="Drum kit">
          ${this._renderKitOptions()}
        </select>
        <button class="tone-button" id="sk-tone-button" type="button" aria-expanded="false" aria-controls="sk-tone-popover">Tone</button>
        <button class="tone-button ai-seed-button" id="sk-ai-seed-button" type="button" aria-expanded="false" aria-controls="ai-seed-popover" title="Seed a snippet with AI">AI</button>
        <button class="tone-button controller-map-button" id="sk-controller-map-button" type="button" aria-expanded="false" aria-controls="controller-map-popover" title="Learn gamepad bindings">Controller</button>
        <button class="tone-button stage-button" id="sk-stage-button" type="button" title="Open the performance visual layer">Stage</button>
      </div>
      <div class="sketchkit__pads${this._heightVelocityActive() ? ' sketchkit__pads--velocity' : ''}" id="sk-pads" style="grid-template-columns:${this._gridColumns()};">
        ${this._renderPads()}
      </div>
    `;

    this._bindEvents();
    return this.el;
  }

  _gridColumns() {
    const cols = Math.ceil(Math.sqrt(this._padCount));
    return `repeat(${cols}, 1fr)`;
  }

  _renderPads() {
    const velocityGrid = this._heightVelocityActive() ? this._velocityGridlinesMarkup() : '';
    return this._visibleSounds().map((s, i) => {
      const padClass = `sketchkit__pad--${s.id}`;
      const keyLabel = performanceKeyLabel(i);
      return `
        <button class="sketchkit__pad ${padClass}" data-pad="${s.id}" data-index="${i}"
                aria-label="${s.label}${keyLabel ? `, keyboard ${keyLabel}` : ''}">
          ${keyLabel ? `<span class="sketchkit__key-label" aria-hidden="true">${keyLabel}</span>` : ''}
          <span class="sketchkit__pad-label">${s.label}</span>
          ${velocityGrid}
        </button>
      `;
    }).join('');
  }

  _refreshPads() {
    const container = this.el.querySelector('#sk-pads');
    if (!container) return;
    container.style.gridTemplateColumns = this._gridColumns();
    container.classList.toggle('sketchkit__pads--velocity', this._heightVelocityActive());
    container.innerHTML = this._renderPads();
    this._bindPadEvents();
  }

  _bindEvents() {
    this.el.querySelector('#sk-kit-select')?.addEventListener('change', (e) => {
      this.loadKit(e.target.value);
      if (this.onKitChanged) this.onKitChanged(this._kitId);
    });
    this.el.querySelector('#sk-tone-button')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this._toggleTonePopover();
    });
    this.el.querySelector('#sk-ai-seed-button')?.addEventListener('click', (e) => {
      e.preventDefault();
      // Fire up to CreativeMode, which owns the AI Seed popover. Pass the
      // anchor element so the popover positions correctly under this button.
      if (this.onAISeedClick) {
        this.onAISeedClick(this.el.querySelector('#sk-kit-selector'), this.el.querySelector('#sk-ai-seed-button'));
      }
    });
    this.el.querySelector('#sk-controller-map-button')?.addEventListener('click', (e) => {
      e.preventDefault();
      if (this.onControllerMapperClick) {
        this.onControllerMapperClick(this.el.querySelector('#sk-kit-selector'), this.el.querySelector('#sk-controller-map-button'));
      }
    });
    this.el.querySelector('#sk-stage-button')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.onStageClick?.(this.el.querySelector('#sk-kit-selector'), this.el.querySelector('#sk-stage-button'));
    });
    this._bindPadEvents();
  }

  _renderKitOptions() {
    const builtIns = Object.entries(DRUM_KITS).map(([key, k]) =>
      `<option value="${key}" ${key === this._kitId ? 'selected' : ''}>${k.name}</option>`
    ).join('');
    return `<optgroup label="Drum kits">${builtIns}</optgroup>`;
  }

  refreshKitSelector() {
    this._refreshKitSelector();
  }

  _refreshKitSelector() {
    const select = this.el?.querySelector('#sk-kit-select');
    if (!select) return;
    select.innerHTML = this._renderKitOptions();
    if ([...select.options].some(option => option.value === this._kitId)) {
      select.value = this._kitId;
    } else {
      this._kitId = 'classic';
      select.value = this._kitId;
    }
  }

  _bindPadEvents() {
    this.el.querySelectorAll('.sketchkit__pad').forEach(pad => {
      pad.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const sid = pad.dataset.pad;
        this._cancelDwell(`drum:${sid}`);
        const target = this._controllerLearnTargetForPad(sid);
        if (target && this._onControllerLearnTarget?.(target)) return;
        if (!tremorAllows(this.project, `kit:${sid}`)) return;
        const velocity = this._heightVelocityActive() ? (velocityFromPointer(e, pad) ?? 0.8) : 0.8;
        this.triggerPad(sid, velocity);
      });

      pad.addEventListener('pointerenter', () => {
        const sid = pad.dataset.pad;
        this._startDwell(`drum:${sid}`, pad, () => {
          if (!tremorAllows(this.project, `kit:${sid}`)) return;
          this.triggerPad(sid);
        });
      });

      pad.addEventListener('pointerleave', () => {
        this._cancelDwell(`drum:${pad.dataset.pad}`);
      });
    });
  }

  _startDwell(key, el, onComplete) {
    const settings = dwellSettings(this.project);
    if (!settings.enabled) return;
    this._cancelDwell(key);
    el.classList.add('is-dwelling');
    el.style.setProperty('--dwell-ms', `${settings.thresholdMs}ms`);
    const timer = setTimeout(() => {
      this._dwellTimers.delete(key);
      el.classList.remove('is-dwelling');
      onComplete?.();
    }, settings.thresholdMs);
    this._dwellTimers.set(key, { timer, el });
  }

  _cancelDwell(key) {
    const entry = this._dwellTimers.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.el?.classList.remove('is-dwelling');
    this._dwellTimers.delete(key);
  }

  visiblePadIds() {
    return [...(this.el?.querySelectorAll('.sketchkit__pad') || [])]
      .map(pad => pad.dataset.pad)
      .filter(Boolean);
  }

  triggerVisiblePad(index, velocity = 0.8) {
    const sid = this.visiblePadIds()[index];
    if (sid) this.triggerPad(sid, velocity);
  }

  triggerMidiInput(midi, velocity = 0.8) {
    const direct = Object.entries(GM_DRUM_NOTES).find(([, note]) => note === midi)?.[0];
    const ids = this.visiblePadIds();
    const sid = direct && ids.includes(direct)
      ? direct
      : ids.length
        ? ids[((midi % ids.length) + ids.length) % ids.length]
        : null;
    if (sid) this.triggerPad(sid, velocity);
  }

  triggerPad(sid, velocity = 0.8) {
    if (!this._output || !this._toneInput) this.init();
    this.engine.unlockGesture?.();
    const hitVelocity = normalizeDrumVelocity(velocity);
    const pad = this.el?.querySelector(`.sketchkit__pad[data-pad="${sid}"]`);
    if (this._onBeforeHit) this._onBeforeHit();
    this._triggerSound(sid, undefined, hitVelocity);
    if (pad) {
      pad.classList.add('is-active');
      const oldTimer = this._activePadTimers.get(sid);
      if (oldTimer) clearTimeout(oldTimer);
      const timer = setTimeout(() => {
        pad.classList.remove('is-active');
        this._activePadTimers.delete(sid);
      }, 120);
      this._activePadTimers.set(sid, timer);
    }
    if (this._onHit) this._onHit(sid, hitVelocity);
  }

  _triggerSound(sid, atTime, velocity = 0.8) {
    const ctx = this.engine.ctx;
    if (!ctx || !this._output) return;
    velocity = normalizeDrumVelocity(velocity);
    if (velocity <= 0) return;
    const t = atTime !== undefined ? atTime : ctx.currentTime;
    const p = this._activeKit.sounds[sid];
    if (!p) return;

    switch (sid) {
      case 'kick':
      case 'tomlo':
      case 'tommid':
      case 'tomhi':
        this._synthTone(ctx, t, p, velocity); break;
      case 'snare':
        this._synthSnare(ctx, t, p, velocity); break;
      case 'clap':
        this._synthClap(ctx, t, p, velocity); break;
      case 'hihat':
      case 'cymbal':
        this._synthHiHat(ctx, t, p, sid === 'cymbal', velocity); break;
      case 'rim':
        this._synthRim(ctx, t, p, velocity); break;
      case 'shaker':
        this._synthShaker(ctx, t, p, velocity); break;
    }
  }

  _startSource(source, startAt, stopAt = null, gainParam = null) {
    this._liveSources.add(source);
    source.addEventListener?.('ended', () => {
      this._liveSources.delete(source);
      try { source.disconnect(); } catch (_) {}
    }, { once: true });
    source.start(startAt);
    if (stopAt !== null) {
      stopAfterSilence(gainParam, source, stopAt, this.engine.ctx?.sampleRate, rendersOffline(this.engine.ctx));
    }
  }

  _synthTone(ctx, t, p, velocity = 0.8) {
    const h = drumHumanize(this._rng.bind(this));
    const decay = p.decay * h.decayMul, vol = p.vol * h.gainMul * drumVelocityGain(velocity);
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = p.osc;
    o.frequency.setValueAtTime(p.freq0 * h.freqMul, t);
    o.frequency.exponentialRampToValueAtTime(p.freq1 * h.freqMul, t + decay * 0.35);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + decay);
    o.connect(g); g.connect(this._drumOutput());
    this._startSource(o, t, t + decay, g.gain);
    if (p.clicks) {
      const cO = ctx.createOscillator(), cG = ctx.createGain();
      cO.type = 'square'; cO.frequency.value = 700 + this._rng() * 220;
      cG.gain.setValueAtTime(vol * 0.4, t);
      cG.gain.exponentialRampToValueAtTime(0.001, t + 0.01);
      cO.connect(cG); cG.connect(this._drumOutput());
      this._startSource(cO, t, t + 0.01, cG.gain);
    }
  }

  _synthSnare(ctx, t, p, velocity = 0.8) {
    const h = drumHumanize(this._rng.bind(this));
    const vol = p.vol * h.gainMul * drumVelocityGain(velocity);
    const noiselen = p.noiseDecay * h.decayMul;
    const buf = this._drumNoiseBuffer(ctx, noiselen, 'snare');
    const n = ctx.createBufferSource(); n.buffer = buf;
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = p.noiseHp;
    const g = ctx.createGain(); g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + noiselen);
    n.connect(f); f.connect(g); g.connect(this._drumOutput()); this._startSource(n, t);

    const o = ctx.createOscillator(); o.type = p.osc;
    o.frequency.setValueAtTime(p.bodyFreq * h.freqMul, t);
    o.frequency.exponentialRampToValueAtTime(p.bodyFreq * h.freqMul * 0.4, t + p.bodyDecay * 0.5);
    const bg = ctx.createGain(); bg.gain.setValueAtTime(vol * 0.7, t);
    bg.gain.exponentialRampToValueAtTime(0.001, t + p.bodyDecay);
    o.connect(bg); bg.connect(this._drumOutput()); this._startSource(o, t, t + p.bodyDecay, bg.gain);
  }

  _synthClap(ctx, t, p, velocity = 0.8) {
    const h = drumHumanize(this._rng.bind(this));
    const vol = p.vol * h.gainMul * drumVelocityGain(velocity);
    for (let i = 0; i < 3; i++) {
      const off = t + i * 0.012 + this._rng() * 0.003; // slight irregular burst spacing
      const buf = this._drumNoiseBuffer(ctx, 0.04, 'clap');
      const n = ctx.createBufferSource(); n.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = 'bandpass';
      f.frequency.value = p.bpFreq * h.freqMul; f.Q.value = p.bpQ;
      const g = ctx.createGain(); g.gain.setValueAtTime(vol, off);
      g.gain.exponentialRampToValueAtTime(0.001, off + p.decay);
      n.connect(f); f.connect(g); g.connect(this._drumOutput()); this._startSource(n, off);
    }
  }

  _synthHiHat(ctx, t, p, long, velocity = 0.8) {
    const h = drumHumanize(this._rng.bind(this));
    const dur = (long ? p.decay : (p.decay || 0.06)) * h.decayMul;
    const vol = p.vol * h.gainMul * drumVelocityGain(velocity);
    const stopAt = t + dur + 0.02;

    // Metallic core: six inharmonic square partials (TR-808-style) through a
    // band-pass + high-pass. This is what gives a real "shimmer" instead of the
    // flat "tss" of filtered noise alone.
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass';
    bp.frequency.value = long ? 8000 : 10000; bp.Q.value = 0.7;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = p.hpFreq;
    const mg = ctx.createGain();
    mg.gain.setValueAtTime(vol * 0.55, t);
    mg.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    const base = 40 * h.freqMul;
    const ratios = [2, 3, 4.16, 5.43, 6.79, 8.21];
    for (const r of ratios) {
      const o = ctx.createOscillator(); o.type = 'square';
      o.frequency.value = base * r * (0.99 + this._rng() * 0.02);
      o.connect(bp); this._startSource(o, t, stopAt, mg.gain);
    }
    bp.connect(hp); hp.connect(mg); mg.connect(this._drumOutput());

    // A little shaped noise keeps the "air" of the original hat layered on top.
    const buf = this._drumNoiseBuffer(ctx, dur, long ? 'cymbal' : 'hihat');
    const n = ctx.createBufferSource(); n.buffer = buf;
    const nf = ctx.createBiquadFilter(); nf.type = 'highpass'; nf.frequency.value = p.hpFreq;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vol * 0.45, t);
    ng.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    n.connect(nf); nf.connect(ng); ng.connect(this._drumOutput()); this._startSource(n, t);
  }

  _synthRim(ctx, t, p, velocity = 0.8) {
    const h = drumHumanize(this._rng.bind(this));
    const vol = p.vol * h.gainMul * drumVelocityGain(velocity);
    const noiselen = p.noiseDecay;
    const buf = this._drumNoiseBuffer(ctx, noiselen, 'rim');
    const n = ctx.createBufferSource(); n.buffer = buf;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass';
    f.frequency.value = p.bpFreq * h.freqMul; f.Q.value = p.bpQ;
    const g = ctx.createGain(); g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + noiselen);
    n.connect(f); f.connect(g); g.connect(this._drumOutput()); this._startSource(n, t);

    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(p.rimFreq * h.freqMul, t);
    o.frequency.exponentialRampToValueAtTime(p.rimFreq * h.freqMul * 0.25, t + p.rimDecay);
    const rg = ctx.createGain(); rg.gain.setValueAtTime(vol * 0.5, t);
    rg.gain.exponentialRampToValueAtTime(0.001, t + p.rimDecay * 2);
    o.connect(rg); rg.connect(this._drumOutput()); this._startSource(o, t, t + p.rimDecay * 2, rg.gain);
  }

  _synthShaker(ctx, t, p, velocity = 0.8) {
    const h = drumHumanize(this._rng.bind(this));
    const vol = p.vol * h.gainMul * drumVelocityGain(velocity), dur = p.decay, steps = p.steps;
    for (let i = 0; i < steps; i++) {
      const off = t + i * (dur / steps);
      const buf = this._drumNoiseBuffer(ctx, 0.015, 'shaker');
      const n = ctx.createBufferSource(); n.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = p.hpFreq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(vol * (1 - i / steps), off);
      g.gain.exponentialRampToValueAtTime(0.001, off + 0.025);
      n.connect(f); f.connect(g); g.connect(this._drumOutput()); this._startSource(n, off);
    }
  }

  _heightVelocityActive() {
    return !!this.project?.settings?.labs?.heightVelocity;
  }

  _velocityGridlinesMarkup() {
    let html = '<span class="sketchkit__pad-velgrid" aria-hidden="true">';
    for (let zone = 0; zone < HEIGHT_VELOCITY_ZONES; zone++) {
      html += '<span class="sketchkit__pad-velzone"></span>';
    }
    return `${html}</span>`;
  }

  _drumNoiseBuffer(ctx, seconds, kind) {
    const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    const buf = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buf.getChannelData(0);
    const state = createDrumNoiseState();
    for (let i = 0; i < length; i++) {
      data[i] = shapedDrumNoiseSample(kind, this._rng() * 2 - 1, state, i / ctx.sampleRate);
    }
    return buf;
  }

  _drumOutput() {
    return this._toneInput || this._output;
  }

  _traitAmount(id) {
    const trait = this.soundTraits?.[id];
    return Math.max(0, Math.min(1, trait?.amount ?? 0));
  }

  _traitCurve(id) {
    const amount = this._traitAmount(id);
    if (id === 'wobble') return Math.pow(amount, 0.72);
    if (id === 'space') return Math.pow(amount, 0.5);
    return Math.pow(amount, 0.68);
  }

  _controllerLearnTargetForPad(sid) {
    const sound = SOUNDS.find(s => s.id === sid);
    return {
      type: 'drum',
      padId: sid,
      gmNote: GM_DRUM_NOTES[sid] || null,
      label: sound?.label ? titleCase(sound.label) : sid,
      source: 'kit',
    };
  }

  panic() {
    const now = this.engine.currentTime;
    for (const source of this._liveSources) {
      try { source.stop(now); } catch (_) {}
      try { source.disconnect(); } catch (_) {}
    }
    this._liveSources.clear();
    if (this._toneInput && this._output) this._rebuildEffects();
  }

  destroy() {
    const output = this._output;
    this.panic();
    this._teardownEffects();
    try { this._toneInput?.disconnect(); } catch (_) {}
    this.engine.destroyTrackBus?.(output);
    this._toneInput = null;
    this._output = null;
  }

  _toggleTonePopover() {
    const existing = this.el?.querySelector('#sk-tone-popover');
    if (existing) {
      this._closeTonePopover();
      return;
    }
    const anchor = this.el?.querySelector('#sk-kit-selector');
    if (!anchor) return;
    const popover = document.createElement('div');
    popover.className = 'tone-popover sk-tone-popover';
    popover.id = 'sk-tone-popover';
    popover.innerHTML = `
      <div class="tone-popover__header">
        <span>Tone</span>
      </div>
      ${this._renderTonePresetControls()}
      <div class="tone-popover__list">
        ${Object.values(SOUND_TRAITS).map(trait => {
          const amount = Math.round((this.soundTraits?.[trait.id]?.amount || 0) * 100);
          return `
            <div class="tone-row" title="${trait.hint}">
              <label class="tone-row__name" for="sk-tone-${trait.id}">${trait.name}</label>
              <input class="tone-row__slider" id="sk-tone-${trait.id}" type="range" min="0" max="100" value="${amount}" data-sk-tone-amount="${trait.id}" aria-label="${trait.name} intensity">
              <span class="tone-row__value">${amount}%</span>
            </div>
          `;
        }).join('')}
      </div>
    `;
    anchor.appendChild(popover);
    this.el.querySelector('#sk-tone-button')?.setAttribute('aria-expanded', 'true');
    const handleOutside = (e) => {
      const current = this.el?.querySelector('#sk-tone-popover');
      if (!current) return;
      if (current.contains(e.target)) return;
      if (e.target.closest?.('.choice-picker, .choice-picker-backdrop')) return;
      if (anchor.contains(e.target)) return;
      this._closeTonePopover();
    };
    queueMicrotask(() => document.addEventListener('pointerdown', handleOutside, true));
    this._toneClickOutsideHandler = handleOutside;
    popover.querySelectorAll('[data-sk-tone-amount]').forEach(slider => {
      const update = () => this._setToneTraitAmount(slider.dataset.skToneAmount, Number(slider.value) / 100, slider);
      slider.addEventListener('input', update);
      slider.addEventListener('change', update);
    });
    this._bindTonePresetControls(popover);
  }

  _renderTonePresetControls() {
    return `
      <div class="tone-preset" data-selected-tone-preset="">
        <div class="tone-preset__row tone-preset__row--manage">
          <button class="choice-picker-button tone-preset__picker" id="sk-tone-preset-picker" type="button" aria-label="Tone preset" aria-haspopup="dialog">
            <span class="choice-picker-button__label" id="sk-tone-preset-label">Preset...</span>
            <span class="choice-picker-button__chevron" aria-hidden="true">${icon('chevronDown', { size: 14 })}</span>
          </button>
          <button class="btn btn--ghost" id="sk-tone-preset-apply" type="button">Apply</button>
          <button class="btn btn--ghost" id="sk-tone-preset-delete" type="button">Delete</button>
          <button class="btn btn--ghost" id="sk-tone-reset" type="button">Reset</button>
        </div>
        <div class="tone-preset__row">
          <input class="tone-preset__input" id="sk-tone-preset-name" type="text" placeholder="Preset name" aria-label="Tone preset name">
          <button class="btn btn--ghost" id="sk-tone-preset-save" type="button">Save</button>
          <button class="btn btn--ghost" id="sk-tone-preset-save-new" type="button">Save as new</button>
        </div>
      </div>
    `;
  }

  _bindTonePresetControls(popover = this.el?.querySelector('#sk-tone-popover')) {
    if (!popover) return;
    popover.querySelector('#sk-tone-preset-apply')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const preset = this._selectedTonePreset(popover);
      if (!preset) return showToast('Choose a Tone preset first');
      this.setSoundTraits(preset.soundTraits);
      if (this.onSoundTraitsChanged) this.onSoundTraitsChanged(this.soundTraits);
      showToast(`Tone preset applied: ${preset.name}`);
    });

    popover.querySelector('#sk-tone-preset-delete')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const preset = this._selectedTonePreset(popover);
      if (!preset) return showToast('Choose a Tone preset first');
      if (!confirm(`Delete Tone preset "${preset.name}"?`)) return;
      this._deleteTonePreset(preset.id);
      this._refreshTonePresetControls();
      showToast(`Tone preset deleted: ${preset.name}`);
    });

    popover.querySelector('#sk-tone-preset-picker')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this._openTonePresetPicker(e.currentTarget, popover);
    });

    popover.querySelector('#sk-tone-reset')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.setSoundTraits(normalizeSoundTraits({}));
      this._syncToneSliders();
      if (this.onSoundTraitsChanged) this.onSoundTraitsChanged(this.soundTraits);
      showToast('Tone reset');
    });

    popover.querySelector('#sk-tone-preset-save')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const input = popover.querySelector('#sk-tone-preset-name');
      const name = input?.value?.trim();
      if (!name) return showToast('Name the Tone preset first');
      const selected = this._selectedTonePreset(popover);
      this._saveTonePreset(name, { id: selected?.id });
      this._refreshTonePresetControls();
      showToast(`Tone preset saved: ${name}`);
    });

    popover.querySelector('#sk-tone-preset-save-new')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const input = popover.querySelector('#sk-tone-preset-name');
      const name = input?.value?.trim();
      if (!name) return showToast('Name the Tone preset first');
      this._saveTonePreset(name, { forceNew: true });
      this._refreshTonePresetControls();
      showToast(`Tone preset saved: ${name}`);
    });
  }

  _tonePresets() {
    if (!this.project?.settings) return [];
    if (!Array.isArray(this.project.settings.tonePresets)) this.project.settings.tonePresets = [];
    return this.project.settings.tonePresets;
  }

  _selectedTonePreset(root) {
    const id = root?.querySelector('.tone-preset')?.dataset.selectedTonePreset || '';
    return this._tonePresets().find(preset => preset.id === id) || null;
  }

  _tonePresetGroups() {
    return [{
      id: 'saved',
      label: 'Saved Tone presets',
      items: this._tonePresets().map(preset => ({
        value: preset.id,
        label: preset.name || 'Untitled Tone',
        kicker: this._tonePresetSummary(preset.soundTraits),
        description: preset.updatedAt ? `Updated ${new Date(preset.updatedAt).toLocaleDateString()}` : '',
        tags: [preset.name, this._tonePresetSummary(preset.soundTraits)],
      })),
    }];
  }

  _tonePresetSummary(traits = {}) {
    const normalized = normalizeSoundTraits(traits);
    const active = Object.values(SOUND_TRAITS)
      .filter(trait => (normalized[trait.id]?.amount || 0) > 0.03)
      .map(trait => `${trait.name} ${Math.round((normalized[trait.id]?.amount || 0) * 100)}%`);
    return active.length ? active.join(' - ') : 'No Tone';
  }

  _setSelectedTonePreset(root, preset) {
    const wrap = root?.querySelector('.tone-preset');
    if (wrap) wrap.dataset.selectedTonePreset = preset?.id || '';
    const label = root?.querySelector('#sk-tone-preset-label');
    if (label) label.textContent = preset?.name || 'Preset...';
    const input = root?.querySelector('#sk-tone-preset-name');
    if (input && preset) input.value = preset.name || '';
  }

  _openTonePresetPicker(anchor, root = this.el?.querySelector('#sk-tone-popover')) {
    const picker = new ChoicePicker({
      title: 'Choose Tone Preset',
      groups: this._tonePresetGroups(),
      selectedValue: root?.querySelector('.tone-preset')?.dataset.selectedTonePreset || '',
      searchPlaceholder: 'Search Tone presets...',
      onSelect: (value) => {
        this._setSelectedTonePreset(root, this._tonePresets().find(preset => preset.id === value) || null);
      },
    });
    picker.open(anchor);
  }

  _saveTonePreset(name, { id = null, forceNew = false } = {}) {
    const presets = this._tonePresets();
    const existing = !forceNew && (presets.find(p => p.id === id) || presets.find(p => p.name.toLowerCase() === name.toLowerCase()));
    const preset = {
      id: existing?.id || crypto.randomUUID(),
      name,
      soundTraits: normalizeSoundTraits(this.soundTraits),
      updatedAt: Date.now(),
    };
    if (existing) Object.assign(existing, preset);
    else presets.push(preset);
    presets.sort((a, b) => a.name.localeCompare(b.name));
    window.dispatchEvent(new CustomEvent('project-tone-presets-changed'));
    if (this.onSoundTraitsChanged) this.onSoundTraitsChanged(this.soundTraits);
  }

  _deleteTonePreset(id) {
    if (!this.project?.settings || !id) return;
    this.project.settings.tonePresets = this._tonePresets().filter(preset => preset.id !== id);
    window.dispatchEvent(new CustomEvent('project-tone-presets-changed'));
    if (this.onSoundTraitsChanged) this.onSoundTraitsChanged(this.soundTraits);
  }

  _refreshTonePresetControls() {
    const popover = this.el?.querySelector('#sk-tone-popover');
    if (!popover) return;
    const old = popover.querySelector('.tone-preset');
    const selectedId = old?.dataset.selectedTonePreset || '';
    old?.insertAdjacentHTML('beforebegin', this._renderTonePresetControls());
    old?.remove();
    this._bindTonePresetControls(popover);
    const preset = this._tonePresets().find(item => item.id === selectedId) || null;
    this._setSelectedTonePreset(popover, preset);
  }

  _closeTonePopover() {
    if (this._toneClickOutsideHandler) {
      document.removeEventListener('pointerdown', this._toneClickOutsideHandler, true);
      this._toneClickOutsideHandler = null;
    }
    this.el?.querySelector('#sk-tone-popover')?.remove();
    this.el?.querySelector('#sk-tone-button')?.setAttribute('aria-expanded', 'false');
  }

  _setToneTraitAmount(id, amount, slider = null) {
    if (!id || !SOUND_TRAITS[id]) return;
    const traits = normalizeSoundTraits(this.soundTraits);
    traits[id] = { amount: Math.max(0, Math.min(1, Number(amount) || 0)) };
    this.setSoundTraits(traits);
    const rounded = Math.round(traits[id].amount * 100);
    if (slider) {
      slider.value = String(rounded);
      const value = slider.closest('.tone-row')?.querySelector('.tone-row__value');
      if (value) value.textContent = `${rounded}%`;
    }
    if (this.onSoundTraitsChanged) this.onSoundTraitsChanged(traits);
  }

  _syncToneSliders() {
    this.el?.querySelectorAll('[data-sk-tone-amount]').forEach(slider => {
      const id = slider.dataset.skToneAmount;
      const amount = Math.round((this.soundTraits?.[id]?.amount || 0) * 100);
      slider.value = String(amount);
      const value = slider.closest('.tone-row')?.querySelector('.tone-row__value');
      if (value) value.textContent = `${amount}%`;
    });
  }

  _rebuildEffects() {
    const ctx = this.engine.ctx;
    if (!ctx || !this._toneInput || !this._output) return;

    this._teardownEffects();

    let current = this._toneInput;

    const crushAmount = this._traitCurve('crush');
    if (crushAmount > 0) {
      const crush = ctx.createWaveShaper();
      crush.curve = this._makeCrushCurve(crushAmount);
      current.connect(crush);
      current = crush;
      this._effectNodes.push(crush);
    }

    const driveAmount = this._traitCurve('drive');
    if (driveAmount > 0) {
      const drive = ctx.createWaveShaper();
      drive.curve = this._makeDriveCurve(driveAmount * 1.4);
      drive.oversample = '2x';
      current.connect(drive);
      current = drive;
      this._effectNodes.push(drive);
    }

    const wobbleAmount = this._traitCurve('wobble');
    if (wobbleAmount > 0) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(1300 + (1 - wobbleAmount) * 4800, ctx.currentTime);
      filter.Q.setValueAtTime(0.7 + wobbleAmount * 2.8, ctx.currentTime);
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.frequency.value = 0.45 + wobbleAmount * 4.5;
      lfoGain.gain.value = 160 + wobbleAmount * 1150;
      lfo.connect(lfoGain);
      lfoGain.connect(filter.frequency);
      lfo.start();
      current.connect(filter);
      current = filter;
      this._lfo = lfo;
      this._lfoGain = lfoGain;
      this._effectNodes.push(filter);
    }

    const dryOut = ctx.createGain();
    dryOut.gain.value = 1;
    current.connect(dryOut);
    dryOut.connect(this._output);
    this._effectNodes.push(dryOut);

    const echoAmount = this._traitCurve('echo');
    if (echoAmount > 0) {
      const delay = ctx.createDelay(1.2);
      const feedback = ctx.createGain();
      const feedbackFilter = ctx.createBiquadFilter();
      const wet = ctx.createGain();
      delay.delayTime.value = 0.09 + echoAmount * 0.42;
      feedback.gain.value = 0.18 + echoAmount * 0.42;
      feedbackFilter.type = 'lowpass';
      feedbackFilter.frequency.value = 4200 - echoAmount * 1500;
      feedbackFilter.Q.value = 0.55;
      wet.gain.value = 0.08 + echoAmount * 0.48;
      current.connect(delay);
      delay.connect(feedback);
      feedback.connect(feedbackFilter);
      feedbackFilter.connect(delay);
      delay.connect(wet);
      wet.connect(this._output);
      this._effectNodes.push(delay, feedback, feedbackFilter, wet);
    }

    const spaceAmount = this._traitCurve('space');
    if (spaceAmount > 0) {
      const convolver = ctx.createConvolver();
      const wet = ctx.createGain();
      convolver.buffer = this._makeImpulse(0.8 + spaceAmount * 3.4, 0.9 + spaceAmount * 2.1);
      wet.gain.value = 0.18 + spaceAmount * 0.74;
      current.connect(convolver);
      convolver.connect(wet);
      wet.connect(this._output);
      this._effectNodes.push(convolver, wet);
    }

    const noiseAmount = this._traitCurve('noise');
    if (noiseAmount > 0) {
      const noiseGain = ctx.createGain();
      const noiseFilter = ctx.createBiquadFilter();
      const source = this._noiseSource(0.5);
      const driveDucking = Math.pow(1 - driveAmount * 0.72, 2);
      noiseFilter.type = 'highpass';
      noiseFilter.frequency.value = 900 + noiseAmount * 4200;
      noiseGain.gain.value = (0.025 + noiseAmount * 0.14) * driveDucking;
      current.connect(noiseGain);
      source.connect(noiseFilter);
      noiseFilter.connect(noiseGain.gain);
      noiseGain.connect(this._output);
      source.start();
      this._effectNodes.push(source, noiseFilter, noiseGain);
    }
  }

  _teardownEffects() {
    try { this._toneInput?.disconnect(); } catch (_) {}
    for (const node of this._effectNodes) {
      try { if (typeof node.stop === 'function') node.stop(); } catch (_) {}
      try { node.disconnect(); } catch (_) {}
    }
    if (this._lfo) {
      try { this._lfo.stop(); } catch (_) {}
      try { this._lfo.disconnect(); } catch (_) {}
    }
    if (this._lfoGain) {
      try { this._lfoGain.disconnect(); } catch (_) {}
    }
    this._effectNodes = [];
    this._lfo = null;
    this._lfoGain = null;
  }

  _makeCrushCurve(amount) {
    const samples = 256;
    const curve = new Float32Array(samples);
    const steps = Math.max(2, Math.round(64 - amount * 61));
    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / (samples - 1) - 1;
      curve[i] = Math.round(x * steps) / steps;
    }
    return curve;
  }

  _makeDriveCurve(amount) {
    const samples = 256;
    const curve = new Float32Array(samples);
    const k = Math.max(0, amount) * 90;
    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / samples - 1;
      curve[i] = ((1 + k) * x) / (1 + k * Math.abs(x));
    }
    return curve;
  }

  _makeImpulse(duration, decay) {
    const ctx = this.engine.ctx;
    let cache = IMPULSE_CACHE.get(ctx);
    if (!cache) {
      cache = new Map();
      IMPULSE_CACHE.set(ctx, cache);
    }
    const cacheKey = `${duration.toFixed(4)}:${decay.toFixed(4)}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const length = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
    const preDelay = Math.floor(ctx.sampleRate * 0.018);
    const reflections = [0.023, 0.041, 0.067, 0.109, 0.163, 0.251];
    for (let channel = 0; channel < 2; channel++) {
      const data = impulse.getChannelData(channel);
      let low = 0;
      for (let i = 0; i < length; i++) {
        if (i < preDelay) {
          data[i] = 0;
          continue;
        }
        const t = i / length;
        const noise = this._rng() * 2 - 1;
        low = low * 0.82 + noise * 0.18;
        const bright = noise * Math.max(0, 1 - t * 2.2);
        const tail = low * Math.pow(1 - t, decay);
        data[i] = (tail * 0.78 + bright * 0.22) * (channel === 0 ? 1 : -0.94);
      }
      for (let r = 0; r < reflections.length; r++) {
        const idx = Math.floor(reflections[r] * ctx.sampleRate * (channel ? 1.08 : 1));
        if (idx < length) data[idx] += (0.32 / (r + 1)) * (channel ? -1 : 1);
      }
    }
    cache.set(cacheKey, impulse);
    return impulse;
  }

  _noiseSource(seconds = 0.5) {
    const ctx = this.engine.ctx;
    const length = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < length; i++) {
      last = last * 0.5 + (this._rng() * 2 - 1) * 0.5;
      data[i] = last;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    return source;
  }
}
