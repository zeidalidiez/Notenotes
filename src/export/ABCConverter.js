/** Exact tick-to-notation conversion shared by ABC downloads and sheet music. */
import { meterToTimeSignature, quarterBpmForMeter, ticksPerBarForMeter } from '../engine/Meter.js';
import { MAX_IMPORTED_TICKS } from '../engine/ImportLimits.js';
import { NOTE_NAMES, SCALES, normalizeMusicalContext } from '../engine/MusicTheory.js';
import { canonicalDrumId, GM_DRUM_NOTES } from '../instruments/drumKits.js';

const PPQ = 480;
const NATURAL_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const LETTER_FOR_NATURAL_PC = { 0: 'C', 2: 'D', 4: 'E', 5: 'F', 7: 'G', 9: 'A', 11: 'B' };
const ALTER_PREFIX = { 1: '^', 0: '=', '-1': '_' };
const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];

// Major keys within seven accidentals. Enharmonic pairs stay so a stored
// sharp root (C#, F#) can keep its name, while D#/G#/A# fall through to the
// flatter spelling abcjs can render.
const MAJOR_KEYS = [
  { fifths: 0, abc: 'C', pc: 0 },
  { fifths: 1, abc: 'G', pc: 7 },
  { fifths: 2, abc: 'D', pc: 2 },
  { fifths: 3, abc: 'A', pc: 9 },
  { fifths: 4, abc: 'E', pc: 4 },
  { fifths: 5, abc: 'B', pc: 11 },
  { fifths: 6, abc: 'F#', pc: 6 },
  { fifths: 7, abc: 'C#', pc: 1 },
  { fifths: -1, abc: 'F', pc: 5 },
  { fifths: -2, abc: 'Bb', pc: 10 },
  { fifths: -3, abc: 'Eb', pc: 3 },
  { fifths: -4, abc: 'Ab', pc: 8 },
  { fifths: -5, abc: 'Db', pc: 1 },
  { fifths: -6, abc: 'Gb', pc: 6 },
  { fifths: -7, abc: 'Cb', pc: 11 },
];

// Offset from the parent major tonic up to the mode tonic.
const CHURCH_MODES = {
  major: { offset: 0, suffix: '' },
  dorian: { offset: 2, suffix: 'dor' },
  phrygian: { offset: 4, suffix: 'phr' },
  lydian: { offset: 5, suffix: 'lyd' },
  mixolydian: { offset: 7, suffix: 'mix' },
  minor: { offset: 9, suffix: 'min' },
  locrian: { offset: 11, suffix: 'loc' },
};

// abcjs assigns these mode keys a different signature than the parent major.
const MODE_KEY_REJECTS = new Set(['A#dor', 'C#lyd', 'D#lyd', 'G#lyd', 'A#lyd', 'D#mix', 'A#mix']);

function integer(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : fallback;
}

function durationSuffix(ticks) {
  let a = ticks;
  let b = PPQ / 2;
  while (b) [a, b] = [b, a % b];
  const numerator = ticks / a;
  const denominator = (PPQ / 2) / a;
  return denominator === 1 ? (numerator === 1 ? '' : String(numerator)) : `${numerator}/${denominator}`;
}

// Use drawable note values and explicit tuplets before falling back to an exact
// fraction for an unquantized tick. Complex spans are tied across these values.
const DURATIONS = [1920, 960, 480, 240, 120, 60, 30, 15].flatMap(base => [
  { ticks: base, written: base, prefix: '' },
  { ticks: base * 1.5, written: base * 1.5, prefix: '' },
  { ticks: base * 1.75, written: base * 1.75, prefix: '' },
  { ticks: base * 2 / 3, written: base, prefix: '(3:2:1' },
  { ticks: base * 4 / 5, written: base, prefix: '(5:4:1' },
]).filter(value => Number.isInteger(value.ticks)).sort((a, b) => b.ticks - a.ticks);

function lowerRank(left, right) {
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] < right[i];
  return false;
}

function signatureFromFifths(fifths) {
  const alterByLetter = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  if (fifths > 0) for (let i = 0; i < fifths; i++) alterByLetter[SHARP_ORDER[i]] = 1;
  if (fifths < 0) for (let i = 0; i < -fifths; i++) alterByLetter[FLAT_ORDER[i]] = -1;
  const byPitch = new Map();
  for (const letter of Object.keys(NATURAL_PC)) {
    byPitch.set((NATURAL_PC[letter] + alterByLetter[letter] + 12) % 12, { letter, alter: alterByLetter[letter] });
  }
  return { fifths, alterByLetter, byPitch, preferSharps: fifths >= 0 };
}

