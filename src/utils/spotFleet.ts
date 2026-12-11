import type {
  ConnectPreferences,
  InstanceState,
  SpotInstanceRecord,
} from '../types/spot.js';

export const INSTANCE_ID_REGEX = /^i-[a-f0-9]{8,17}$/;
export const LAUNCH_TEMPLATE_ID_REGEX = /^lt-[a-f0-9]{8,17}$/;
export const AWS_REGION_REGEX = /^[a-z]{2}(-[a-z]+)+-\d$/;
export const SAFE_LABEL_REGEX = /^[a-zA-Z0-9 _.-]*$/;
export const SAFE_SSH_USER_REGEX = /^[a-zA-Z0-9._-]{1,32}$/;
export const SAFE_TEMPLATE_VERSION_REGEX = /^(\$Latest|\$Default|[1-9]\d{0,4})$/;

export interface RegionMetadata {
  displayName: string;
  geoGroup: string;
}

export const AWS_REGION_CATALOG: Record<string, RegionMetadata> = {
  'ap-south-1': { displayName: 'Mumbai', geoGroup: 'Asia Pacific' },
  'ap-south-2': { displayName: 'Hyderabad', geoGroup: 'Asia Pacific' },
  'ap-southeast-1': { displayName: 'Singapore', geoGroup: 'Asia Pacific' },
  'ap-southeast-2': { displayName: 'Sydney', geoGroup: 'Asia Pacific' },
  'ap-southeast-3': { displayName: 'Jakarta', geoGroup: 'Asia Pacific' },
  'ap-southeast-4': { displayName: 'Melbourne', geoGroup: 'Asia Pacific' },
  'ap-northeast-1': { displayName: 'Tokyo', geoGroup: 'Asia Pacific' },
  'ap-northeast-2': { displayName: 'Seoul', geoGroup: 'Asia Pacific' },
  'ap-northeast-3': { displayName: 'Osaka', geoGroup: 'Asia Pacific' },
  'ap-east-1': { displayName: 'Hong Kong', geoGroup: 'Asia Pacific' },
  'us-east-1': { displayName: 'N. Virginia', geoGroup: 'Americas' },
  'us-east-2': { displayName: 'Ohio', geoGroup: 'Americas' },
  'us-west-1': { displayName: 'N. California', geoGroup: 'Americas' },
  'us-west-2': { displayName: 'Oregon', geoGroup: 'Americas' },
  'ca-central-1': { displayName: 'Canada Central', geoGroup: 'Americas' },
  'sa-east-1': { displayName: 'Sao Paulo', geoGroup: 'Americas' },
  'eu-west-1': { displayName: 'Ireland', geoGroup: 'Europe' },
  'eu-west-2': { displayName: 'London', geoGroup: 'Europe' },
  'eu-west-3': { displayName: 'Paris', geoGroup: 'Europe' },
  'eu-central-1': { displayName: 'Frankfurt', geoGroup: 'Europe' },
  'eu-central-2': { displayName: 'Zurich', geoGroup: 'Europe' },
  'eu-north-1': { displayName: 'Stockholm', geoGroup: 'Europe' },
  'eu-south-1': { displayName: 'Milan', geoGroup: 'Europe' },
  'eu-south-2': { displayName: 'Spain', geoGroup: 'Europe' },
  'me-south-1': { displayName: 'Bahrain', geoGroup: 'Middle East & Africa' },
  'me-central-1': { displayName: 'UAE', geoGroup: 'Middle East & Africa' },
  'il-central-1': { displayName: 'Tel Aviv', geoGroup: 'Middle East & Africa' },
  'af-south-1': { displayName: 'Cape Town', geoGroup: 'Middle East & Africa' },
};

export function getRegionMetadata(regionCode: string): RegionMetadata {
  return (
    AWS_REGION_CATALOG[regionCode] ?? {
      displayName: regionCode,
      geoGroup: 'Other',
    }
  );
}

export interface ValidatedLaunchInput {
  region: string;
  count: number;
  durationMinutes: number;
  label: string;
  templateId?: string;
  templateSourceRegion?: string;
}

export interface ValidatedCustomTemplateInput {
  templateId: string;
  region: string;
  label: string;
  version: string;
}

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export function isValidInstanceId(id: string): boolean {
  return typeof id === 'string' && INSTANCE_ID_REGEX.test(id.trim());
}

export function isValidLaunchTemplateId(id: string): boolean {
  return typeof id === 'string' && LAUNCH_TEMPLATE_ID_REGEX.test(id.trim());
}

export function isValidAwsRegion(region: string): boolean {
  return typeof region === 'string' && AWS_REGION_REGEX.test(region.trim());
}

