import { onActivate } from './Activation.js';
/**
 * TransportBar — UI component for the top transport controls.
 * Play/Pause, Stop, Record, BPM, Metronome, Beat Indicator, Loop controls.
 */

import { TransportState } from '../engine/Transport.js';
import { ARP_MODES } from '../engine/ArpeggioManager.js';
import { NOTE_NAMES, SCALES, normalizeMusicalContext, scaleDescription, scaleFamilyLabel } from '../engine/MusicTheory.js';
import { ALLOWED_GROUPINGS, METER_PICKER_IDS, METER_PRESETS, meterLabel, normalizeMeter, pulseCountForMeter } from '../engine/Meter.js';
import { normalizeProgressionContext, parseDegreeToken } from '../engine/Progressions.js';
import { suggestNextChords } from '../engine/ChordSuggestions.js';
import { TapTempo } from '../engine/TapTempo.js';
import { ChoicePicker } from './ChoicePicker.js';
import { icon } from './icons.js';
import { mountModal } from './Modal.js';
import { progressionButtonLabel } from './progressionPicker.js';
import { setSubtreeInteractive } from './InteractionState.js';

export class TransportBar {
  /**
   * @param {Transport} transport
   * @param {Metronome} metronome
   */
  constructor(transport, metronome) {
    this.transport = transport;
    this.metronome = metronome;
    this.el = null;
    this._beatDots = [];
    this.onSettingsClick = null;
    this.onBackupClick = null;
    this.onArpClick = null;
    this.onKeysClick = null;
    this.onModResetClick = null;
    this.onPanicClick = null;
    /** Optional override for the play/pause button. If set, called instead
     *  of `transport.toggle()`. `main.js` uses this to route Inspect-mode
     *  play through `_handlePlayToggle`. */
    this.onPlayToggle = null;
    this.onStop = null;
    this.onRetrySave = null;
    this.onArmRecordClick = null;
    this.onProjectKeyChange = null;
    this.onProjectMeterChange = null;
    this.onPreviewChord = null;
    this.onBpmChange = null;
    this.onMoreOpen = null;
    this._lastMoreToggle = 0;
    this._lastStopPress = 0;
    this._recordArmed = false;
    this._projectKey = normalizeMusicalContext();
    this._projectMeter = normalizeMeter('4/4');
    this._projectProgression = normalizeProgressionContext();
    this._scalePicker = null;
    this._suggestPopover = null;
    this._tapTempo = new TapTempo();
  }

