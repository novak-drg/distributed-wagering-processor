import { afterAll, expect } from 'bun:test';
import { sweepRecordedLogs } from './log-hygiene.ts';

// Preloaded by the integration and process test scripts: runs once, after every test file.
afterAll(() => {
  const { lines, leaks } = sweepRecordedLogs();
  console.log(`log sweep: ${lines} lines checked, ${leaks.length} leaks`);
  expect(leaks).toEqual([]);
});
