import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSnippetFromSequence } from '../../src/ai/SequenceExecutor.js';
import { validateSequence } from '../../src/ai/SequenceValidator.js';
import { AI_INSTRUMENTS, KIT_DRUMS } from '../../src/ai/sequence-schema.js';

const context = { instrument: 'kit', lengthBars: 1, beatsPerBar: 4 };
const transport = { pulseCount: 4, ticksPerBar: 1920, timeSignature: { beats: 4, subdivision: 4 } };

test('kit drum ids match the engine and the piano range matches the validator', () => {
  assert.deepEqual(KIT_DRUMS, ['kick', 'snare', 'clap', 'hihat', 'cymbal', 'tomlo', 'tommid', 'tomhi', 'rim', 'shaker']);
  assert.match(AI_INSTRUMENTS.piano.description, /24/);
  assert.match(AI_INSTRUMENTS.piano.description, /96/);
  assert.doesNotMatch(AI_INSTRUMENTS.piano.description, /0-127/);
});

test('older AI tom names validate and become the kit ids the engine plays', () => {
  const sequence = {
    instrument: 'kit',
    lengthBars: 1,
    events: [
      { beat: 0, type: 'drumHit', drum: 'tomLow' },
      { beat: 1, type: 'drumHit', drum: 'tomMid' },
      { beat: 2, type: 'drumHit', drum: 'tomHigh' },
      { beat: 3, type: 'drumHit', drum: 'kick' },
    ],
  };
  const result = validateSequence(sequence, context);
  assert.equal(result.valid, true, result.errors.join('; '));

  const snippet = buildSnippetFromSequence(sequence, { transport });
  assert.deepEqual(snippet.hits.map(hit => hit.type), ['tomlo', 'tommid', 'tomhi', 'kick']);
});

test('unknown drum names are rejected', () => {
  const result = validateSequence({
    instrument: 'kit',
    lengthBars: 1,
    events: [{ beat: 0, type: 'drumHit', drum: 'tom' }],
  }, context);
  assert.equal(result.valid, false);
});

test('inherited object keys are not drum ids', () => {
  for (const drum of ['constructor', 'toString', '__proto__']) {
    const result = validateSequence({
      instrument: 'kit',
      lengthBars: 1,
      events: [{ beat: 0, type: 'drumHit', drum }],
    }, context);
    assert.equal(result.valid, false, drum);
    const snippet = buildSnippetFromSequence({
      instrument: 'kit',
      lengthBars: 1,
      events: [{ beat: 0, type: 'drumHit', drum }],
    }, { transport });
    assert.equal(snippet.hits[0].type, drum);
  }
});
