import { describe, expect, it } from 'bun:test';
import { CorrelatedLogger } from '../consumer/support.ts';
import { CapturingLogger, harnessLineOf } from '../wagering-application/support.ts';
import { RecordingLogger } from '../wallet-application/support.ts';
import { LogCapture, startApp } from './app-factory.ts';
import { integrationConfig } from './env.ts';
import { newId } from './fixtures.ts';
import { findLeaks, type RecordedLine, recordedLines } from './log-hygiene.ts';

// The sweep of the run only checks what was recorded: these prove that each writer of log lines
// really records, so a sweep that checks nothing cannot pass for a clean one.

/** The recorded lines of this source that carry the marker, parsed. */
function recordedWith(source: string, marker: string): Record<string, unknown>[] {
  return recordedLines()
    .filter((entry) => entry.source === source && entry.line.includes(marker))
    .map((entry) => JSON.parse(entry.line) as Record<string, unknown>);
}

describe('the lines of the run reach the global record', () => {
  it('an application started without logs records the line of its request', async () => {
    const app = await startApp(integrationConfig());
    try {
      const correlationId = `recording-${newId()}`;

      const response = await fetch(`${app.baseUrl}/health/live`, {
        headers: { 'x-correlation-id': correlationId },
      });
      await response.arrayBuffer();

      expect(response.status).toBe(200);
      const lines = recordedWith('app', correlationId);
      expect(lines.map((line) => line.msg)).toContain('request completed');
    } finally {
      await app.close();
    }
  });

  it('a LogCapture records every line written to it', () => {
    const marker = `capture-${newId()}`;

    new LogCapture().write(`${JSON.stringify({ level: 'info', msg: marker })}\n`);

    expect(recordedWith('app', marker)).toEqual([{ level: 'info', msg: marker }]);
  });

  it('the loggers of the harnesses record the lines they receive', () => {
    const loggers = [
      ['capturing', new CapturingLogger()],
      ['recording', new RecordingLogger()],
      ['correlated', new CorrelatedLogger()],
    ] as const;

    for (const [name, logger] of loggers) {
      const marker = `harness-${name}-${newId()}`;

      logger.info({ providerId: 'provider-a' }, marker);

      expect(recordedWith('harness', marker)).toEqual([
        { level: 'info', msg: marker, providerId: 'provider-a' },
      ]);
    }
  });
});

describe('harnessLineOf', () => {
  it('writes an Error in the fields with its name, message and stack, and its cause', () => {
    const error = new TypeError('the driver said x', { cause: new Error('below') });

    const line = JSON.parse(harnessLineOf('error', 'failed', { err: error })) as {
      err: { name: string; message: string; stack: string; cause: { message: string } };
    };

    expect(line.err.name).toBe('TypeError');
    expect(line.err.message).toBe('the driver said x');
    expect(line.err.stack).toContain('the driver said x');
    expect(line.err.cause.message).toBe('below');
  });

  it('lets the sweep see a leak in the message of an Error', () => {
    const player = `player-${newId()}`;
    const line = harnessLineOf('error', 'failed', { err: new Error(`no wallet for ${player}`) });
    const lines: RecordedLine[] = [{ source: 'harness', line }];

    const reasons = findLeaks(lines, { texts: new Set([player]), amounts: new Set() }).map(
      (leak) => leak.reason,
    );

    expect(reasons).toContain('registered text');
    expect(reasons).toContain('forbidden field message');
  });

  it('keeps the level and the message when a field cannot be serialized', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    expect(JSON.parse(harnessLineOf('warn', 'odd', { cyclic }))).toEqual({
      level: 'warn',
      msg: 'odd',
    });
  });
});