  /**
   * Render the transport bar and return the DOM element.
   * @returns {HTMLElement}
   */
  render() {
    this.el = document.createElement('div');
    this.el.className = 'transport-bar';
    this.el.id = 'transport-bar';

    this.el.innerHTML = `
      <div class="transport-bar__section">
        <button class="btn btn--icon" id="btn-stop" title="Stop" aria-label="Stop">
          ${icon('stop')}
        </button>
        <button class="btn btn--icon" id="btn-play" title="Play / Pause" aria-label="Play or Pause">
          ${icon('play', { id: 'play-icon' })}
        </button>
        <button class="btn btn--icon btn--record" id="btn-record" title="Record" aria-label="Record">
          ${icon('record', { size: 16 })}
        </button>
        <button class="btn btn--ghost btn--arm-record" id="btn-arm-record" type="button" title="Arm recording. Recording starts on the first note or drum hit." aria-label="Arm recording">Arm</button>
      </div>

      <div class="beat-indicator" id="beat-indicator">
        ${this._renderBeatDots()}
      </div>
      <div class="save-status" id="save-status" role="status" aria-live="polite">
        <span id="save-status-label">Saved</span>
        <button id="save-retry" type="button" hidden>Retry save</button>
      </div>

      <div class="transport-bar__bpm">
        <input type="number" id="bpm-input" value="${this.transport.bpm}" min="40" max="240" aria-label="BPM" style="width:56px;" />
        <button class="transport-bar__bpm-button" id="bpm-button" type="button" aria-label="Change BPM">${this.transport.bpm}</button>
        <span>BPM</span>
        <button class="transport-bar__tap" id="bpm-tap-button" type="button" aria-label="Tap tempo" title="Tap a steady beat to set the tempo">Tap</button>
      </div>

      <div class="transport-bar__project-key" aria-label="Project key and scale">
        <span class="transport-bar__project-key-label">Key</span>
        <select id="project-root-select" aria-label="Project root note">
          ${NOTE_NAMES.map(note => `<option value="${note}" ${note === this._projectKey.root ? 'selected' : ''}>${note}</option>`).join('')}
        </select>
        <button class="choice-picker-button transport-bar__scale-picker" id="project-scale-picker" type="button" aria-label="Project scale" aria-haspopup="dialog">
          <span class="choice-picker-button__label" id="project-scale-label">${this._scaleLabel(this._projectKey.scale)}</span>
          <span class="choice-picker-button__chevron" aria-hidden="true">${icon('chevronDown', { size: 14 })}</span>
        </button>
        <button class="transport-bar__suggest" id="chord-suggest-button" type="button" aria-label="Suggest next chord" aria-haspopup="dialog" title="Gentle next-chord suggestions for this key">Suggest</button>
        <span class="transport-bar__project-key-label">Meter</span>
        <select id="project-meter-select" aria-label="Project meter">
          ${METER_PICKER_IDS.map(id => {
            const meter = METER_PRESETS[id];
            return `<option value="${id}" ${id === this._projectMeter.id ? 'selected' : ''}>${meterLabel(meter)}</option>`;
          }).join('')}
        </select>
        <select id="project-meter-grouping-select" aria-label="Meter grouping" ${ALLOWED_GROUPINGS[this._projectMeter.id] ? '' : 'hidden disabled'}>
          ${this._renderGroupingOptions()}
        </select>
      </div>

      <div class="transport-bar__spacer"></div>

      <div class="transport-bar__more" id="tb-more">
        <button class="btn btn--ghost arp-toggle" id="btn-arp" title="Hold/Arpeggio" aria-label="Cycle hold/arpeggio mode" style="min-height:32px;padding:2px 10px;font-size:0.75rem;border-radius:var(--radius-sm);min-width:54px;">
          <span class="transport-bar__menu-icon">OFF</span>
          <span class="transport-bar__menu-label">Hold / Arp</span>
        </button>
        <span class="transport-bar__mod" id="mod-display" style="font-size:0.65rem;color:var(--text-tertiary);display:flex;gap:8px;align-items:center;">
          <span>Pitch <span id="mod-pitch" style="color:var(--accent-light);">0%</span></span>
          <span>Mod <span id="mod-mod" style="color:var(--accent-light);">0%</span></span>
          <button id="mod-reset-btn" style="font-size:0.55rem;background:none;border:1px solid var(--surface-3);border-radius:3px;color:var(--text-tertiary);cursor:pointer;padding:0 3px;line-height:1.2;" title="Reset pitch and modulation">↺</button>
        </span>

        <div class="metronome-toggle" id="metronome-toggle">
          <button class="btn btn--icon btn--ghost" id="btn-metronome" title="Metronome" aria-label="Toggle metronome">
            ${icon('metronome', { size: 20 })}
            <span class="transport-bar__menu-label">Metronome</span>
          </button>
        </div>
        <button class="btn btn--icon btn--ghost" id="btn-keys" title="Keyboard shortcuts" aria-label="Show keyboard shortcuts">
          ${icon('keyboard', { size: 18 })}
          <span class="transport-bar__menu-label">Keyboard Controls</span>
        </button>
        <button class="btn btn--ghost backup-status is-unknown" id="btn-backup-status" title="Open backup status" aria-label="Open backup status">
          ${icon('database', { size: 18 })}
          <span class="transport-bar__menu-icon" id="backup-status-label">Backup</span>
          <span class="transport-bar__menu-label">Backup Status</span>
        </button>
        <button class="btn btn--icon btn--ghost" id="btn-settings" title="Settings" aria-label="Open settings">
          ${icon('settings', { size: 20 })}
          <span class="transport-bar__menu-label">Settings</span>
        </button>
      </div>

      <button class="btn btn--icon btn--ghost transport-bar__more-btn" id="tb-more-btn" title="More" aria-label="More options" aria-expanded="false">⋯</button>
    `;

    this._beatDots = this.el.querySelectorAll('.beat-indicator__dot');
    this._bindEvents();
    this._bindResponsiveControls();
    return this.el;
  }

