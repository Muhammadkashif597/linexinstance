import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFleetMetrics,
  filterInstances,
  formatConnectString,
  formatCountdown,
  isEmailAllowed,
  isValidAwsRegion,
  isValidEmail,
  isValidInstanceId,
  isValidLaunchTemplateId,
  parseAllowedEmails,
  validateCustomTemplateInput,
  validateExtendMinutes,
  validateLaunchInput,
} from './spotFleet';
import type { SpotInstanceRecord } from '../types/spot';

test('validateLaunchInput rejects invalid regions, counts, timers, and unsafe labels', () => {
  assert.equal(
    validateLaunchInput({ region: '../etc', count: 1, durationMinutes: 30 }).ok,
    false
  );
  assert.equal(validateLaunchInput({ count: 0, durationMinutes: 30 }).ok, false);
  assert.equal(validateLaunchInput({ count: -2, durationMinutes: 30 }).ok, false);
  assert.equal(validateLaunchInput({ count: 21, durationMinutes: 30 }, 20).ok, false);
  assert.equal(validateLaunchInput({ count: 2.5, durationMinutes: 30 }).ok, false);
  assert.equal(validateLaunchInput({ count: 2, durationMinutes: 0 }).ok, false);
  assert.equal(validateLaunchInput({ count: 2, durationMinutes: 1500 }).ok, false);
  assert.equal(
    validateLaunchInput({ count: 2, durationMinutes: 30, label: '<script>' }).ok,
    false
  );
});

test('validateLaunchInput accepts valid multi-region inputs and defaults blank label', () => {
  const res = validateLaunchInput({
    region: 'ap-southeast-1',
    count: 3,
    durationMinutes: 45,
    label: '  ',
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.data.region, 'ap-southeast-1');
    assert.equal(res.data.count, 3);
    assert.equal(res.data.durationMinutes, 45);
    assert.equal(res.data.label, 'spot-batch');
  }
});

test('isValidAwsRegion, isValidEmail, and allowlist email checks enforce strict matching', () => {
  assert.equal(isValidAwsRegion('ap-south-1'), true);
  assert.equal(isValidAwsRegion('ap-southeast-1'), true);
  assert.equal(isValidAwsRegion('us-east-1'), true);
  assert.equal(isValidAwsRegion('invalid-region'), false);
  assert.equal(isValidAwsRegion('ap-south-1; rm -rf /'), false);

  assert.equal(isValidEmail('operator@example.com'), true);
  assert.equal(isValidEmail('not-an-email'), false);
  assert.equal(isValidEmail(''), false);

  const allowlist = parseAllowedEmails('Admin@Example.com, ops@team.io;  ');
  assert.deepEqual(allowlist, ['admin@example.com', 'ops@team.io']);
  assert.equal(isEmailAllowed(['admin@example.com'], allowlist), true);
  assert.equal(isEmailAllowed(['ADMIN@EXAMPLE.COM'], allowlist), true);
  assert.equal(isEmailAllowed(['stranger@evil.com'], allowlist), false);
  // Fail-closed when explicit allowlist helper is given an empty list
  assert.equal(isEmailAllowed(['admin@example.com'], []), false);
});

test('isValidInstanceId and validateExtendMinutes enforce strict bounds', () => {
  assert.equal(isValidInstanceId('i-0a1b2c3d4e5f67890'), true);
  assert.equal(isValidInstanceId('i-12345678'), true);
  assert.equal(isValidInstanceId('invalid-id'), false);
  assert.equal(isValidInstanceId('i-ZZZZZZZZ'), false);

  assert.equal(validateExtendMinutes(15).ok, true);
  assert.equal(validateExtendMinutes(0).ok, false);
  assert.equal(validateExtendMinutes(721).ok, false);
});

test('formatCountdown formats mm:ss, hh:mm:ss, urgency, and expiration', () => {
  const now = Date.parse('2026-12-09T12:00:00.000Z');

  const twoHours = formatCountdown('2026-12-09T14:05:09.000Z', now);
  assert.equal(twoHours.text, '02:05:09');
  assert.equal(twoHours.isUrgent, false);
  assert.equal(twoHours.isExpired, false);

  const urgent = formatCountdown('2026-12-09T12:04:05.000Z', now);
  assert.equal(urgent.text, '04:05');
  assert.equal(urgent.isUrgent, true);
  assert.equal(urgent.isExpired, false);

  const expired = formatCountdown('2026-12-09T11:59:50.000Z', now);
  assert.equal(expired.text, '00:00');
  assert.equal(expired.isExpired, true);
});

test('formatConnectString formats raw IP, SSH, host:port, and RDP', () => {
  assert.equal(
    formatConnectString('13.232.45.101', { mode: 'ip', sshUser: 'ubuntu', port: 22 }),
    '13.232.45.101'
  );
  assert.equal(
    formatConnectString('13.232.45.101', { mode: 'ssh', sshUser: 'ubuntu', port: 22 }),
    'ssh ubuntu@13.232.45.101'
  );
  assert.equal(
    formatConnectString('13.232.45.101', { mode: 'ssh', sshUser: 'ec2-user', port: 2222 }),
    'ssh -p 2222 ec2-user@13.232.45.101'
  );
  assert.equal(
    formatConnectString('13.232.45.101', { mode: 'host_port', sshUser: 'ubuntu', port: 8080 }),
    '13.232.45.101:8080'
  );
  assert.equal(
    formatConnectString('13.232.45.101', { mode: 'rdp', sshUser: 'Administrator', port: 22 }),
    '13.232.45.101:3389'
  );
});

