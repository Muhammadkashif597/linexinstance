export type InstanceState =
  | 'pending'
  | 'running'
  | 'shutting-down'
  | 'terminated'
  | 'stopping'
  | 'stopped';

export type RegionOptInStatus = 'opt-in-not-required' | 'opted-in' | 'not-opted-in';

export type TemplateSyncState = 'source' | 'synced' | 'syncing' | 'not-synced' | 'error';

export interface AwsRegionInfo {
  regionCode: string;
  displayName: string;
  geoGroup: string;
  optInStatus: RegionOptInStatus;
  allowed: boolean;
  templateSyncState: TemplateSyncState;
  templateId: string | null;
  syncedAmiId: string | null;
  lastSyncedAt: string | null;
  syncError: string | null;
  activeInstanceCount: number;
  detectedTemplateCount?: number;
}

export interface SpotInstanceRecord {
  instanceId: string;
  region: string;
  state: InstanceState;
  publicIp: string | null;
  privateIp: string | null;
  availabilityZone: string;
  instanceType: string;
  launchTime: string;
  autoTerminateAt: string | null;
  timerMinutes: number;
  label: string;
}

export interface PublicAppConfig {
  clerkPublishableKey: string | null;
  clerkEnabled: boolean;
  awsConfigured: boolean;
}

export interface ControllerStatus {
  mode: 'aws' | 'sandbox';
  authMode: 'clerk' | 'preview';
  operatorEmail: string | null;
  allowedEmailsCount: number;
  sourceRegion: string;
  launchTemplateId: string | null;
  launchTemplateVersion: string;
  maxInstancesPerLaunch: number;
  missingAwsEnvVars: string[];
  missingClerkEnvVars: string[];
  serverTime: string;
}

export interface LaunchRequestPayload {
  region: string;
  count: number;
  durationMinutes: number;
  label?: string;
  templateId?: string;
  templateSourceRegion?: string;
}

export type LaunchTemplateSource =
  | 'env'
  | 'custom'
  | 'aws-detected'
  | 'replicated';

export interface LaunchTemplateItem {
  templateId: string;
  region: string;
  name: string;
  label: string;
  version: string;
  source: LaunchTemplateSource;
  sourceTemplateId: string | null;
  sourceRegion: string | null;
  instanceType: string | null;
  createdAt: string | null;
  addedByEmail: string | null;
}

export interface RegionSyncOutcome {
  regionCode: string;
  status: TemplateSyncState;
  templateId: string | null;
  amiId: string | null;
  message: string;
}

export type ConnectFormatMode = 'ip' | 'ssh' | 'host_port' | 'rdp';

export interface ConnectPreferences {
  mode: ConnectFormatMode;
  sshUser: string;
  port: number;
}

export type JobStatus = 'running' | 'completed' | 'failed';

export type JobKind =
  | 'sync_regions'
  | 'launch'
  | 'extend'
  | 'terminate'
  | 'terminate_all';

export interface BackgroundJob {
  id: string;
  kind: JobKind;
  summary: string;
  region: string;
  status: JobStatus;
  detail: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface OperatorProfile {
  clerkUserId: string;
  email: string;
  fullName: string | null;
  firstLoginAt: string;
  lastLoginAt: string;
  loginCount: number;
}
