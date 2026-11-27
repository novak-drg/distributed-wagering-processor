import { describe, expect, test } from 'bun:test';
import {
  type CpuSnapshot,
  cpuReportOf,
  cpuSnapshot,
  hostCpuTimes,
  parseProcStat,
  parseWindowsCpu,
} from './cpu.ts';

const times = (user: number, sys: number, idle: number) => ({
  times: { user, nice: 0, sys, idle, irq: 0 },
});

describe('hostCpuTimes', () => {
  test('sums the busy and the total time of every core', () => {
    expect(hostCpuTimes([times(100, 50, 850), times(300, 100, 600)])).toEqual({
      busyMs: 550,
      totalMs: 2000,
      cores: 2,
    });
  });
});

describe('parseProcStat', () => {
  test('adds utime and stime, past a command name with spaces and parentheses', () => {
    const line =
      '4242 (bun (worker) x) S 1 4242 4242 0 -1 4194560 1200 0 0 0 731 129 0 0 20 0 9 0 5000 1 1 1';
    expect(parseProcStat(line)).toBe(860);
    expect(parseProcStat('4242 (bun) S 1')).toBeUndefined();
  });
});

describe('parseWindowsCpu', () => {
  test('reads each process in 100 ns ticks and the instant of the reading', () => {
    const output = '101 156250000\r\n202 0\r\nat 1764245000123\r\n';
    const parsed = parseWindowsCpu(output);
    expect(parsed.atEpochMs).toBe(1_764_245_000_123);
    expect([...parsed.processMs]).toEqual([
      [101, 15_625],
      [202, 0],
    ]);
    expect(parseWindowsCpu('').atEpochMs).toBeUndefined();
  });
});

describe('cpuReportOf', () => {
  const snapshot = (
    busyMs: number,
    totalMs: number,
    processMs: [number, number][],
    at: number,
  ): CpuSnapshot => ({
    host: { busyMs, totalMs, cores: 4 },
    hostAtEpochMs: at,
    processMs: new Map(processMs),
    processAtEpochMs: at,
  });

  test('host and instances in percent of one core and of the machine', () => {
    // 2 s on 4 cores: 8000 ms of core time, 3000 of them busy; instance 1 used 1.5 s of CPU.
    const from = snapshot(1_000, 10_000, [[1, 500]], 0);
    const to = snapshot(4_000, 18_000, [[1, 2_000]], 2_000);
    const report = cpuReportOf([{ name: 'a', pid: 1 }], from, to, 4);
    expect(report.host.percentOfMachine).toBeCloseTo(37.5, 9);
    expect(report.host.percentOfCore).toBeCloseTo(150, 9);
    expect(report.instances).toEqual([{ name: 'a', percentOfCore: 75, percentOfMachine: 18.75 }]);
  });

  test('a process missing from either reading is not measured, never zero', () => {
    const from = snapshot(0, 1_000, [], 0);
    const to = snapshot(500, 2_000, [[1, 300]], 1_000);
    const [instance] = cpuReportOf([{ name: 'a', pid: 1 }], from, to, 4).instances;
    expect(instance?.percentOfCore).toBeNaN();
    expect(instance?.percentOfMachine).toBeNaN();
  });
});

describe('cpuSnapshot', () => {
  test('reads this process on Windows and Linux, and the host everywhere', async () => {
    const before = await cpuSnapshot([process.pid]);
    let spin = 0;
    const until = Date.now() + 50;
    while (Date.now() < until) {
      spin += 1;
    }
    const after = await cpuSnapshot([process.pid]);
    expect(spin).toBeGreaterThan(0);
    expect(after.host.totalMs).toBeGreaterThan(before.host.totalMs);
    if (process.platform === 'win32' || process.platform === 'linux') {
      const [self] = cpuReportOf([{ name: 'self', pid: process.pid }], before, after).instances;
      expect(self?.percentOfCore).toBeGreaterThan(0);
    }
  }, 30_000);
});