export function validateCustomTemplateInput(raw: {
  templateId?: unknown;
  region?: unknown;
  label?: unknown;
  version?: unknown;
}): ValidationResult<ValidatedCustomTemplateInput> {
  const templateId =
    typeof raw.templateId === 'string' ? raw.templateId.trim().toLowerCase() : '';
  if (!isValidLaunchTemplateId(templateId)) {
    return {
      ok: false,
      error: 'Enter a valid AWS Launch Template ID (example: lt-0123456789abcdef0).',
    };
  }

  const region = typeof raw.region === 'string' ? raw.region.trim() : '';
  if (!isValidAwsRegion(region)) {
    return {
      ok: false,
      error: 'Select a valid AWS region for this Launch Template.',
    };
  }

  const label = typeof raw.label === 'string' ? raw.label.trim() : '';
  if (label.length > 64) {
    return {
      ok: false,
      error: 'Template label must be 64 characters or fewer.',
    };
  }
  if (label.length > 0 && !SAFE_LABEL_REGEX.test(label)) {
    return {
      ok: false,
      error:
        'Template label can only contain letters, numbers, spaces, hyphens, underscores, and dots.',
    };
  }

  const version =
    typeof raw.version === 'string' && raw.version.trim()
      ? raw.version.trim()
      : '$Latest';
  if (!SAFE_TEMPLATE_VERSION_REGEX.test(version)) {
    return {
      ok: false,
      error: 'Template version must be $Latest, $Default, or a positive version number.',
    };
  }

  return {
    ok: true,
    data: {
      templateId,
      region,
      label,
      version,
    },
  };
}

export function parseAllowedEmails(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 3 && entry.includes('@'));
}

export function isEmailAllowed(
  verifiedEmails: string[],
  allowedList: string[]
): boolean {
  if (allowedList.length === 0) return false;
  const allowSet = new Set(allowedList.map((e) => e.trim().toLowerCase()));
  return verifiedEmails.some((email) => allowSet.has(email.trim().toLowerCase()));
}

export function isValidEmail(email: string): boolean {
  const trimmed = email.trim();
  return trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

export function validateLaunchInput(
  raw: {
    region?: unknown;
    count?: unknown;
    durationMinutes?: unknown;
    label?: unknown;
    templateId?: unknown;
    templateSourceRegion?: unknown;
  },
  maxInstances = 20,
  defaultRegion = 'ap-south-1'
): ValidationResult<ValidatedLaunchInput> {
  const regionStr =
    typeof raw.region === 'string' && raw.region.trim()
      ? raw.region.trim()
      : defaultRegion;

  if (!isValidAwsRegion(regionStr)) {
    return {
      ok: false,
      error: 'Selected AWS region code is invalid.',
    };
  }

  const countNum = Number(raw.count);
  if (!Number.isInteger(countNum) || countNum < 1 || countNum > maxInstances) {
    return {
      ok: false,
      error: `Instance count must be a whole number between 1 and ${maxInstances}.`,
    };
  }

  const durationNum = Number(raw.durationMinutes);
  if (!Number.isInteger(durationNum) || durationNum < 1 || durationNum > 1440) {
    return {
      ok: false,
      error: 'Auto-terminate timer must be between 1 and 1440 minutes (24 hours).',
    };
  }

  const labelStr = typeof raw.label === 'string' ? raw.label.trim() : '';
  if (labelStr.length > 48) {
    return {
      ok: false,
      error: 'Batch label must be 48 characters or fewer.',
    };
  }
  if (labelStr.length > 0 && !SAFE_LABEL_REGEX.test(labelStr)) {
    return {
      ok: false,
      error:
        'Batch label can only contain letters, numbers, spaces, hyphens, underscores, and dots.',
    };
  }

  let templateId: string | undefined;
  if (typeof raw.templateId === 'string' && raw.templateId.trim()) {
    const cleanTpl = raw.templateId.trim().toLowerCase();
    if (!isValidLaunchTemplateId(cleanTpl)) {
      return {
        ok: false,
        error: 'Selected Launch Template ID is invalid.',
      };
    }
    templateId = cleanTpl;
  }

  let templateSourceRegion: string | undefined;
  if (typeof raw.templateSourceRegion === 'string' && raw.templateSourceRegion.trim()) {
    const cleanSrc = raw.templateSourceRegion.trim();
    if (!isValidAwsRegion(cleanSrc)) {
      return {
        ok: false,
        error: 'Selected template source region is invalid.',
      };
    }
    templateSourceRegion = cleanSrc;
  }

  return {
    ok: true,
    data: {
      region: regionStr,
      count: countNum,
      durationMinutes: durationNum,
      label: labelStr || 'spot-batch',
      ...(templateId ? { templateId } : {}),
      ...(templateSourceRegion ? { templateSourceRegion } : {}),
    },
  };
}

export function validateExtendMinutes(raw: unknown): ValidationResult<number> {
  const minutes = Number(raw);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 720) {
    return {
      ok: false,
      error: 'Extension must be between 1 and 720 minutes.',
    };
  }
  return { ok: true, data: minutes };
}

export interface CountdownDisplay {
  text: string;
  remainingMs: number;
  isUrgent: boolean;
  isExpired: boolean;
}

