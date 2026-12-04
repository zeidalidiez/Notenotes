import test from 'node:test';
import assert from 'node:assert/strict';
import abcjs from 'abcjs';
import { snippetToABC, projectToABC } from '../../src/export/ABCConverter.js';

function score(notes, options = {}) {
  const abc = snippetToABC({ type: 'midi', bpm: 120, durationTicks: 3840, notes, ...options });
  const tune = abcjs.parseOnly(abc)[0];
  assert.equal(tune.warnings, undefined, 'abcjs accepts the notation');
  const voices = [];
  for (const line of tune.lines) for (const staff of line.staff || []) {
    staff.voices.forEach((elements, index) => {
      voices[index] ||= [];
      let timing = voices[index].reduce((sum, event) => sum + event.duration, 0);
      let multiplier = 1;
      for (const element of elements) {
        if (element.el_type !== 'note') continue;
        if (element.startTriplet) multiplier = element.tripletMultiplier;
        const duration = element.duration * multiplier;
        voices[index].push({ ...element, timing, duration });
        timing += duration;
        if (element.endTriplet) multiplier = 1;
      }
    });
  }
  return { abc, voices };
}

test('ABC preserves simultaneous chords and independently overlapping note lengths', () => {
  const { voices } = score([
    ...[60, 64, 67].map(pitch => ({ pitch, startTick: 0, durationTick: 480 })),
    { pitch: 72, startTick: 240, durationTick: 960 },
  ]);
  assert.equal(voices.length, 2);
  assert.equal(voices[0][0].pitches.length, 3);
  assert.equal(voices[0][0].duration * 1920, 480);
  const overlap = voices[1].find(event => event.pitches?.length);
  assert.equal(overlap.timing * 1920, 240);
  assert.equal(overlap.duration * 1920, 960);
});

