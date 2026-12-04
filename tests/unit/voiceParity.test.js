import test from 'node:test';
import assert from 'node:assert/strict';

import { measureVoiceDrift } from '../../src/engine/voiceParity.js';

test('live instrument scheduling and offline export render the same phrase', async () => {
  const { maxDrift, peak, bendChanges } = await measureVoiceDrift();
  assert.ok(peak > 0.02, `phrase is audible (peak ${peak})`);
  assert.ok(bendChanges, 'pitch bend changes the rendered phrase');
  assert.ok(maxDrift < 0.002, `live and export drifted by ${maxDrift}`);
});
