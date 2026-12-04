/**
 * Chrome quantizes AudioScheduledSourceNode.stop() onto a 128-frame render
 * quantum. An OfflineAudioContext sometimes applies that stop, or a buffer
 * start scheduled in the same graph, one quantum late. Hold the gain at zero
 * at the musical end. Live contexts still stop one quantum later so the voice
 * can be freed; offline contexts let rendering finish the nodes, because a
 * queued stop() is what makes the start slip.
 */
export function rendersOffline(ctx) {
  return typeof ctx?.startRendering === 'function';
}

export function stopAfterSilence(gainParam, sources, silentAt, sampleRate = 44100, offline = false) {
  const at = Number(silentAt);
  if (!Number.isFinite(at)) return;
  const rate = Number(sampleRate) > 0 ? Number(sampleRate) : 44100;
  try { gainParam?.setValueAtTime(0, at); } catch (_) { /* live stop below still frees the node */ }
  if (offline) return;
  const stopAt = at + (128 / rate);
  const list = Array.isArray(sources) ? sources : [sources];
  for (const source of list) {
    try { source?.stop?.(stopAt); } catch (_) { /* already stopped */ }
  }
}
