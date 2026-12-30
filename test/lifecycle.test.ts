import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-lifecycle-'));
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`;
const { onShutdown, shutdown, SHUTDOWN_CAP_MS } = await import('../src/lifecycle.js');
const { timeouts } = await import('../src/loader.js');

test('the cap leaves room after the plugins, and fits in what the container gets', async () => {
  const compose = await readFile(new URL('../deploy/compose.yaml', import.meta.url), 'utf8');
  const grace = Number(/stop_grace_period: (\d+)s/.exec(compose)![1]) * 1000;
  assert.ok(SHUTDOWN_CAP_MS >= 2 * timeouts.stop + 4_000);
  assert.ok(SHUTDOWN_CAP_MS < Math.min(grace, 10_000));
});

test('shutdown: hooks in order, a failing one doesn’t stop the rest, a hanging one is cut off at the cap', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const exit = t.mock.method(process, 'exit', () => {});
  const did: string[] = [];
  onShutdown(() => void did.push('plugins'));
  onShutdown(() => {
    throw new Error('x');
  });
  onShutdown(() => {
    did.push('client');
    return new Promise(() => {});
  });
  void shutdown('test', 3);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(did, ['plugins', 'client']);
  t.mock.timers.tick(SHUTDOWN_CAP_MS - 1);
  assert.equal(exit.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.deepEqual(exit.mock.calls[0]!.arguments, [3]);
});
