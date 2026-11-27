import { afterAll, expect } from 'bun:test';
import { sweepRecordedLogs } from './log-hygiene.ts';

// Preloaded by the integration and process test scripts: runs once, after every test file.
afterAll(() => {
  const { lines, producers, leaks } = sweepRecordedLogs();
  console.log(`log sweep: ${lines} lines checked, ${leaks.length} leaks`);
  expect(leaks).toEqual([]);
  // Applications or instances ran and no line was recorded: the recording is broken, and a clean
  // sweep of nothing proves nothing.
  if (producers > 0 && lines === 0) {
    throw new Error(`log sweep: ${producers} applications or instances started, 0 lines recorded`);
  }
});