function majorKeyForPc(pc, { preferredAbc = '', rootPc = pc, rootLetter = '' } = {}) {
  const spellsRoot = (fifths) => signatureFromFifths(fifths).byPitch.get(rootPc)?.letter === rootLetter;
  return MAJOR_KEYS
    .filter(key => key.pc === pc)
    .sort((a, b) => {
      const prefer = Number(b.abc === preferredAbc) - Number(a.abc === preferredAbc);
      if (prefer) return prefer;
      const spelled = Number(spellsRoot(b.fifths)) - Number(spellsRoot(a.fifths));
      if (spelled) return spelled;
      const size = Math.abs(a.fifths) - Math.abs(b.fifths);
      if (size) return size;
      return a.fifths - b.fifths;
    })[0];
}

function bestKeyForScale(rootPc, intervals) {
  const scalePcs = intervals.map(interval => (rootPc + interval) % 12);
  let best = null;
  for (const key of MAJOR_KEYS) {
    const signature = signatureFromFifths(key.fifths);
    const outsiders = scalePcs.filter(pc => !signature.byPitch.has(pc)).length;
    const minorTonic = (key.pc + 9) % 12;
    const tonicDistance = key.pc === rootPc || minorTonic === rootPc ? 0 : 1;
    const rank = [outsiders, tonicDistance, Math.abs(key.fifths), key.fifths];
    if (!best || lowerRank(rank, best.rank)) best = { key, rank };
  }
  return { fifths: best.key.fifths, abc: best.key.abc };
}

function notationKey(context) {
  const normalized = normalizeMusicalContext(context);
  const rootPc = Math.max(0, NOTE_NAMES.indexOf(normalized.root));
  const mode = CHURCH_MODES[normalized.scale];
  let fifths;
  let abc;
  if (mode) {
    const parent = majorKeyForPc((rootPc - mode.offset + 12) % 12, {
      preferredAbc: normalized.scale === 'major' ? normalized.root : '',
      rootPc,
      rootLetter: normalized.root[0],
    });
    fifths = parent.fifths;
    if (normalized.scale === 'major') abc = parent.abc;
    else {
      const modeKey = `${normalized.root}${mode.suffix}`;
      abc = MODE_KEY_REJECTS.has(modeKey) ? parent.abc : modeKey;
    }
  } else {
    const intervals = SCALES[normalized.scale]?.intervals || SCALES.major.intervals;
    const chosen = bestKeyForScale(rootPc, intervals);
    fifths = chosen.fifths;
    abc = chosen.abc;
  }
  return { ...signatureFromFifths(fifths), abc };
}

function spelledNote(midi, signature) {
  const pc = ((midi % 12) + 12) % 12;
  const diatonic = signature.byPitch.get(pc);
  let letter;
  let alter;
  if (diatonic) {
    letter = diatonic.letter;
    alter = diatonic.alter;
  } else if (LETTER_FOR_NATURAL_PC[pc]) {
    letter = LETTER_FOR_NATURAL_PC[pc];
    alter = 0;
  } else if (signature.preferSharps) {
    letter = LETTER_FOR_NATURAL_PC[(pc + 11) % 12];
    alter = 1;
  } else {
    letter = LETTER_FOR_NATURAL_PC[(pc + 1) % 12];
    alter = -1;
  }
  return { letter, alter, octave: Math.floor((midi - alter) / 12) - 1 };
}

function abcPitch(midi, accidentals, signature) {
  const spelling = spelledNote(midi, signature);
  const id = `${spelling.letter}${spelling.octave}`;
  const current = accidentals.has(id) ? accidentals.get(id) : signature.alterByLetter[spelling.letter];
  let prefix = '';
  if (spelling.alter !== current) {
    prefix = ALTER_PREFIX[spelling.alter] || '';
    accidentals.set(id, spelling.alter);
  }
  const body = spelling.octave >= 5
    ? spelling.letter.toLowerCase() + "'".repeat(spelling.octave - 5)
    : spelling.letter + ','.repeat(Math.max(0, 4 - spelling.octave));
  return prefix + body;
}

