/** Shared pitch bend for live performance and recorded playback. */

export function bendSources(voice) {
  return [
    ...(voice?.oscillators || []),
    ...(voice?.oscillators2 || []),
    voice?.osc,
    voice?.osc2,
    voice?.fmMod,
  ].filter(Boolean);
}

function baseDetune(osc) {
  if (osc._baseDetune == null) {
    const current = Number(osc.detune?.value);
    osc._baseDetune = Number.isFinite(current) ? current : 0;
  }
  return osc._baseDetune;
}

/** Add `cents` to one voice's original tuning. Sample rates scale from their unbent base. */
export function applyBendToVoice(voice, cents, time) {
  if (!voice) return;
  const bend = Number(cents) || 0;
  for (const osc of bendSources(voice)) {
    try { osc.detune?.setTargetAtTime(baseDetune(osc) + bend, time, 0.02); } catch (_) { /* node already stopped */ }
  }
  if (voice.playbackRateBase && voice.source?.playbackRate) {
    const rate = voice.playbackRateBase * Math.pow(2, bend / 1200);
    try { voice.source.playbackRate.setTargetAtTime(rate, time, 0.02); } catch (_) { /* node already stopped */ }
  }
}

/** Remember `cents` on the synth and retune every voice that is already playing. */
export function applyVoiceBend(synth, cents, time) {
  if (!synth) return;
  synth._bendCents = Number(cents) || 0;
  const voices = synth._voices;
  if (!voices) return;
  for (const voice of voices.values()) applyBendToVoice(voice, synth._bendCents, time);
}
