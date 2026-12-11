import test from 'node:test';
import assert from 'node:assert/strict';
import { SpotDatabase } from './db';
import type { SpotInstanceRecord } from '../src/types/spot';

test('SpotDatabase syncs instances, marks missing instances terminated, and tracks expired timers', () => {
  const db = new SpotDatabase(':memory:');
  try {
    const instA: SpotInstanceRecord = {
      instanceId: 'i-0a1b2c3d4e5f00001',
      region: 'ap-south-1',
      state: 'running',
      publicIp: '13.232.10.1',
      privateIp: '172.31.1.1',
      availabilityZone: 'ap-south-1a',
      instanceType: 'c6i.large',
      launchTime: '2026-12-09T11:00:00.000Z',
      autoTerminateAt: '2026-12-09T12:00:00.000Z',
      timerMinutes: 60,
      label: 'mumbai-batch',
    };
    const instB: SpotInstanceRecord = {
      ...instA,
      instanceId: 'i-0a1b2c3d4e5f00002',
      publicIp: '13.232.10.2',
      autoTerminateAt: '2026-12-09T14:00:00.000Z',
    };

    db.upsertInstances([instA, instB], 'admin@example.com');
    assert.equal(db.listInstances('all').length, 2);

    const expired = db.listExpiredActiveInstances('2026-12-09T12:30:00.000Z');
    assert.equal(expired.length, 1);
    assert.equal(expired[0].instanceId, 'i-0a1b2c3d4e5f00001');

    // Simulate AWS describe returning only instB; instA must reconcile to terminated
    db.syncRegionInstances('ap-south-1', [instB]);
    const afterSync = db.listInstances('ap-south-1');
    const recA = afterSync.find((i) => i.instanceId === instA.instanceId);
    const recB = afterSync.find((i) => i.instanceId === instB.instanceId);
    assert.equal(recA?.state, 'terminated');
    assert.equal(recA?.publicIp, null);
    assert.equal(recB?.state, 'running');
    assert.equal(recB?.publicIp, '13.232.10.2');
  } finally {
    db.close();
  }
});

test('SpotDatabase persists region sync cache, background jobs, and operator preferences', () => {
  const db = new SpotDatabase(':memory:');
  try {
    db.upsertRegionSync({
      regionCode: 'ap-southeast-1',
      optInStatus: 'opt-in-not-required',
      templateSyncState: 'synced',
      templateId: 'lt-09998887776665554',
      syncedAmiId: 'ami-0123456789abcdef0',
      lastSyncedAt: '2026-12-09T12:00:00.000Z',
      syncError: null,
    });
    const regions = db.listRegionSyncs();
    assert.equal(regions.length, 1);
    assert.equal(regions[0].templateId, 'lt-09998887776665554');

    db.insertJob({
      id: 'job-1234',
      kind: 'launch',
      summary: 'Launch 2 Spot in Mumbai',
      region: 'ap-south-1',
      status: 'running',
      detail: 'Launching...',
      startedAt: '2026-12-09T12:00:00.000Z',
      completedAt: null,
    });
    assert.equal(db.hasRunningJobs(), true);
    db.updateJob('job-1234', 'completed', 'Launched 2 instances.', '2026-12-09T12:00:05.000Z');
    assert.equal(db.hasRunningJobs(), false);
    assert.equal(db.listJobs()[0].status, 'completed');

    db.saveOperatorPreferences('Operator@Example.com', {
      mode: 'ssh',
      sshUser: 'ec2-user',
      port: 2222,
      defaultRegion: 'ap-south-1',
    });
    const prefs = db.getOperatorPreferences('operator@example.com');
    assert.deepEqual(prefs, {
      mode: 'ssh',
      sshUser: 'ec2-user',
      port: 2222,
      defaultRegion: 'ap-south-1',
    });
  } finally {
    db.close();
  }
});