export function formatCountdown(
  autoTerminateAt: string | null,
  nowMs: number
): CountdownDisplay {
  if (!autoTerminateAt) {
    return { text: 'Manual', remainingMs: 0, isUrgent: false, isExpired: false };
  }

  const targetMs = Date.parse(autoTerminateAt);
  if (Number.isNaN(targetMs)) {
    return { text: 'Manual', remainingMs: 0, isUrgent: false, isExpired: false };
  }

  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) {
    return { text: '00:00', remainingMs: 0, isUrgent: true, isExpired: true };
  }

  const totalSeconds = Math.ceil(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const pad = (n: number) => String(n).padStart(2, '0');
  const text =
    hours > 0
      ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
      : `${pad(minutes)}:${pad(seconds)}`;

  return {
    text,
    remainingMs,
    isUrgent: totalSeconds <= 300,
    isExpired: false,
  };
}

export function formatConnectString(
  publicIp: string,
  prefs: ConnectPreferences
): string {
  const cleanIp = publicIp.trim();
  const safeUser = SAFE_SSH_USER_REGEX.test(prefs.sshUser.trim())
    ? prefs.sshUser.trim()
    : 'ubuntu';
  const safePort =
    Number.isInteger(prefs.port) && prefs.port >= 1 && prefs.port <= 65535
      ? prefs.port
      : 22;

  switch (prefs.mode) {
    case 'ssh':
      return safePort === 22
        ? `ssh ${safeUser}@${cleanIp}`
        : `ssh -p ${safePort} ${safeUser}@${cleanIp}`;
    case 'host_port':
      return `${cleanIp}:${safePort}`;
    case 'rdp':
      return `${cleanIp}:${safePort === 22 ? 3389 : safePort}`;
    case 'ip':
    default:
      return cleanIp;
  }
}

export type StatusFilter = 'all' | 'active' | 'running' | 'pending' | 'terminated';

export function isActiveState(state: InstanceState): boolean {
  return state === 'running' || state === 'pending';
}

export function filterInstances(
  instances: SpotInstanceRecord[],
  statusFilter: StatusFilter,
  query: string,
  regionFilter: string = 'all'
): SpotInstanceRecord[] {
  const q = query.trim().toLowerCase();
  return instances.filter((inst) => {
    if (regionFilter !== 'all' && inst.region !== regionFilter) return false;
    if (statusFilter === 'active' && !isActiveState(inst.state)) return false;
    if (statusFilter === 'running' && inst.state !== 'running') return false;
    if (statusFilter === 'pending' && inst.state !== 'pending') return false;
    if (
      statusFilter === 'terminated' &&
      inst.state !== 'terminated' &&
      inst.state !== 'shutting-down'
    ) {
      return false;
    }

    if (!q) return true;
    return (
      inst.instanceId.toLowerCase().includes(q) ||
      inst.region.toLowerCase().includes(q) ||
      getRegionMetadata(inst.region).displayName.toLowerCase().includes(q) ||
      (inst.publicIp && inst.publicIp.toLowerCase().includes(q)) ||
      (inst.privateIp && inst.privateIp.toLowerCase().includes(q)) ||
      inst.label.toLowerCase().includes(q) ||
      inst.availabilityZone.toLowerCase().includes(q)
    );
  });
}

export interface FleetMetrics {
  runningCount: number;
  pendingCount: number;
  totalActiveCount: number;
  readyIpCount: number;
  activeRegionsCount: number;
  nextTerminationIso: string | null;
  nextTerminationId: string | null;
}

export function computeFleetMetrics(
  instances: SpotInstanceRecord[],
  nowMs: number
): FleetMetrics {
  let runningCount = 0;
  let pendingCount = 0;
  let readyIpCount = 0;
  let earliestMs = Infinity;
  let nextTerminationIso: string | null = null;
  let nextTerminationId: string | null = null;
  const activeRegions = new Set<string>();

  for (const inst of instances) {
    if (inst.state === 'running') {
      runningCount += 1;
      activeRegions.add(inst.region);
      if (inst.publicIp) readyIpCount += 1;
    } else if (inst.state === 'pending') {
      pendingCount += 1;
      activeRegions.add(inst.region);
      if (inst.publicIp) readyIpCount += 1;
    }

    if (isActiveState(inst.state) && inst.autoTerminateAt) {
      const target = Date.parse(inst.autoTerminateAt);
      if (!Number.isNaN(target) && target < earliestMs && target >= nowMs - 60_000) {
        earliestMs = target;
        nextTerminationIso = inst.autoTerminateAt;
        nextTerminationId = inst.instanceId;
      }
    }
  }

  return {
    runningCount,
    pendingCount,
    totalActiveCount: runningCount + pendingCount,
    readyIpCount,
    activeRegionsCount: activeRegions.size,
    nextTerminationIso,
    nextTerminationId,
  };
}

export function formatIstClock(isoOrMs: string | number): string {
  const date = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return (
      new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(date) + ' IST'
    );
  } catch {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}
