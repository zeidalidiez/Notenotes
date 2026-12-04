/** Shared pitch bend for live performance and offline rendering. */

export function voiceOscillators(voice) {
  return [
    ...(voice?.oscillators || []),
    ...(voice?.oscillators2 || []),
    voice?.osc,
    voice?.osc2,
  ].filter(Boolean);
}

export function applyVoiceBend(synth, cents, time) {
  const voices = synth?._voices;
  if (!voices) return;
  for (const [, voice] of voices) {
    for (const osc of voiceOscillators(voice)) {
      try { osc.detune?.setTargetAtTime(cents, time, 0.02); } catch (_) { /* param may already be stopped */ }
    }
    if (voice.playbackRateBase && voice.source?.playbackRate) {
      const rate = voice.playbackRateBase * Math.pow(2, cents / 1200);
      try { voice.source.playbackRate.setTargetAtTime(rate, time, 0.02); } catch (_) { /* same */ }
    }
  }
}
