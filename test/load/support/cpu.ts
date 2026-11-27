import os from 'node:os';

// CPU of the host and of each instance between two readings, so a report tells a busy machine from
// an idle one and shows which process was saturated. The CPU time of a process comes from the
// operating system: Get-Process on Windows, /proc/<pid>/stat on Linux; elsewhere it is not read.

const COMMAND_TIMEOUT_MS = 10_000;
/** Clock ticks per second of /proc when getconf cannot tell. */
const DEFAULT_CLOCK_TICKS = 100;
/** TotalProcessorTime.Ticks are 100 ns. */
const WINDOWS_TICKS_PER_MS = 10_000;

/** Busy and total time of every core of the host, summed, in milliseconds. */
export interface HostCpuTimes {
  readonly busyMs: number;
  readonly totalMs: number;
  readonly cores: number;
}

/** One reading of the host and of some processes. */
export interface CpuSnapshot {
  readonly host: HostCpuTimes;
  /** Date.now() of the host reading. */
  readonly hostAtEpochMs: number;
  /** CPU time in milliseconds by pid; a process that could not be read is absent. */
  readonly processMs: ReadonlyMap<number, number>;
  /** When the processes were read, on the host clock; absent when none was. */
  readonly processAtEpochMs?: number;
}

/** Share of the CPU over an interval; NaN when it was not read. */
export interface CpuShare {
  /** 100 is one core busy the whole interval; it goes above 100 for several cores. */
  readonly percentOfCore: number;
  /** 100 is every logical core of the host busy the whole interval. */
  readonly percentOfMachine: number;
}

export interface CpuReport {
  readonly host: CpuShare;
  readonly instances: readonly (CpuShare & { readonly name: string })[];
}

type CpuInfo = Pick<os.CpuInfo, 'times'>;

/** The busy (user, nice, sys, irq) and total time of all cores of os.cpus(). */
export function hostCpuTimes(cpus: readonly CpuInfo[] = os.cpus()): HostCpuTimes {
  let busyMs = 0;
  let totalMs = 0;
  for (const { times } of cpus) {
    const busy = times.user + times.nice + times.sys + times.irq;
    busyMs += busy;
    totalMs += busy + times.idle;
  }
  return { busyMs, totalMs, cores: cpus.length };
}

/**
 * utime + stime of a /proc/<pid>/stat line, in clock ticks: fields 14 and 15, counted after the
 * command name, which may hold spaces and parentheses.
 */
export function parseProcStat(text: string): number | undefined {
  const fields = text
    .slice(text.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/);
  // fields[0] is field 3 (state), so utime and stime are fields[11] and fields[12].
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  return Number.isFinite(utime) && Number.isFinite(stime) ? utime + stime : undefined;
}

/**
 * The output of the Windows reading: one "<pid> <ticks>" line per process (TotalProcessorTime in
 * 100 ns ticks) and one "at <epoch ms>" line.
 */
export function parseWindowsCpu(text: string): {
  readonly atEpochMs?: number;
  readonly processMs: Map<number, number>;
} {
  const processMs = new Map<number, number>();
  let atEpochMs: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    const at = /^at (\d+)$/.exec(line.trim());
    if (at) {
      atEpochMs = Number(at[1]);
      continue;
    }
    const reading = /^(\d+) (\d+)$/.exec(line.trim());
    if (reading) {
      processMs.set(Number(reading[1]), Number(reading[2]) / WINDOWS_TICKS_PER_MS);
    }
  }
  return atEpochMs === undefined ? { processMs } : { atEpochMs, processMs };
}

/** stdout of a command, or null when it failed or took too long. */
async function commandOutput(command: readonly string[]): Promise<string | null> {
  try {
    const child = Bun.spawn([...command], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), COMMAND_TIMEOUT_MS);
    try {
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? text : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

let clockTicks: Promise<number> | undefined;

/** sysconf(_SC_CLK_TCK) through getconf, read once. */
function clockTicksPerSecond(): Promise<number> {
  clockTicks ??= commandOutput(['getconf', 'CLK_TCK']).then((text) => {
    const ticks = Number(text?.trim());
    return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : DEFAULT_CLOCK_TICKS;
  });
  return clockTicks;
}

async function linuxProcessCpu(
  pids: readonly number[],
): Promise<{ atEpochMs: number; processMs: Map<number, number> }> {
  const ticks = await clockTicksPerSecond();
  const processMs = new Map<number, number>();
  for (const pid of pids) {
    try {
      const used = parseProcStat(await Bun.file(`/proc/${pid}/stat`).text());
      if (used !== undefined) {
        processMs.set(pid, (used / ticks) * 1000);
      }
    } catch {
      // The process is gone.
    }
  }
  return { atEpochMs: Date.now(), processMs };
}

async function windowsProcessCpu(
  pids: readonly number[],
): Promise<{ atEpochMs?: number; processMs: Map<number, number> }> {
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$processes = Get-Process -Id ${pids.join(',')}`,
    '$at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    'foreach ($p in $processes) { "$($p.Id) $($p.TotalProcessorTime.Ticks)" }',
    '"at $at"',
  ].join('; ');
  const text = await commandOutput([
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ]);
  return text === null ? { processMs: new Map() } : parseWindowsCpu(text);
}

/** The CPU time of each process and when it was read; never rejects. */
export async function processCpu(
  pids: readonly number[],
): Promise<{ atEpochMs?: number; processMs: ReadonlyMap<number, number> }> {
  if (pids.length === 0) {
    return { processMs: new Map() };
  }
  try {
    if (process.platform === 'win32') {
      return await windowsProcessCpu(pids);
    }
    if (process.platform === 'linux') {
      return await linuxProcessCpu(pids);
    }
  } catch {
    // Not read.
  }
  return { processMs: new Map() };
}

/** The processes, then the host right after them, so both cover about the same interval. */
export async function cpuSnapshot(pids: readonly number[]): Promise<CpuSnapshot> {
  const { atEpochMs, processMs } = await processCpu(pids);
  return {
    host: hostCpuTimes(),
    hostAtEpochMs: Date.now(),
    processMs,
    ...(atEpochMs === undefined ? {} : { processAtEpochMs: atEpochMs }),
  };
}

const NOT_READ: CpuShare = { percentOfCore: Number.NaN, percentOfMachine: Number.NaN };

/** The CPU of the host and of each instance between two snapshots. */
export function cpuReportOf(
  instances: readonly { readonly name: string; readonly pid: number }[],
  from: CpuSnapshot,
  to: CpuSnapshot,
  logicalCores: number = os.availableParallelism(),
): CpuReport {
  const hostTotal = to.host.totalMs - from.host.totalMs;
  const hostBusy = to.host.busyMs - from.host.busyMs;
  const cores = to.host.cores > 0 ? to.host.cores : logicalCores;
  const host: CpuShare =
    hostTotal > 0
      ? {
          percentOfCore: (hostBusy / (hostTotal / cores)) * 100,
          percentOfMachine: (hostBusy / hostTotal) * 100,
        }
      : NOT_READ;
  const wallMs =
    from.processAtEpochMs === undefined || to.processAtEpochMs === undefined
      ? Number.NaN
      : to.processAtEpochMs - from.processAtEpochMs;
  return {
    host,
    instances: instances.map(({ name, pid }) => {
      const before = from.processMs.get(pid);
      const after = to.processMs.get(pid);
      if (before === undefined || after === undefined || !(wallMs > 0)) {
        return { name, ...NOT_READ };
      }
      const percentOfCore = ((after - before) / wallMs) * 100;
      return { name, percentOfCore, percentOfMachine: percentOfCore / logicalCores };
    }),
  };
}