test('SpotDatabase recognizes logged-in users, saves first login, and tracks returning logins', () => {
  const db = new SpotDatabase(':memory:');
  try {
    const first = db.recordOperatorLogin({
      clerkUserId: 'user_abc123',
      email: 'Operator@Example.com',
      fullName: 'Aarav Sharma',
    });
    assert.equal(first.isFirstLogin, true);
    assert.equal(first.operator.email, 'operator@example.com');
    assert.equal(first.operator.fullName, 'Aarav Sharma');
    assert.equal(first.operator.loginCount, 1);

    const touched = db.touchOperatorSeen({
      clerkUserId: 'user_abc123',
      email: 'operator@example.com',
      fullName: 'Aarav Sharma',
    });
    assert.equal(touched.loginCount, 1);

    const returning = db.recordOperatorLogin({
      clerkUserId: 'user_abc123',
      email: 'operator@example.com',
      fullName: null,
    });
    assert.equal(returning.isFirstLogin, false);
    assert.equal(returning.operator.loginCount, 2);
    assert.equal(returning.operator.fullName, 'Aarav Sharma');
    assert.equal(returning.operator.firstLoginAt, first.operator.firstLoginAt);

    const byEmail = db.getOperatorByEmail('OPERATOR@EXAMPLE.COM');
    assert.equal(byEmail?.clerkUserId, 'user_abc123');
    assert.equal(db.listOperators().length, 1);
  } finally {
    db.close();
  }
});

test('SpotDatabase saves, lists, deletes custom templates and tracks per-template region syncs', () => {
  const db = new SpotDatabase(':memory:');
  try {
    const saved = db.saveCustomTemplate({
      templateId: 'LT-0A9F21C84D5E10B22',
      region: 'ap-south-1',
      label: 'Mumbai GPU Worker',
      version: '$Latest',
      addedByEmail: 'Admin@Example.com',
    });
    assert.equal(saved.templateId, 'lt-0a9f21c84d5e10b22');
    assert.equal(saved.addedByEmail, 'admin@example.com');

    assert.equal(db.listCustomTemplates('ap-south-1').length, 1);
    assert.equal(db.listCustomTemplates('us-east-1').length, 0);

    db.upsertTemplateRegionSync({
      sourceTemplateId: 'lt-0a9f21c84d5e10b22',
      sourceRegion: 'ap-south-1',
      targetRegion: 'ap-southeast-1',
      replicatedTemplateId: 'lt-09998887776665554',
      syncedAmiId: 'ami-0123456789abcdef0',
      status: 'synced',
      syncError: null,
      lastSyncedAt: '2026-12-10T12:00:00.000Z',
    });

    const syncs = db.listTemplateRegionSyncs('lt-0a9f21c84d5e10b22');
    assert.equal(syncs.length, 1);
    assert.equal(syncs[0].targetRegion, 'ap-southeast-1');
    assert.equal(syncs[0].replicatedTemplateId, 'lt-09998887776665554');

    const deleted = db.deleteCustomTemplate('lt-0a9f21c84d5e10b22', 'ap-south-1');
    assert.equal(deleted, true);
    assert.equal(db.listCustomTemplates('ap-south-1').length, 0);
  } finally {
    db.close();
  }
});

test('SpotDatabase fallback engine works cleanly when node:sqlite is unavailable (Vercel safety)', () => {
  const db = new SpotDatabase(':memory:', { forceFallback: true });
  try {
    assert.equal(db.storageEngine, 'memory-json');

    const { operator, isFirstLogin } = db.recordOperatorLogin({
      clerkUserId: 'user_vercel_1',
      email: 'ops@company.com',
      fullName: 'Ops User',
    });
    assert.equal(isFirstLogin, true);
    assert.equal(operator.email, 'ops@company.com');

    db.saveCustomTemplate({
      templateId: 'lt-0a9f21c84d5e10b22',
      region: 'ap-south-1',
      label: 'Primary Spot',
      version: '$Latest',
      addedByEmail: 'ops@company.com',
    });
    assert.equal(db.listCustomTemplates('ap-south-1').length, 1);
    assert.equal(db.deleteCustomTemplate('lt-0a9f21c84d5e10b22', 'ap-south-1'), true);
    assert.equal(db.listCustomTemplates('ap-south-1').length, 0);
  } finally {
    db.close();
  }
});


