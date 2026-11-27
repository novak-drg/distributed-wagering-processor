import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import type { AppConfig } from '../config/env.schema.ts';
import { createLogger, drainLogs } from './logging/logger.ts';
import { ObservabilityModule } from './observability.module.ts';

type WriteCallback = (error: NodeJS.ErrnoException | null, written: number) => void;

/** Holds every asynchronous write to fd 1 until release(); other descriptors are written as usual. */
function holdStdoutWrites() {
  const original = fs.write as (...args: unknown[]) => void;
  const held: { data: string; finish: () => void }[] = [];
  const spy = spyOn(fs, 'write').mockImplementation(((
    fd: number,
    data: string | NodeJS.ArrayBufferView,
    ...rest: unknown[]
  ) => {
    if (fd !== 1) {
      original(fd, data, ...rest);
      return;
    }
    const callback = rest.at(-1) as WriteCallback;
    held.push({ data: String(data), finish: () => callback(null, Buffer.byteLength(data)) });
  }) as typeof fs.write);
  return {
    records: () => held.map((write) => JSON.parse(write.data)),
    release: () => {
      for (const write of held.splice(0)) {
        write.finish();
      }
    },
    restore: () => spy.mockRestore(),
  };
}

describe('ObservabilityModule', () => {
  it('ends its shutdown hook only once its last line, still in flight, is written', async () => {
    const config = {
      logLevel: 'info',
      serviceName: 'test-service',
      tracing: { enabled: false },
    } as AppConfig;
    const module = new ObservabilityModule(createLogger(config), config);
    // Nothing of an earlier test is still in flight.
    await drainLogs();
    const writes = holdStdoutWrites();
    try {
      let ended = false;
      const hook = module.onApplicationShutdown('SIGTERM').then(() => {
        ended = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(writes.records()).toEqual([
        expect.objectContaining({ msg: 'shutdown hook executed', signal: 'SIGTERM' }),
      ]);
      // process.exit would follow the hooks here and drop the line.
      expect(ended).toBe(false);

      writes.release();
      await hook;
      expect(ended).toBe(true);
    } finally {
      writes.release();
      writes.restore();
    }
  });
});