  _bindResponsiveControls() {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(max-width: 560px)');
    const homes = ['.transport-bar__project-key', '#btn-arm-record', '#bpm-tap-button'].map(selector => {
      const node = this.el.querySelector(selector);
      return { node, parent: node.parentNode, next: node.nextSibling };
    });
    const sync = () => {
      this._compact = query.matches;
      const more = this.el.querySelector('#tb-more');
      for (const home of homes) {
        if (this._compact) more.appendChild(home.node);
        else home.parent.insertBefore(home.node, home.next);
      }
      this._syncMoreInteraction();
    };
    query.addEventListener('change', sync);
    sync();
  }

  _syncMoreInteraction() {
    const more = this.el.querySelector('#tb-more');
    const interactive = !this._compact || more.classList.contains('is-open');
    if (!interactive && more.contains(document.activeElement)) this.el.querySelector('#tb-more-btn')?.focus();
    setSubtreeInteractive(more, interactive);
  }

  setSaveState(state) {
    const status = this.el?.querySelector('#save-status');
    if (!status) return;
    status.dataset.state = state;
    status.querySelector('#save-status-label').textContent = {
      saved: 'Saved', pending: 'Unsaved', saving: 'Saving…', error: 'Save failed',
    }[state] || 'Unsaved';
    status.querySelector('#save-retry').hidden = state !== 'error';
    status.title = state === 'error'
      ? 'Changes remain in this tab. Retry saving or export a backup.'
      : 'Workspace save status in this browser';
  }