test('filterInstances and computeFleetMetrics aggregate accurately across regions', () => {
  const now = Date.parse('2026-12-09T12:00:00.000Z');
  const sample: SpotInstanceRecord[] = [
    {
      instanceId: 'i-0a1b2c3d4e5f00001',
      region: 'ap-south-1',
      state: 'running',
      publicIp: '13.232.10.1',
      privateIp: '172.31.1.1',
      availabilityZone: 'ap-south-1a',
      instanceType: 'c6i.large',
      launchTime: '2026-12-09T11:30:00.000Z',
      autoTerminateAt: '2026-12-09T12:30:00.000Z',
      timerMinutes: 60,
      label: 'mumbai-a',
    },
    {
      instanceId: 'i-0a1b2c3d4e5f00002',
      region: 'ap-southeast-1',
      state: 'pending',
      publicIp: null,
      privateIp: '172.31.1.2',
      availabilityZone: 'ap-southeast-1b',
      instanceType: 'c6i.large',
      launchTime: '2026-12-09T11:59:50.000Z',
      autoTerminateAt: '2026-12-09T12:15:00.000Z',
      timerMinutes: 15,
      label: 'sg-node',
    },
    {
      instanceId: 'i-0a1b2c3d4e5f00003',
      region: 'us-east-1',
      state: 'terminated',
      publicIp: null,
      privateIp: '172.31.1.3',
      availabilityZone: 'us-east-1a',
      instanceType: 'c6i.large',
      launchTime: '2026-12-09T10:00:00.000Z',
      autoTerminateAt: '2026-12-09T11:00:00.000Z',
      timerMinutes: 60,
      label: 'old-batch',
    },
  ];

  const metrics = computeFleetMetrics(sample, now);
  assert.equal(metrics.runningCount, 1);
  assert.equal(metrics.pendingCount, 1);
  assert.equal(metrics.totalActiveCount, 2);
  assert.equal(metrics.readyIpCount, 1);
  assert.equal(metrics.activeRegionsCount, 2);
  assert.equal(metrics.nextTerminationId, 'i-0a1b2c3d4e5f00002');

  assert.equal(filterInstances(sample, 'active', '', 'all').length, 2);
  assert.equal(filterInstances(sample, 'all', '', 'ap-southeast-1').length, 1);
  assert.equal(filterInstances(sample, 'all', 'singapore', 'all').length, 1);
  assert.equal(filterInstances(sample, 'terminated', '', 'all').length, 1);
});

test('isValidLaunchTemplateId, validateCustomTemplateInput, and validateLaunchInput handle template IDs safely', () => {
  assert.equal(isValidLaunchTemplateId('lt-0a9f21c84d5e10b22'), true);
  assert.equal(isValidLaunchTemplateId('lt-12345678'), true);
  assert.equal(isValidLaunchTemplateId('lt-INVALID!'), false);
  assert.equal(isValidLaunchTemplateId('i-0a1b2c3d4e5f00001'), false);

  const customOk = validateCustomTemplateInput({
    templateId: '  LT-0A9F21C84D5E10B22  ',
    region: 'ap-southeast-1',
    label: 'Singapore GPU Worker',
  });
  assert.equal(customOk.ok, true);
  if (customOk.ok) {
    assert.equal(customOk.data.templateId, 'lt-0a9f21c84d5e10b22');
    assert.equal(customOk.data.region, 'ap-southeast-1');
    assert.equal(customOk.data.label, 'Singapore GPU Worker');
    assert.equal(customOk.data.version, '$Latest');
  }

  assert.equal(
    validateCustomTemplateInput({ templateId: 'not-a-template', region: 'ap-south-1' }).ok,
    false
  );
  assert.equal(
    validateCustomTemplateInput({
      templateId: 'lt-0a9f21c84d5e10b22',
      region: 'ap-south-1',
      label: '<script>alert(1)</script>',
    }).ok,
    false
  );

  const launchWithTpl = validateLaunchInput({
    region: 'us-east-1',
    count: 2,
    durationMinutes: 30,
    templateId: 'lt-0a9f21c84d5e10b22',
    templateSourceRegion: 'ap-south-1',
  });
  assert.equal(launchWithTpl.ok, true);
  if (launchWithTpl.ok) {
    assert.equal(launchWithTpl.data.templateId, 'lt-0a9f21c84d5e10b22');
    assert.equal(launchWithTpl.data.templateSourceRegion, 'ap-south-1');
  }

  assert.equal(
    validateLaunchInput({
      region: 'us-east-1',
      count: 2,
      durationMinutes: 30,
      templateId: 'bad-id',
    }).ok,
    false
  );
});