function snippetEvents(snippet) {
  const isDrum = snippet.type === 'drum';
  return (isDrum ? snippet.hits || [] : snippet.notes || [])
    .filter(event => event.velocity !== 0)
    .map(event => ({
      pitch: isDrum ? (GM_DRUM_NOTES[canonicalDrumId(event.type)] ?? -1) : integer(event.pitch ?? event.midi ?? event.note, -1),
      start: Math.max(0, integer(event.startTick ?? event.tick ?? event.timeTick)),
      duration: Math.max(1, integer(isDrum ? 120 : event.durationTick ?? event.durationTicks ?? event.duration, PPQ)),
    }))
    .filter(event => event.pitch >= 0 && event.pitch <= 127 && event.start + event.duration <= MAX_IMPORTED_TICKS)
    .sort((a, b) => a.start - b.start || b.duration - a.duration || a.pitch - b.pitch);
}

// Equal onsets and lengths form chords. Independent overlapping lengths need
// separate ABC voices so no note onset or release moves to fit another note.
function allocateVoices(events) {
  const groups = new Map();
  for (const event of events) {
    const key = `${event.start}:${event.duration}`;
    if (!groups.has(key)) groups.set(key, { start: event.start, end: event.start + event.duration, pitches: [] });
    groups.get(key).pitches.push(event.pitch);
  }
  const voices = [];
  for (const event of groups.values()) {
    let voice = voices.find(candidate => candidate.at(-1).end <= event.start);
    if (!voice) voices.push(voice = []);
    voice.push(event);
  }
  return voices.length ? voices : [[]];
}

function renderVoice(events, duration, ticksPerBar, signature) {
  const tokens = [];
  const accidentals = new Map();
  let cursor = 0;
  const append = (end, pitches = []) => {
    while (cursor < end) {
      const available = Math.min(end, (Math.floor(cursor / ticksPerBar) + 1) * ticksPerBar) - cursor;
      const value = DURATIONS.find(candidate => candidate.ticks <= available)
        || { ticks: available, written: available, prefix: '' };
      const next = cursor + value.ticks;
      const names = pitches.map(pitch => abcPitch(pitch, accidentals, signature));
      const note = names.length > 1 ? `[${names.join('')}]` : (names[0] || 'z');
      tokens.push(value.prefix + note + durationSuffix(value.written) + (pitches.length && next < end ? '-' : ''));
      cursor = next;
      if (cursor % ticksPerBar === 0) {
        tokens.push('|');
        accidentals.clear();
      }
    }
  };
  for (const event of events) {
    append(event.start);
    append(event.end, event.pitches);
  }
  append(duration);
  if (tokens.at(-1) !== '|') tokens.push('|');
  return tokens.join(' ');
}

export function snippetToABC(snippet, options = {}) {
  const meter = snippet.meter || snippet.timeSignature;
  const timeSig = meterToTimeSignature(meter);
  const ticksPerBar = ticksPerBarForMeter(meter, PPQ);
  const bpm = quarterBpmForMeter(meter, snippet.bpm || 120);
  const title = String(options.title || snippet.name || 'Notenotes Sketch').replace(/[\r\n\x00-\x1f%]/g, ' ');
  const events = snippetEvents(snippet);
  const duration = events.reduce((end, event) => Math.max(end, event.start + event.duration),
    Math.min(MAX_IMPORTED_TICKS, Math.max(1, integer(snippet.durationTicks, ticksPerBar))));
  const voices = allocateVoices(events);
  // Drum hits stay on the General MIDI pitches. The percussion staff is
  // declared in C, so the note spelling has to use that same signature.
  const signature = notationKey(snippet.type === 'drum'
    ? { root: 'C', scale: 'major' }
    : (options.musicalContext || snippet.musicalContext));
  const header = [`X:${options.index || 1}`, `T:${title}`, `M:${timeSig.beats}/${timeSig.subdivision}`, 'L:1/8', `Q:1/4=${bpm}`];
  if (voices.length > 1) {
    header.push(`%%score (${voices.map((_, i) => i + 1).join(' ')})`);
    voices.forEach((_, i) => header.push(`V:${i + 1}`));
  }
  header.push(snippet.type === 'drum' ? 'K:C clef=perc' : `K:${signature.abc}`);
  return [...header, ...voices.map((voice, i) =>
    `${voices.length > 1 ? `[V:${i + 1}] ` : ''}${renderVoice(voice, duration, ticksPerBar, signature)}`)].join('\n');
}

export function projectToABC(project) {
  return (project?.snippets || []).filter(snippet => snippet.type !== 'audio')
    .map((snippet, i) => snippetToABC(snippet, {
      title: `${project.name} - ${snippet.name || `Snippet ${i + 1}`}`,
      index: i + 1,
      musicalContext: project?.musicalContext,
    })).join('\n\n');
}