  _bindEvents() {
    this.el.querySelector('#save-retry').addEventListener('click', () => this.onRetrySave?.());
    // Play/pause
    onActivate(this.el.querySelector('#btn-play'), (e) => {
      e.preventDefault();
      if (this.onPlayToggle) this.onPlayToggle();
      else this.transport.toggle();
    });

    // Stop
    onActivate(this.el.querySelector('#btn-stop'), (e) => {
      e.preventDefault();
      const now = Date.now();
      const isDoubleStop = now - this._lastStopPress < 650;
      this._lastStopPress = now;
      if (this._recordArmed && this.onArmRecordClick) this.onArmRecordClick(false);
      if (this.onStop) this.onStop();
      this.transport.stop();
      if (isDoubleStop && this.onPanicClick) this.onPanicClick();
    });

    // Record
    onActivate(this.el.querySelector('#btn-record'), (e) => {
      e.preventDefault();
      this.setRecordArmed(false);
      if (this.transport.state === TransportState.RECORDING) {
        this.transport.pause();
      } else {
        this.transport.record();
      }
    });

    onActivate(this.el.querySelector('#btn-arm-record'), (e) => {
      e.preventDefault();
      if (this.onArmRecordClick) this.onArmRecordClick(!this._recordArmed);
    });

    // BPM input
    const bpmInput = this.el.querySelector('#bpm-input');
    bpmInput.addEventListener('change', () => {
      this._setBpm(parseInt(bpmInput.value, 10) || 120);
    });
    onActivate(this.el.querySelector('#bpm-button'), (e) => {
      e.preventDefault();
      this._openBpmModal(e.currentTarget);
    });
    this.el.querySelector('#bpm-button')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      this._openBpmModal(e.currentTarget);
    });
    onActivate(this.el.querySelector('#bpm-tap-button'), (e) => {
      e.preventDefault();
      this._registerTap();
    });

    this.el.querySelector('#project-root-select')?.addEventListener('change', () => this._emitProjectKeyChange());
    onActivate(this.el.querySelector('#project-scale-picker'), (event) => {
      event.preventDefault();
      this._openScalePicker(event.currentTarget);
    });
    onActivate(this.el.querySelector('#chord-suggest-button'), (event) => {
      event.preventDefault();
      this._openSuggestPopover(event.currentTarget);
    });
    this.el.querySelector('#project-meter-select')?.addEventListener('change', () => this._emitProjectMeterChange());
    this.el.querySelector('#project-meter-grouping-select')?.addEventListener('change', () => this._emitProjectMeterChange());

    // Metronome toggle
    onActivate(this.el.querySelector('#btn-metronome'), (e) => {
      e.preventDefault();
      const active = this.metronome.toggle();
      this.el.querySelector('#metronome-toggle').classList.toggle('is-active', active);
    });

    // Transport state changes → update play button icon
    this.transport.onStateChange((state) => {
      this._updatePlayButton(state);
      this._updateRecordButton(state);
    });

    // Beat events → update beat indicator
    this.transport.onBeat((beat) => {
      this._updateBeatIndicator(beat);
    });

    // On stop, clear beat indicator
    this.transport.onStateChange((state) => {
      if (state === TransportState.STOPPED) {
        this._clearBeatIndicator();
      }
    });

    // Settings button
    const settingsButton = this.el.querySelector('#btn-settings');
    const activateSettings = (e) => {
      if (e.type === 'click' && e.detail !== 0) return;
      e.preventDefault();
      this.closeMore();
      if (this.onSettingsClick) this.onSettingsClick(e.currentTarget);
    };
    settingsButton?.addEventListener('pointerdown', activateSettings);
    settingsButton?.addEventListener('click', activateSettings);

    const backupButton = this.el.querySelector('#btn-backup-status');
    const activateBackup = (e) => {
      if (e.type === 'click' && e.detail !== 0) return;
      e.preventDefault();
      this.closeMore();
      if (this.onBackupClick) this.onBackupClick(e.currentTarget);
    };
    backupButton?.addEventListener('pointerdown', activateBackup);
    backupButton?.addEventListener('click', activateBackup);

    // Hold/Arp toggle
    onActivate(this.el.querySelector('#btn-arp'), (e) => {
      e.preventDefault();
      if (this.onArpClick) this.onArpClick();
    });

    // Keys shortcut reference
    onActivate(this.el.querySelector('#btn-keys'), (e) => {
      e.preventDefault();
      if (this.onKeysClick) this.onKeysClick();
    });

    // Mod reset
    onActivate(this.el.querySelector('#mod-reset-btn'), (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.onModResetClick) this.onModResetClick();
    });

    // More dropdown toggle
    const toggleMore = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      if (now - this._lastMoreToggle < 250) return;
      this._lastMoreToggle = now;
      const more = this.el.querySelector('#tb-more');
      if (!more) return;
      const shouldOpen = !more.classList.contains('is-open');
      if (shouldOpen && this.onMoreOpen) this.onMoreOpen();
      more.classList.toggle('is-open', shouldOpen);
      const moreBtn = this.el.querySelector('#tb-more-btn');
      moreBtn?.classList.toggle('is-active', shouldOpen);
      moreBtn?.setAttribute('aria-expanded', String(shouldOpen));
      this._syncMoreInteraction();
    };
    onActivate(this.el.querySelector('#tb-more-btn'), toggleMore);
  }

  _scaleLabel(scaleName) {
    return SCALES[scaleName]?.name || SCALES.major.name;
  }

  _scaleGroups() {
    const groups = new Map();
    Object.entries(SCALES)
      .filter(([key]) => key !== 'chromatic')
      .forEach(([key, scale]) => {
        const family = scale.family || 'western';
        if (!groups.has(family)) groups.set(family, []);
        groups.get(family).push({
          value: key,
          label: scale.name,
          kicker: scale.degreePattern || '',
          description: scale.description || '',
          tags: [scaleFamilyLabel(family), ...(scale.aliases || [])],
        });
      });

    return [...groups.entries()].map(([family, items]) => ({
      id: family,
      label: scaleFamilyLabel(family),
      items,
    }));
  }

  _openScalePicker(anchor) {
    this._scalePicker?.close();
    this._scalePicker = new ChoicePicker({
      title: 'Choose Scale',
      groups: this._scaleGroups(),
      selectedValue: this._projectKey.scale,
      searchPlaceholder: 'Search scales...',
      onSelect: (value) => {
        this._emitProjectKeyChange({ scale: value });
      },
    });
    this._scalePicker.open(anchor);
  }

  _currentProgressionDegreeIndex() {
    const prog = this._projectProgression;
    if (!prog?.enabled || !prog.steps?.length) return null;
    const step = prog.steps[prog.activeStepIndex] || prog.steps[0];
    const parsed = parseDegreeToken(step?.degree);
    return parsed ? parsed.degreeIndex : null;
  }

  _openSuggestPopover(opener) {
    this._closeSuggestPopover();
    const suggestions = suggestNextChords(this._projectKey, {
      progression: this._projectProgression,
      currentDegreeIndex: this._currentProgressionDegreeIndex(),
    });

    const overlay = document.createElement('div');
    overlay.className = 'suggest-popover-backdrop';
    const intro = this._projectProgression?.enabled
      ? `Where your changes could go from <strong>${progressionButtonLabel(this._projectProgression).replace('Changes: ', '')}</strong>`
      : `Some chords that sit well in <strong>${this._projectKey.root} ${this._scaleLabel(this._projectKey.scale)}</strong>`;
    overlay.innerHTML = `
      <div class="suggest-popover" role="dialog" aria-modal="true" aria-label="Next chord suggestions">
        <div class="suggest-popover__header">
          <span class="suggest-popover__title">Where to next?</span>
          <button class="suggest-popover__close" id="suggest-close" type="button" aria-label="Close">${icon('x', { size: 16 })}</button>
        </div>
        <p class="suggest-popover__intro">${intro}</p>
        <div class="suggest-popover__list">
          ${suggestions.length ? suggestions.map((s, i) => `
            <button class="suggest-chord" type="button" data-index="${i}">
              <span class="suggest-chord__roman">${s.roman}</span>
              <span class="suggest-chord__notes">${s.noteNames.join(' · ')}</span>
              <span class="suggest-chord__reason">${s.reason}</span>
            </button>
          `).join('') : '<p class="suggest-popover__empty">No suggestions for this scale yet.</p>'}
        </div>
        <p class="suggest-popover__hint">Tap a chord to hear it. Suggestions never change what you play.</p>
      </div>
    `;
    this._suggestPopover = overlay;
    this._suggestTeardown = mountModal(overlay, {
      initialFocus: '#suggest-close',
      onDismiss: () => this._closeSuggestPopover(),
      returnFocus: opener,
    });

    onActivate(overlay.querySelector('#suggest-close'), (e) => {
      e.preventDefault();
      this._closeSuggestPopover();
    });
    overlay.querySelectorAll('.suggest-chord').forEach(button => {
      onActivate(button, (e) => {
        e.preventDefault();
        const index = Number(button.dataset.index);
        const chord = suggestions[index];
        if (chord && this.onPreviewChord) this.onPreviewChord(chord.midis);
        button.classList.remove('is-playing');
        void button.offsetWidth;
        button.classList.add('is-playing');
      });
    });
  }

  _closeSuggestPopover() {
    const teardown = this._suggestTeardown;
    this._suggestTeardown = null;
    this._suggestPopover = null;
    teardown?.();
  }

  setArpLabel(mode) {
    const btn = this.el?.querySelector('#btn-arp');
    if (!btn) return;
    btn.classList.remove('is-arp', 'is-hold');
    const label = btn.querySelector('.transport-bar__menu-icon');
    if (!label) return;
    if (mode === ARP_MODES.ARP) {
      btn.classList.add('is-arp');
      label.textContent = 'ARP';
    } else if (mode === ARP_MODES.HOLD) {
      btn.classList.add('is-hold');
      label.textContent = 'HLD';
    } else {
      label.textContent = 'OFF';
    }
  }

  closeMore() {
    this.el?.querySelector('#tb-more')?.classList.remove('is-open');
    this._syncMoreInteraction();
    const btn = this.el?.querySelector('#tb-more-btn');
    btn?.classList.remove('is-active');
    btn?.setAttribute('aria-expanded', 'false');
  }

  setBackupStatus(status = {}) {
    const btn = this.el?.querySelector('#btn-backup-status');
    if (!btn) return;
    const state = status.state || 'unknown';
    btn.classList.remove('is-ok', 'is-warning', 'is-danger', 'is-unknown', 'is-auto', 'is-permission');
    btn.classList.add(`is-${state}`);
    const label = btn.querySelector('#backup-status-label');
    if (label) label.textContent = status.shortLabel || status.label || 'Backup';
    const title = status.advice || status.label || 'Open backup status';
    btn.title = title;
    btn.setAttribute('aria-label', title);
  }

  setModDisplay(pitch, mod) {
    const p = this.el?.querySelector('#mod-pitch');
    const m = this.el?.querySelector('#mod-mod');
    if (p) p.textContent = `${pitch}%`;
    if (m) m.textContent = `${mod}%`;
  }

  setRecordArmed(armed) {
    this._recordArmed = !!armed;
    const btn = this.el?.querySelector('#btn-arm-record');
    if (!btn) return;
    btn.classList.toggle('is-armed', this._recordArmed);
    btn.setAttribute('aria-pressed', String(this._recordArmed));
    btn.title = this._recordArmed
      ? 'Armed. Recording starts on the first note or drum hit.'
      : 'Arm recording. Recording starts on the first note or drum hit.';
  }

  setProjectKey(context = {}) {
    this._projectKey = normalizeMusicalContext(context);
    const root = this.el?.querySelector('#project-root-select');
    const scaleLabel = this.el?.querySelector('#project-scale-label');
    const scaleButton = this.el?.querySelector('#project-scale-picker');
    if (root) root.value = this._projectKey.root;
    if (scaleLabel) scaleLabel.textContent = this._scaleLabel(this._projectKey.scale);
    if (scaleButton) {
      scaleButton.title = scaleDescription(this._projectKey.scale);
      scaleButton.setAttribute('aria-label', `Project scale: ${this._scaleLabel(this._projectKey.scale)}`);
    }
  }

  setProjectProgression(value = {}) {
    this._projectProgression = normalizeProgressionContext(value);
  }

  setProjectMeter(meter = '4/4') {
    this._projectMeter = normalizeMeter(meter);
    const select = this.el?.querySelector('#project-meter-select');
    if (select) select.value = this._projectMeter.id || '4/4';
    const grouping = this.el?.querySelector('#project-meter-grouping-select');
    if (grouping) {
      grouping.innerHTML = this._renderGroupingOptions();
      grouping.value = this._groupingValue(this._projectMeter.grouping);
      grouping.hidden = !ALLOWED_GROUPINGS[this._projectMeter.id];
      grouping.disabled = !ALLOWED_GROUPINGS[this._projectMeter.id];
    }
    this.updateTimeSignature();
  }

  _emitProjectKeyChange(partial = {}) {
    const root = this.el?.querySelector('#project-root-select')?.value;
    const scale = partial.scale || this._projectKey.scale;
    const correction = partial.correction || this.el?.querySelector('#project-correction-select')?.value || this._projectKey.correction;
    this.setProjectKey({ root, scale, correction });
    if (this.onProjectKeyChange) this.onProjectKeyChange({ ...this._projectKey });
  }

  _emitProjectMeterChange() {
    const id = this.el?.querySelector('#project-meter-select')?.value || '4/4';
    const groupingValue = this.el?.querySelector('#project-meter-grouping-select')?.value;
    const next = normalizeMeter(id);
    if (groupingValue && ALLOWED_GROUPINGS[id]) {
      next.grouping = groupingValue.split('+').map(value => Number(value));
      next.pulseCount = next.grouping.length;
    }
    this.setProjectMeter(next);
    if (this.onProjectMeterChange) this.onProjectMeterChange({ ...this._projectMeter });
  }

  _groupingValue(grouping = []) {
    return Array.isArray(grouping) ? grouping.join('+') : '';
  }

  _renderGroupingOptions() {
    const options = ALLOWED_GROUPINGS[this._projectMeter.id] || [];
    if (!options.length) return '<option value="">Grouping</option>';
    const current = this._groupingValue(this._projectMeter.grouping);
    return options.map(grouping => {
      const value = this._groupingValue(grouping);
      return `<option value="${value}" ${value === current ? 'selected' : ''}>${value}</option>`;
    }).join('');
  }

  syncFromTransport() {
    this._syncBpmUi();
    this.setProjectMeter(this.transport.meter || this.transport.timeSignature);
    this.updateTimeSignature();
    this._clearBeatIndicator();
  }

  _setBpm(value) {
    this.transport.bpm = value;
    this._syncBpmUi();
    if (this.onBpmChange) this.onBpmChange(this.transport.bpm);
  }

  _registerTap() {
    const tapButton = this.el?.querySelector('#bpm-tap-button');
    // Brief visual pulse so each tap feels registered.
    if (tapButton) {
      tapButton.classList.remove('is-tapping');
      // Force reflow so the class re-add restarts the animation on rapid taps.
      void tapButton.offsetWidth;
      tapButton.classList.add('is-tapping');
    }
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const bpm = this._tapTempo.tap(now);
    if (bpm != null) this._setBpm(bpm);
  }

  _syncBpmUi() {
    const bpmInput = this.el?.querySelector('#bpm-input');
    const bpmButton = this.el?.querySelector('#bpm-button');
    if (bpmInput) bpmInput.value = this.transport.bpm;
    if (bpmButton) bpmButton.textContent = this.transport.bpm;
  }

  _openBpmModal(opener) {
    this._closeBpmModal();
    let draft = this.transport.bpm;
    const overlay = document.createElement('div');
    overlay.className = 'bpm-modal-backdrop';
    overlay.innerHTML = `
      <div class="bpm-modal" role="dialog" aria-modal="true" aria-label="Change BPM">
        <div class="bpm-modal__header">
          <span>BPM</span>
          <strong id="bpm-modal-value">${draft}</strong>
        </div>
        <input class="bpm-modal__input" id="bpm-modal-input" type="number" inputmode="numeric" min="40" max="240" value="${draft}" aria-label="BPM value" />
        <div class="bpm-modal__steps" aria-label="BPM adjustments">
          <button class="btn btn--ghost" type="button" data-bpm-step="-10">-10</button>
          <button class="btn btn--ghost" type="button" data-bpm-step="-1">-1</button>
          <button class="btn btn--ghost" type="button" data-bpm-step="1">+1</button>
          <button class="btn btn--ghost" type="button" data-bpm-step="10">+10</button>
        </div>
        <div class="bpm-modal__actions">
          <button class="btn btn--ghost" id="bpm-modal-cancel" type="button">Cancel</button>
          <button class="btn btn--primary" id="bpm-modal-save" type="button">Save</button>
        </div>
      </div>
    `;
    this._bpmModal = overlay;
    this._bpmModalTeardown = mountModal(overlay, {
      initialFocus: '#bpm-modal-input',
      onDismiss: () => this._closeBpmModal(),
      returnFocus: opener,
    });

    const input = overlay.querySelector('#bpm-modal-input');
    const value = overlay.querySelector('#bpm-modal-value');
    const syncDraft = (next) => {
      draft = Math.max(40, Math.min(240, Math.round(Number(next) || 120)));
      input.value = draft;
      value.textContent = draft;
    };
    input.addEventListener('input', () => {
      const parsed = Number(input.value);
      if (Number.isFinite(parsed)) {
        draft = Math.max(40, Math.min(240, Math.round(parsed)));
        value.textContent = draft;
      }
    });
    overlay.querySelectorAll('[data-bpm-step]').forEach(button => {
      onActivate(button, (e) => {
        e.preventDefault();
        syncDraft(draft + Number(button.dataset.bpmStep));
      });
    });
    onActivate(overlay.querySelector('#bpm-modal-cancel'), (e) => {
      e.preventDefault();
      this._closeBpmModal();
    });
    onActivate(overlay.querySelector('#bpm-modal-save'), (e) => {
      e.preventDefault();
      syncDraft(input.value);
      this._setBpm(draft);
      this._closeBpmModal();
    });
  }

  _closeBpmModal() {
    const teardown = this._bpmModalTeardown;
    this._bpmModalTeardown = null;
    this._bpmModal = null;
    teardown?.();
  }

  updateTimeSignature() {
    const indicator = this.el?.querySelector('#beat-indicator');
    if (!indicator) return;
    indicator.innerHTML = this._renderBeatDots();
    this._beatDots = this.el.querySelectorAll('.beat-indicator__dot');
  }

  _renderBeatDots() {
    const beats = Math.max(1, pulseCountForMeter(this.transport?.meter || this.transport?.timeSignature));
    return Array.from({ length: beats }, (_, i) =>
      `<div class="beat-indicator__dot" data-beat="${i}"></div>`
    ).join('');
  }

  _updatePlayButton(state) {
    const btn = this.el.querySelector('#btn-play');
    const isPlaying = state === TransportState.PLAYING || state === TransportState.RECORDING;
    btn.innerHTML = isPlaying ? icon('pause') : icon('play');
  }

  _updateRecordButton(state) {
    const btn = this.el.querySelector('#btn-record');
    btn.classList.toggle('is-active', state === TransportState.RECORDING);
    if (state === TransportState.RECORDING) this.setRecordArmed(false);
  }

  _updateBeatIndicator(beat) {
    this._beatDots.forEach((dot, i) => {
      dot.classList.remove('is-active', 'is-accent');
      if (i === beat) {
        dot.classList.add(beat === 0 ? 'is-accent' : 'is-active');
      }
    });
  }

  _clearBeatIndicator() {
    this._beatDots.forEach(dot => {
      dot.classList.remove('is-active', 'is-accent');
    });
  }
}
