/**
 * Test-only entry of an instance: the real src/main.ts in this same process, plus an end when the
 * test runner that spawned it goes away (its stdin pipe reaches end of file). Signals sent to this
 * process reach the application's own shutdown hooks unchanged.
 */
void (async () => {
  for await (const _chunk of Bun.stdin.stream()) {
    // The runner never writes; the end of the stream means it is gone.
  }
  process.kill(process.pid, 'SIGKILL');
})();
await import('../../../src/main.ts');