test('ABC splits sustained notes and rests at bars, ties notes, and retains fractional rhythms', () => {
  const { abc, voices } = score([
    { pitch: 60, startTick: 1800, durationTick: 200 },
    { pitch: 62, startTick: 2080, durationTick: 80 },
  ]);
  assert.match(abc, /C1\/2- \| \(3:2:1C1\/2/);
  const note = voices[0].find(event => event.pitches?.[0]?.name === 'D');
  assert.ok(Math.abs(note.timing * 1920 - 2080) < 1e-8);
  assert.ok(Math.abs(note.duration * 1920 - 80) < 1e-8);
  const total = voices[0].reduce((sum, event) => sum + event.duration, 0);
  assert.ok(Math.abs(total * 1920 - 3840) < 1e-8);
});

test('drum ABC uses the same General MIDI pitch as MIDI export', () => {
  const abc = snippetToABC({
    type: 'drum',
    durationTicks: 960,
    hits: [
      { type: 'tomLow', startTick: 0, velocity: 0.8 },
      { type: 'not-a-drum', startTick: 480, velocity: 0.8 },
    ],
  });
  const body = abc.split('\n').at(-1);
  assert.match(body, /A,,/);
  assert.equal((body.match(/[A-Ga-g]/g) || []).length, 1);
});

test('a project key does not change percussion pitches', () => {
  const abc = snippetToABC({
    type: 'drum',
    durationTicks: 480,
    hits: [{ type: 'hihat', startTick: 0, velocity: 0.8 }],
  }, { musicalContext: { root: 'G', scale: 'major' } });
  assert.match(abc, /K:C clef=perc/);
  assert.match(abc, /\^F,,/);
  assert.doesNotMatch(abc.split('\n').at(-1), /(^|[^A-Ga-g\^_=])F,,/);
});

function quarters(pitches) {
  return pitches.map((pitch, index) => ({ pitch, startTick: index * 480, durationTick: 480 }));
}

function melody(abc) {
  return abc.split('\n')
    .filter(line => !/^[A-Z]:/.test(line))
    .join(' ')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

test('sharp keys spell diatonic notes from the signature and chromatic notes with sharps', () => {
  const { abc } = score(quarters([67, 69, 71, 72, 74, 76, 78, 61, 65, 70]), {
    musicalContext: { root: 'G', scale: 'major' },
    durationTicks: 4800,
  });
  assert.match(abc, /K:G/);
  assert.equal(melody(abc), 'G2 A2 B2 c2 d2 e2 f2 ^C2 =F2 ^A2');
});

test('flat keys spell signature notes without extra accidentals and chromatic notes with flats', () => {
  const { abc } = score(quarters([65, 67, 69, 70, 72, 61]), {
    musicalContext: { root: 'F', scale: 'major' },
    durationTicks: 2880,
  });
  assert.match(abc, /K:F/);
  assert.equal(melody(abc), 'F2 G2 A2 B2 c2 _D2');
});

test('Eb major is the signature for D# major, and Bb keeps its two flats', () => {
  const enharmonic = snippetToABC({
    type: 'midi',
    musicalContext: { root: 'D#', scale: 'major' },
    durationTicks: 480,
    notes: [{ pitch: 63, startTick: 0, durationTick: 480 }],
  });
  assert.match(enharmonic, /K:Eb/);
  assert.match(enharmonic, /\nE2 \|/);

  const { abc } = score(quarters([70, 63]), {
    musicalContext: { root: 'A#', scale: 'major' },
    durationTicks: 960,
  });
  assert.match(abc, /K:Bb/);
  assert.equal(melody(abc), 'B2 E2');
});

test('modes use the parent major signature, with a minor key name for natural minor', () => {
  const dorian = snippetToABC({
    type: 'midi',
    musicalContext: { root: 'D', scale: 'dorian' },
    durationTicks: 3840,
    notes: quarters([62, 64, 65, 67, 69, 71, 72, 70]),
  });
  assert.match(dorian, /K:Ddor/);
  assert.equal(melody(dorian), 'D2 E2 F2 G2 A2 B2 c2 ^A2');

  const minor = snippetToABC({
    type: 'midi',
    musicalContext: { root: 'A', scale: 'minor' },
    durationTicks: 960,
    notes: quarters([69, 80]),
  });
  assert.match(minor, /K:Amin/);
  assert.equal(melody(minor), 'A2 ^g2');

  const fallback = snippetToABC({
    type: 'midi',
    musicalContext: { root: 'A#', scale: 'dorian' },
    durationTicks: 480,
    notes: [{ pitch: 70, startTick: 0, durationTick: 480 }],
  });
  assert.match(fallback, /K:Ab/);
});

function signatureLetters(abc) {
  const accidentals = abcjs.parseOnly(abc)[0].lines[0].staff[0].key.accidentals || [];
  return accidentals.map(item => item.note.toUpperCase()).join('');
}

test('sharp-root modes keep a signature the sheet renderer agrees with', () => {
  const cases = [
    ['F', 'locrian', 'Floc', 'BEADGC'],
    ['A#', 'minor', 'A#min', 'FCGDAEB'],
    ['B', 'lydian', 'Blyd', 'FCGDAE'],
    ['D#', 'dorian', 'D#dor', 'FCGDAEB'],
    ['C#', 'major', 'C#', 'FCGDAEB'],
    ['A#', 'dorian', 'Ab', 'BEAD'],
  ];
  for (const [root, scale, key, expected] of cases) {
    const abc = snippetToABC({
      type: 'midi',
      musicalContext: { root, scale },
      durationTicks: 480,
      notes: [{ pitch: 60, startTick: 0, durationTick: 480 }],
    });
    assert.match(abc, new RegExp(`K:${key.replaceAll('#', '\\#')}\\n`));
    assert.equal(abcjs.parseOnly(abc)[0].warnings, undefined, abc);
    assert.equal(signatureLetters(abc), expected, abc);
  }
});

test('project export uses the project key for every snippet', () => {
  const abc = projectToABC({
    name: 'Piece',
    musicalContext: { root: 'F', scale: 'major' },
    snippets: [
      { name: 'One', type: 'midi', notes: [{ pitch: 65, startTick: 0, durationTick: 480 }] },
      { name: 'Two', type: 'midi', notes: [{ pitch: 70, startTick: 0, durationTick: 480 }] },
    ],
  });
  assert.equal(abc.split('K:F').length - 1, 2);
  assert.match(abc, /F2 z6 \|/);
  assert.match(abc, /B2 z6 \|/);
});

test('ABC resets chromatic accidentals and supports the complete MIDI octave range', () => {
  const { abc } = score([61, 60, 0, 127].map((pitch, i) => ({ pitch, startTick: i * 480, durationTick: 480 })));
  assert.match(abc, /\^C2 =C2/);
  assert.match(abc, /C,,,,,2/);
  assert.match(abc, /g''''2/);
});

test('drum notation groups simultaneous hits without shifting later beats', () => {
  const { voices, abc } = score([], { type: 'drum', meter: '6/8', bpm: 120, hits: [
    { type: 'kick', startTick: 0 }, { type: 'hihat', startTick: 0 }, { type: 'snare', startTick: 720 },
  ] });
  assert.match(abc, /M:6\/8/);
  assert.match(abc, /Q:1\/4=180/);
  assert.equal(voices[0][0].pitches.length, 2);
  assert.equal(voices[0].filter(event => event.pitches).at(-1).timing * 1920, 720);
  assert.equal(abcjs.parseOnly(projectToABC({ name: 'P', snippets: [{ notes: [] }, { notes: [] }] })).length, 2);
});
