import test from 'node:test';
import assert from 'node:assert/strict';
import { SpotDatabase } from './db';
import { ServerJobQueue } from './jobQueue';

test('ServerJobQueue completes detached background work and persists status in SQLite', async () => {
  const db = new SpotDatabase(':memory:');
  try {
    const queue = new ServerJobQueue(db);
    const { job, promise } = queue.dispatch(
      { kind: 'sync_regions', summary: 'Sync all allowed regions', region: 'global' },
      async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { detail: 'Synced 9 regions successfully.', result: 9 };
      }
    );

    assert.equal(job.status, 'running');
    assert.equal(queue.hasRunningJobs(), true);

    const count = await promise;
    assert.equal(count, 9);
    assert.equal(queue.hasRunningJobs(), false);

    const latest = queue.listJobs()[0];
    assert.equal(latest.status, 'completed');
    assert.equal(latest.detail, 'Synced 9 regions successfully.');
    assert.ok(latest.completedAt);
  } finally {
    db.close();
  }
});

test('ServerJobQueue captures failures without crashing the server', async () => {
  const db = new SpotDatabase(':memory:');
  try {
    const queue = new ServerJobQueue(db);
    const { promise } = queue.dispatch(
      { kind: 'launch', summary: 'Launch batch', region: 'ap-south-1' },
      async () => {
        throw new Error('Spot capacity unavailable');
      }
    );

    await assert.rejects(promise, /Spot capacity unavailable/);
    const latest = queue.listJobs()[0];
    assert.equal(latest.status, 'failed');
    assert.equal(latest.detail, 'Spot capacity unavailable');
  } finally {
    db.close();
  }
});
