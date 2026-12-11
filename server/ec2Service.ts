import crypto from 'node:crypto';
import {
  CopyImageCommand,
  CreateLaunchTemplateCommand,
  CreateLaunchTemplateVersionCommand,
  CreateTagsCommand,
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeLaunchTemplatesCommand,
  DescribeLaunchTemplateVersionsCommand,
  DescribeRegionsCommand,
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
  type Instance as AwsInstance,
  type RequestLaunchTemplateData,
} from '@aws-sdk/client-ec2';
import type {
  AwsRegionInfo,
  ControllerStatus,
  InstanceState,
  LaunchTemplateItem,
  RegionOptInStatus,
  RegionSyncOutcome,
  SpotInstanceRecord,
  TemplateSyncState,
} from '../src/types/spot.js';
import {
  getRegionMetadata,
  isValidAwsRegion,
  isValidLaunchTemplateId,
  type ValidatedCustomTemplateInput,
  type ValidatedLaunchInput,
} from '../src/utils/spotFleet.js';
import type { SpotDatabase } from './db.js';

const MANAGED_TAG_KEY = 'ManagedBy';
const MANAGED_TAG_VALUE = 'spotpulse-mumbai';
const TERMINATE_AT_TAG = 'AutoTerminateAt';
const TIMER_MIN_TAG = 'TimerMinutes';
const BATCH_LABEL_TAG = 'BatchLabel';
const SOURCE_AMI_TAG = 'SpotPulseSourceAmi';

interface SandboxInstanceInternal extends SpotInstanceRecord {
  readyAtMs: number;
  plannedPublicIp: string;
}

interface RegionSyncCacheEntry {
  templateSyncState: TemplateSyncState;
  templateId: string | null;
  syncedAmiId: string | null;
  lastSyncedAt: string | null;
  syncError: string | null;
}

const REGION_IP_PREFIX: Record<string, [number, number]> = {
  'ap-south-1': [13, 232],
  'ap-southeast-1': [18, 141],
  'ap-northeast-1': [54, 178],
  'ap-northeast-2': [15, 164],
  'ap-southeast-2': [13, 211],
  'us-east-1': [54, 89],
  'us-west-2': [35, 91],
  'eu-west-1': [52, 212],
  'eu-central-1': [18, 198],
  'eu-north-1': [13, 51],
};

function mapAwsState(name?: string): InstanceState {
  switch (name) {
    case 'pending':
    case 'running':
    case 'shutting-down':
    case 'terminated':
    case 'stopping':
    case 'stopped':
      return name;
    default:
      return 'pending';
  }
}

function mapOptInStatus(raw?: string): RegionOptInStatus {
  if (raw === 'opted-in' || raw === 'not-opted-in' || raw === 'opt-in-not-required') {
    return raw;
  }
  return 'opt-in-not-required';
}

function getTagValue(inst: AwsInstance, key: string): string | undefined {
  return inst.Tags?.find((t) => t.Key === key)?.Value;
}

function mapAwsInstance(inst: AwsInstance, region: string): SpotInstanceRecord {
  const timerRaw = Number(getTagValue(inst, TIMER_MIN_TAG));
  return {
    instanceId: inst.InstanceId ?? 'i-unknown',
    region,
    state: mapAwsState(inst.State?.Name),
    publicIp: inst.PublicIpAddress ?? null,
    privateIp: inst.PrivateIpAddress ?? null,
    availabilityZone: inst.Placement?.AvailabilityZone ?? `${region}a`,
    instanceType: inst.InstanceType ?? 'spot-template',
    launchTime: inst.LaunchTime ? inst.LaunchTime.toISOString() : new Date().toISOString(),
    autoTerminateAt: getTagValue(inst, TERMINATE_AT_TAG) ?? null,
    timerMinutes: Number.isFinite(timerRaw) && timerRaw > 0 ? timerRaw : 30,
    label: getTagValue(inst, BATCH_LABEL_TAG) ?? getTagValue(inst, 'Name') ?? 'spot-batch',
  };
}

function generateSandboxId(): string {
  return `i-${crypto.randomBytes(8).toString('hex')}`;
}

function generateSandboxTemplateId(region: string): string {
  const digest = crypto.createHash('sha256').update(`lt-${region}`).digest('hex');
  return `lt-${digest.slice(0, 17)}`;
}

function generateSandboxAmiId(region: string): string {
  const digest = crypto.createHash('sha256').update(`ami-${region}`).digest('hex');
  return `ami-${digest.slice(0, 17)}`;
}

function generateRegionIp(region: string, seq: number): string {
  const [oct1, oct2] = REGION_IP_PREFIX[region] ?? [52, 74];
  const oct3 = 18 + ((seq * 37) % 210);
  const oct4 = 12 + ((seq * 71) % 220);
  return `${oct1}.${oct2}.${oct3}.${oct4}`;
}

export class SpotControllerService {
  private readonly db: SpotDatabase;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly sourceRegion: string;
  private readonly launchTemplateId: string | null;
  private readonly launchTemplateVersion: string;
  private readonly maxInstancesPerLaunch: number;
  private readonly missingAwsEnvVars: string[];
  private readonly mode: 'aws' | 'sandbox';
  private readonly clients = new Map<string, EC2Client>();
  private readonly regionSyncState = new Map<string, RegionSyncCacheEntry>();
  private readonly regionTemplatesCache = new Map<
    string,
    { items: LaunchTemplateItem[]; fetchedAtMs: number }
  >();
  private detectedAwsRegions: { regionCode: string; optInStatus: RegionOptInStatus }[] = [];
  private lastRegionDiscoveryMs = 0;

  // Sandbox state
  private sandboxRegions: AwsRegionInfo[] = [];
  private sandboxTemplates: LaunchTemplateItem[] = [];
  private sandboxInstances: SandboxInstanceInternal[] = [];
  private sandboxSeq = 1;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(db: SpotDatabase) {
    this.db = db;
    this.accessKey = process.env.AWS_ACCESS_KEY_ID?.trim() || '';
    this.secretKey = process.env.AWS_SECRET_ACCESS_KEY?.trim() || '';
    const templateId = process.env.AWS_LAUNCH_TEMPLATE_ID?.trim() || '';
    const regionEnv = process.env.AWS_REGION?.trim() || 'ap-south-1';
    this.sourceRegion = isValidAwsRegion(regionEnv) ? regionEnv : 'ap-south-1';
    this.launchTemplateId = templateId || null;
    this.launchTemplateVersion =
      process.env.AWS_LAUNCH_TEMPLATE_VERSION?.trim() || '$Latest';

    const maxEnv = Number(process.env.AWS_MAX_INSTANCES_PER_LAUNCH);
    this.maxInstancesPerLaunch =
      Number.isInteger(maxEnv) && maxEnv >= 1 && maxEnv <= 50 ? maxEnv : 20;

    const missing: string[] = [];
    if (!this.accessKey) missing.push('AWS_ACCESS_KEY_ID');
    if (!this.secretKey) missing.push('AWS_SECRET_ACCESS_KEY');
    if (!templateId) missing.push('AWS_LAUNCH_TEMPLATE_ID');
    this.missingAwsEnvVars = missing;

    // Hydrate cached region template sync state from local SQLite DB
    for (const cached of this.db.listRegionSyncs()) {
      this.regionSyncState.set(cached.regionCode, {
        templateSyncState: cached.templateSyncState,
        templateId: cached.templateId,
        syncedAmiId: cached.syncedAmiId,
        lastSyncedAt: cached.lastSyncedAt,
        syncError: cached.syncError,
      });
    }

    if (missing.length === 0) {
      this.mode = 'aws';
      const sourceEntry: RegionSyncCacheEntry = {
        templateSyncState: 'source',
        templateId: this.launchTemplateId,
        syncedAmiId: null,
        lastSyncedAt: new Date().toISOString(),
        syncError: null,
      };
      this.regionSyncState.set(this.sourceRegion, sourceEntry);
      this.db.upsertRegionSync({
        regionCode: this.sourceRegion,
        optInStatus: 'opt-in-not-required',
        ...sourceEntry,
      });
    } else {
      this.mode = 'sandbox';
      this.seedSandbox();
    }
  }

  private getClient(region: string): EC2Client {
    const existing = this.clients.get(region);
    if (existing) return existing;
    const client = new EC2Client({
      region,
      credentials: {
        accessKeyId: this.accessKey,
        secretAccessKey: this.secretKey,
      },
    });
    this.clients.set(region, client);
    return client;
  }

  private getReplicatedTemplateName(sourceTemplateId?: string | null): string {
    const base = (sourceTemplateId ?? this.launchTemplateId ?? 'default').replace(
      /[^a-zA-Z0-9._-]/g,
      ''
    );
    return `spotpulse-sync-${base}`.slice(0, 120);
  }

  private seedSandbox(): void {
    const now = Date.now();
    const regionSeed: {
      code: string;
      optInStatus: RegionOptInStatus;
      sync: TemplateSyncState;
    }[] = [
      { code: 'ap-south-1', optInStatus: 'opt-in-not-required', sync: 'source' },
      { code: 'ap-southeast-1', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'ap-northeast-1', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'ap-northeast-2', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'ap-southeast-2', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'us-east-1', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'us-west-2', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'eu-west-1', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'eu-central-1', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'eu-north-1', optInStatus: 'opt-in-not-required', sync: 'not-synced' },
      { code: 'ap-south-2', optInStatus: 'not-opted-in', sync: 'not-synced' },
      { code: 'me-central-1', optInStatus: 'not-opted-in', sync: 'not-synced' },
      { code: 'af-south-1', optInStatus: 'not-opted-in', sync: 'not-synced' },
    ];

    this.sandboxRegions = regionSeed.map((r) => {
      const meta = getRegionMetadata(r.code);
      const isSource = r.sync === 'source';
      return {
        regionCode: r.code,
        displayName: meta.displayName,
        geoGroup: meta.geoGroup,
        optInStatus: r.optInStatus,
        allowed: r.optInStatus !== 'not-opted-in',
        templateSyncState: r.sync,
        templateId: isSource ? 'lt-0a9f21c84d5e10b22' : null,
        syncedAmiId: isSource ? 'ami-0f5ee92e2d63afc18' : null,
        lastSyncedAt: isSource ? new Date(now - 30 * 60_000).toISOString() : null,
        syncError: null,
        activeInstanceCount: 0,
        detectedTemplateCount: isSource ? 2 : 0,
      };
    });

    this.sandboxTemplates = [
      {
        templateId: 'lt-0a9f21c84d5e10b22',
        region: 'ap-south-1',
        name: 'mumbai-spot-worker',
        label: 'Mumbai Spot Worker (Primary)',
        version: '$Latest',
        source: 'env',
        sourceTemplateId: null,
        sourceRegion: 'ap-south-1',
        instanceType: 'c6i.large',
        createdAt: new Date(now - 7 * 86_400_000).toISOString(),
        addedByEmail: null,
      },
      {
        templateId: 'lt-0f44d2a19c8e73a11',
        region: 'ap-south-1',
        name: 'mumbai-gpu-burst',
        label: 'Mumbai Burst Compute',
        version: '$Latest',
        source: 'aws-detected',
        sourceTemplateId: null,
        sourceRegion: 'ap-south-1',
        instanceType: 'c7i.xlarge',
        createdAt: new Date(now - 3 * 86_400_000).toISOString(),
        addedByEmail: null,
      },
    ];

    this.sandboxInstances = [
      {
        instanceId: 'i-0a94c2e18b71f401a',
        region: 'ap-south-1',
        state: 'running',
        publicIp: '13.232.114.28',
        plannedPublicIp: '13.232.114.28',
        privateIp: '172.31.14.201',
        availabilityZone: 'ap-south-1a',
        instanceType: 'c6i.large (Spot)',
        launchTime: new Date(now - 12 * 60_000).toISOString(),
        autoTerminateAt: new Date(now + 48 * 60_000).toISOString(),
        timerMinutes: 60,
        label: 'mumbai-worker',
        readyAtMs: now - 10 * 60_000,
      },
      {
        instanceId: 'i-0b31f7d82e49a912c',
        region: 'ap-south-1',
        state: 'running',
        publicIp: '13.233.89.164',
        plannedPublicIp: '13.233.89.164',
        privateIp: '172.31.22.118',
        availabilityZone: 'ap-south-1b',
        instanceType: 'c6i.large (Spot)',
        launchTime: new Date(now - 12 * 60_000).toISOString(),
        autoTerminateAt: new Date(now + 18 * 60_000).toISOString(),
        timerMinutes: 30,
        label: 'mumbai-worker',
        readyAtMs: now - 10 * 60_000,
      },
    ];
    this.sandboxSeq = 3;
  }

  public startScheduler(): void {
    if (this.sweepTimer) return;
    const intervalMs = this.mode === 'aws' ? 20_000 : 1_000;
    this.sweepTimer = setInterval(() => {
      void this.sweepExpiredInstances().catch((err) => {
        console.error(
          '[SpotController] Auto-terminate sweep error:',
          err instanceof Error ? err.message : 'Unknown'
        );
      });
    }, intervalMs);
  }

  public stopScheduler(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  public getMaxInstancesPerLaunch(): number {
    return this.maxInstancesPerLaunch;
  }

  public getSourceRegion(): string {
    return this.sourceRegion;
  }

  public getDefaultLaunchTemplateId(): string | null {
    return this.launchTemplateId;
  }

  public async listTemplatesForRegion(
    region: string,
    forceRefresh = false
  ): Promise<LaunchTemplateItem[]> {
    const cleanRegion = isValidAwsRegion(region) ? region.trim() : this.sourceRegion;
    const savedCustom = this.db.listCustomTemplates(cleanRegion);

    if (this.mode === 'sandbox') {
      const merged = new Map<string, LaunchTemplateItem>();
      for (const tpl of this.sandboxTemplates) {
        if (tpl.region === cleanRegion) {
          merged.set(tpl.templateId, tpl);
        }
      }
      for (const custom of savedCustom) {
        const existing = merged.get(custom.templateId);
        merged.set(custom.templateId, {
          templateId: custom.templateId,
          region: custom.region,
          name: existing?.name || custom.label,
          label: custom.label,
          version: custom.version,
          source: 'custom',
          sourceTemplateId: existing?.sourceTemplateId ?? null,
          sourceRegion: custom.region,
          instanceType: existing?.instanceType ?? null,
          createdAt: custom.createdAt,
          addedByEmail: custom.addedByEmail,
        });
      }
      return Array.from(merged.values());
    }

    const now = Date.now();
    const cached = this.regionTemplatesCache.get(cleanRegion);
    let detected: LaunchTemplateItem[] = [];

    if (!forceRefresh && cached && now - cached.fetchedAtMs < 30_000) {
      detected = cached.items;
    } else {
      try {
        const res = await this.getClient(cleanRegion).send(
          new DescribeLaunchTemplatesCommand({ MaxResults: 100 }),
          { abortSignal: AbortSignal.timeout(10_000) }
        );
        detected = (res.LaunchTemplates ?? [])
          .filter((lt): lt is typeof lt & { LaunchTemplateId: string } =>
            Boolean(lt.LaunchTemplateId)
          )
          .map((lt) => {
            const id = lt.LaunchTemplateId.toLowerCase();
            const name = lt.LaunchTemplateName || id;
            const tags = lt.Tags ?? [];
            const srcTplId =
              tags.find((t) => t.Key === 'SourceTemplateId')?.Value?.toLowerCase() ?? null;
            const srcReg =
              tags.find((t) => t.Key === 'SourceRegion')?.Value ?? null;
            const isEnvDefault =
              Boolean(this.launchTemplateId) &&
              id === this.launchTemplateId?.toLowerCase() &&
              cleanRegion === this.sourceRegion;

            return {
              templateId: id,
              region: cleanRegion,
              name,
              label: name,
              version: isEnvDefault ? this.launchTemplateVersion : '$Latest',
              source: isEnvDefault
                ? 'env'
                : srcTplId
                  ? 'replicated'
                  : 'aws-detected',
              sourceTemplateId: srcTplId,
              sourceRegion: srcReg ?? cleanRegion,
              instanceType: null,
              createdAt: lt.CreateTime ? lt.CreateTime.toISOString() : null,
              addedByEmail: null,
            } satisfies LaunchTemplateItem;
          })
          .sort((a, b) => {
            if (a.source === 'env' && b.source !== 'env') return -1;
            if (b.source === 'env' && a.source !== 'env') return 1;
            return a.name.localeCompare(b.name);
          });

        this.regionTemplatesCache.set(cleanRegion, {
          items: detected,
          fetchedAtMs: now,
        });
      } catch {
        detected = cached?.items ?? [];
      }
    }

    const merged = new Map<string, LaunchTemplateItem>();

    // Include configured env default template in sourceRegion even if DescribeLaunchTemplates lacked permission
    if (this.launchTemplateId && cleanRegion === this.sourceRegion) {
      const envId = this.launchTemplateId.toLowerCase();
      merged.set(envId, {
        templateId: envId,
        region: cleanRegion,
        name: envId,
        label: 'Primary Template (Env)',
        version: this.launchTemplateVersion,
        source: 'env',
        sourceTemplateId: null,
        sourceRegion: cleanRegion,
        instanceType: null,
        createdAt: null,
        addedByEmail: null,
      });
    }

    for (const item of detected) {
      merged.set(item.templateId, item);
    }

    for (const custom of savedCustom) {
      const existing = merged.get(custom.templateId);
      merged.set(custom.templateId, {
        templateId: custom.templateId,
        region: custom.region,
        name: existing?.name || custom.label,
        label: custom.label || existing?.name || custom.templateId,
        version: custom.version || existing?.version || '$Latest',
        source: existing?.source === 'env' ? 'env' : 'custom',
        sourceTemplateId: existing?.sourceTemplateId ?? null,
        sourceRegion: existing?.sourceRegion ?? custom.region,
        instanceType: existing?.instanceType ?? null,
        createdAt: existing?.createdAt ?? custom.createdAt,
        addedByEmail: custom.addedByEmail,
      });
    }

    return Array.from(merged.values());
  }

  public async addCustomTemplate(
    input: ValidatedCustomTemplateInput,
    addedByEmail?: string | null
  ): Promise<LaunchTemplateItem> {
    let resolvedName = input.label || input.templateId;
    let createdAt = new Date().toISOString();

    if (this.mode === 'aws') {
      const res = await this.getClient(input.region).send(
        new DescribeLaunchTemplatesCommand({
          LaunchTemplateIds: [input.templateId],
        })
      );
      const found = res.LaunchTemplates?.[0];
      if (!found?.LaunchTemplateId) {
        throw new Error(
          `Launch Template ${input.templateId} was not found in ${input.region}.`
        );
      }
      resolvedName = input.label || found.LaunchTemplateName || input.templateId;
      if (found.CreateTime) {
        createdAt = found.CreateTime.toISOString();
      }
    }

    const stored = this.db.saveCustomTemplate({
      templateId: input.templateId,
      region: input.region,
      label: resolvedName,
      version: input.version,
      addedByEmail: addedByEmail ?? null,
    });

    this.regionTemplatesCache.delete(input.region);

    return {
      templateId: stored.templateId,
      region: stored.region,
      name: stored.label,
      label: stored.label,
      version: stored.version,
      source: 'custom',
      sourceTemplateId: null,
      sourceRegion: stored.region,
      instanceType: null,
      createdAt,
      addedByEmail: stored.addedByEmail,
    };
  }

  public removeCustomTemplate(templateId: string, region: string): boolean {
    const deleted = this.db.deleteCustomTemplate(templateId, region);
    this.regionTemplatesCache.delete(region);
    return deleted;
  }

  public getStatus(opts: {
    authMode: 'clerk' | 'preview';
    operatorEmail: string | null;
    allowedEmailsCount: number;
    missingClerkEnvVars: string[];
  }): ControllerStatus {
    return {
      mode: this.mode,
      authMode: opts.authMode,
      operatorEmail: opts.operatorEmail,
      allowedEmailsCount: opts.allowedEmailsCount,
      sourceRegion: this.sourceRegion,
      launchTemplateId: this.launchTemplateId
        ? `${this.launchTemplateId.slice(0, 12)}...`
        : null,
      launchTemplateVersion: this.launchTemplateVersion,
      maxInstancesPerLaunch: this.maxInstancesPerLaunch,
      missingAwsEnvVars: this.missingAwsEnvVars,
      missingClerkEnvVars: opts.missingClerkEnvVars,
      serverTime: new Date().toISOString(),
    };
  }

  private reconcileSandbox(): void {
    const now = Date.now();
    for (const inst of this.sandboxInstances) {
      if (inst.state === 'pending' && now >= inst.readyAtMs) {
        inst.state = 'running';
        inst.publicIp = inst.plannedPublicIp;
      }
      if (
        (inst.state === 'running' || inst.state === 'pending') &&
        inst.autoTerminateAt &&
        now >= Date.parse(inst.autoTerminateAt)
      ) {
        inst.state = 'terminated';
        inst.publicIp = null;
      }
    }
  }

  private async ensureAwsRegionsDiscovered(force = false): Promise<void> {
    if (this.mode !== 'aws') return;
    const now = Date.now();
    if (!force && this.detectedAwsRegions.length > 0 && now - this.lastRegionDiscoveryMs < 120_000) {
      return;
    }

    const res = await this.getClient(this.sourceRegion).send(
      new DescribeRegionsCommand({ AllRegions: true })
    );

    const parsed = (res.Regions ?? [])
      .filter((r): r is { RegionName: string; OptInStatus?: string } => Boolean(r.RegionName))
      .map((r) => ({
        regionCode: r.RegionName,
        optInStatus: mapOptInStatus(r.OptInStatus),
      }))
      .sort((a, b) => {
        if (a.regionCode === this.sourceRegion) return -1;
        if (b.regionCode === this.sourceRegion) return 1;
        const aAllowed = a.optInStatus !== 'not-opted-in';
        const bAllowed = b.optInStatus !== 'not-opted-in';
        if (aAllowed !== bAllowed) return aAllowed ? -1 : 1;
        return a.regionCode.localeCompare(b.regionCode);
      });

    this.detectedAwsRegions = parsed;
    this.lastRegionDiscoveryMs = now;

    // Discover previously synced templates in allowed regions
    const templateName = this.getReplicatedTemplateName();
    await Promise.all(
      parsed
        .filter((r) => r.optInStatus !== 'not-opted-in' && r.regionCode !== this.sourceRegion)
        .map(async (r) => {
          if (this.regionSyncState.has(r.regionCode)) return;
          try {
            const desc = await this.getClient(r.regionCode).send(
              new DescribeLaunchTemplatesCommand({
                LaunchTemplateNames: [templateName],
              })
            );
            const found = desc.LaunchTemplates?.[0];
            if (found?.LaunchTemplateId) {
              const entry: RegionSyncCacheEntry = {
                templateSyncState: 'synced',
                templateId: found.LaunchTemplateId,
                syncedAmiId: null,
                lastSyncedAt: found.CreateTime ? found.CreateTime.toISOString() : null,
                syncError: null,
              };
              this.regionSyncState.set(r.regionCode, entry);
              this.db.upsertRegionSync({
                regionCode: r.regionCode,
                optInStatus: r.optInStatus,
                ...entry,
              });
            }
          } catch {
            // Template not yet replicated to this region
          }
        })
    );
  }

  public async listRegions(forceRefresh = false): Promise<AwsRegionInfo[]> {
    if (this.mode === 'sandbox') {
      this.reconcileSandbox();
      const counts = new Map<string, number>();
      for (const inst of this.sandboxInstances) {
        if (inst.state === 'running' || inst.state === 'pending') {
          counts.set(inst.region, (counts.get(inst.region) ?? 0) + 1);
        }
      }
      return this.sandboxRegions.map((r) => ({
        ...r,
        activeInstanceCount: counts.get(r.regionCode) ?? 0,
      }));
    }

    await this.ensureAwsRegionsDiscovered(forceRefresh);

    const activeCounts = new Map<string, number>();
    const syncedRegions = this.getSyncedAwsRegionCodes();
    await Promise.all(
      syncedRegions.map(async (regionCode) => {
        try {
          const items = await this.listAwsInstancesInRegion(regionCode);
          const count = items.filter(
            (i) => i.state === 'running' || i.state === 'pending'
          ).length;
          activeCounts.set(regionCode, count);
        } catch {
          // Ignore transient per-region describe errors during summary count
        }
      })
    );

    return this.detectedAwsRegions.map((r) => {
      const meta = getRegionMetadata(r.regionCode);
      const allowed = r.optInStatus !== 'not-opted-in';
      const syncInfo = this.regionSyncState.get(r.regionCode);
      return {
        regionCode: r.regionCode,
        displayName: meta.displayName,
        geoGroup: meta.geoGroup,
        optInStatus: r.optInStatus,
        allowed,
        templateSyncState: syncInfo?.templateSyncState ?? 'not-synced',
        templateId: syncInfo?.templateId ?? null,
        syncedAmiId: syncInfo?.syncedAmiId ?? null,
        lastSyncedAt: syncInfo?.lastSyncedAt ?? null,
        syncError: syncInfo?.syncError ?? null,
        activeInstanceCount: activeCounts.get(r.regionCode) ?? 0,
        detectedTemplateCount:
          this.regionTemplatesCache.get(r.regionCode)?.items.length ??
          (syncInfo?.templateId ? 1 : 0),
      };
    });
  }

  private getSyncedAwsRegionCodes(): string[] {
    const codes = new Set<string>([this.sourceRegion]);
    for (const [regionCode, state] of this.regionSyncState.entries()) {
      if (state.templateSyncState === 'synced' || state.templateSyncState === 'source') {
        codes.add(regionCode);
      }
    }
    return Array.from(codes);
  }

  public async syncTemplateToRegions(
    requestedRegions?: string[],
    sourceTemplateIdOverride?: string,
    sourceRegionOverride?: string
  ): Promise<RegionSyncOutcome[]> {
    const effectiveSourceRegion =
      sourceRegionOverride && isValidAwsRegion(sourceRegionOverride)
        ? sourceRegionOverride.trim()
        : this.sourceRegion;
    const effectiveSourceTemplateId =
      sourceTemplateIdOverride && isValidLaunchTemplateId(sourceTemplateIdOverride)
        ? sourceTemplateIdOverride.trim().toLowerCase()
        : this.launchTemplateId?.toLowerCase() ?? null;
    const isDefaultTemplate =
      Boolean(this.launchTemplateId) &&
      effectiveSourceTemplateId === this.launchTemplateId?.toLowerCase() &&
      effectiveSourceRegion === this.sourceRegion;

    if (this.mode === 'sandbox') {
      const nowIso = new Date().toISOString();
      const targetSet = requestedRegions ? new Set(requestedRegions) : null;
      const outcomes: RegionSyncOutcome[] = [];
      const srcId = effectiveSourceTemplateId ?? 'lt-0a9f21c84d5e10b22';
      const srcTpl =
        this.sandboxTemplates.find(
          (t) => t.templateId === srcId && t.region === effectiveSourceRegion
        ) ??
        this.db
          .listCustomTemplates(effectiveSourceRegion)
          .find((t) => t.templateId === srcId);
      const srcLabel = srcTpl?.label || srcId;

      for (const region of this.sandboxRegions) {
        if (!region.allowed) {
          if (targetSet?.has(region.regionCode)) {
            outcomes.push({
              regionCode: region.regionCode,
              status: 'error',
              templateId: null,
              amiId: null,
              message: 'Region is not opted-in on your AWS account.',
            });
          }
          continue;
        }
        if (targetSet && !targetSet.has(region.regionCode)) continue;

        if (region.regionCode === effectiveSourceRegion) {
          outcomes.push({
            regionCode: region.regionCode,
            status: 'source',
            templateId: srcId,
            amiId: region.syncedAmiId,
            message: 'Source Launch Template ready.',
          });
          continue;
        }

        const copiedId = generateSandboxTemplateId(`${srcId}-${region.regionCode}`);
        const copiedAmi = generateSandboxAmiId(`${srcId}-${region.regionCode}`);

        region.templateSyncState = 'synced';
        region.templateId = copiedId;
        region.syncedAmiId = copiedAmi;
        region.lastSyncedAt = nowIso;
        region.syncError = null;

        if (
          !this.sandboxTemplates.some(
            (t) => t.region === region.regionCode && t.templateId === copiedId
          )
        ) {
          this.sandboxTemplates.push({
            templateId: copiedId,
            region: region.regionCode,
            name: `spotpulse-sync-${srcId}`,
            label: `${srcLabel} (Synced)`,
            version: '$Latest',
            source: 'replicated',
            sourceTemplateId: srcId,
            sourceRegion: effectiveSourceRegion,
            instanceType: 'c6i.large',
            createdAt: nowIso,
            addedByEmail: null,
          });
        }
        region.detectedTemplateCount = this.sandboxTemplates.filter(
          (t) => t.region === region.regionCode
        ).length;

        this.db.upsertTemplateRegionSync({
          sourceTemplateId: srcId,
          sourceRegion: effectiveSourceRegion,
          targetRegion: region.regionCode,
          replicatedTemplateId: copiedId,
          syncedAmiId: copiedAmi,
          status: 'synced',
          syncError: null,
          lastSyncedAt: nowIso,
        });

        outcomes.push({
          regionCode: region.regionCode,
          status: 'synced',
          templateId: copiedId,
          amiId: copiedAmi,
          message: 'Launch Template & AMI replicated.',
        });
      }
      return outcomes;
    }

    await this.ensureAwsRegionsDiscovered(false);
    if (!effectiveSourceTemplateId) {
      throw new Error('Select a Launch Template or configure AWS_LAUNCH_TEMPLATE_ID first.');
    }

    const allowedRegionSet = new Set(
      this.detectedAwsRegions
        .filter((r) => r.optInStatus !== 'not-opted-in')
        .map((r) => r.regionCode)
    );

    const targets = (
      requestedRegions && requestedRegions.length > 0
        ? requestedRegions
        : Array.from(allowedRegionSet)
    ).filter((code) => code !== effectiveSourceRegion && allowedRegionSet.has(code));

    if (targets.length === 0) {
      return [];
    }

    // 1. Read source Launch Template data from source region
    const sourceClient = this.getClient(effectiveSourceRegion);
    const versionRes = await sourceClient.send(
      new DescribeLaunchTemplateVersionsCommand({
        LaunchTemplateId: effectiveSourceTemplateId,
        Versions: [isDefaultTemplate ? this.launchTemplateVersion : '$Latest'],
      })
    );
    const sourceData = versionRes.LaunchTemplateVersions?.[0]?.LaunchTemplateData;
    if (!sourceData) {
      throw new Error('Could not read source Launch Template version data.');
    }

    // 2. Inspect source AMI so we can resolve public AMIs instantly or copy private AMIs
    const sourceAmiId = sourceData.ImageId ?? null;
    let sourceAmiName: string | null = null;
    let sourceAmiOwner: string | null = null;
    if (sourceAmiId) {
      try {
        const imgRes = await sourceClient.send(
          new DescribeImagesCommand({ ImageIds: [sourceAmiId] })
        );
        const img = imgRes.Images?.[0];
        sourceAmiName = img?.Name ?? null;
        sourceAmiOwner = img?.OwnerId ?? null;
      } catch {
        // Proceed with direct CopyImage fallback if DescribeImages fails
      }
    }

    const replicatedName = this.getReplicatedTemplateName(effectiveSourceTemplateId);

    // 3. Replicate into each target region in parallel
    const outcomes = await Promise.all(
      targets.map(async (targetRegion): Promise<RegionSyncOutcome> => {
        const targetClient = this.getClient(targetRegion);
        try {
          let targetAmiId: string | undefined;

          if (sourceAmiId) {
            // Try exact public AMI match by Name + OwnerId first (instant, no EBS copy delay)
            if (sourceAmiName && sourceAmiOwner) {
              const matchRes = await targetClient.send(
                new DescribeImagesCommand({
                  Owners: [sourceAmiOwner],
                  Filters: [{ Name: 'name', Values: [sourceAmiName] }],
                })
              );
              targetAmiId = matchRes.Images?.[0]?.ImageId;
            }

            // Next check if we already copied this private AMI into targetRegion earlier
            if (!targetAmiId) {
              const copiedRes = await targetClient.send(
                new DescribeImagesCommand({
                  Owners: ['self'],
                  Filters: [{ Name: `tag:${SOURCE_AMI_TAG}`, Values: [sourceAmiId] }],
                })
              );
              targetAmiId = copiedRes.Images?.[0]?.ImageId;
            }

            // Otherwise initiate cross-region CopyImage for private custom AMIs
            if (!targetAmiId) {
              const copyRes = await targetClient.send(
                new CopyImageCommand({
                  SourceRegion: effectiveSourceRegion,
                  SourceImageId: sourceAmiId,
                  Name: `spotpulse-${sourceAmiId}-${targetRegion}`.slice(0, 128),
                  Description: `Replicated by SpotPulse from ${effectiveSourceRegion}`,
                })
              );
              targetAmiId = copyRes.ImageId;
              if (targetAmiId) {
                await targetClient
                  .send(
                    new CreateTagsCommand({
                      Resources: [targetAmiId],
                      Tags: [
                        { Key: SOURCE_AMI_TAG, Value: sourceAmiId },
                        { Key: MANAGED_TAG_KEY, Value: MANAGED_TAG_VALUE },
                      ],
                    })
                  )
                  .catch(() => undefined);
              }
            }
          }

          // Build clean region-portable LaunchTemplateData (strip source VPC/SG/AZ/KeyName)
          const portableData: RequestLaunchTemplateData = {
            ImageId: targetAmiId,
            InstanceType: sourceData.InstanceType,
            UserData: sourceData.UserData,
            EbsOptimized: sourceData.EbsOptimized,
            Monitoring: sourceData.Monitoring,
            MetadataOptions: sourceData.MetadataOptions,
            CreditSpecification: sourceData.CreditSpecification?.CpuCredits
              ? { CpuCredits: sourceData.CreditSpecification.CpuCredits }
              : undefined,
            InstanceMarketOptions: sourceData.InstanceMarketOptions ?? {
              MarketType: 'spot',
              SpotOptions: {
                SpotInstanceType: 'one-time',
                InstanceInterruptionBehavior: 'terminate',
              },
            },
            InstanceInitiatedShutdownBehavior: 'terminate',
            NetworkInterfaces: [
              {
                DeviceIndex: 0,
                AssociatePublicIpAddress: true,
              },
            ],
          };

          // Check if template already exists in targetRegion
          let finalTemplateId: string | null = null;
          try {
            const existing = await targetClient.send(
              new DescribeLaunchTemplatesCommand({
                LaunchTemplateNames: [replicatedName],
              })
            );
            const existingId = existing.LaunchTemplates?.[0]?.LaunchTemplateId;
            if (existingId) {
              await targetClient.send(
                new CreateLaunchTemplateVersionCommand({
                  LaunchTemplateId: existingId,
                  LaunchTemplateData: portableData,
                  VersionDescription: `Synced from ${effectiveSourceRegion}`,
                })
              );
              finalTemplateId = existingId;
            }
          } catch {
            // Does not exist yet; create below
          }

          if (!finalTemplateId) {
            const created = await targetClient.send(
              new CreateLaunchTemplateCommand({
                LaunchTemplateName: replicatedName,
                VersionDescription: `Replicated from ${effectiveSourceRegion} (${effectiveSourceTemplateId})`,
                LaunchTemplateData: portableData,
                TagSpecifications: [
                  {
                    ResourceType: 'launch-template',
                    Tags: [
                      { Key: MANAGED_TAG_KEY, Value: MANAGED_TAG_VALUE },
                      { Key: 'SourceRegion', Value: effectiveSourceRegion },
                      { Key: 'SourceTemplateId', Value: effectiveSourceTemplateId },
                    ],
                  },
                ],
              })
            );
            finalTemplateId = created.LaunchTemplate?.LaunchTemplateId ?? null;
          }

          const nowIso = new Date().toISOString();
          const syncedEntry: RegionSyncCacheEntry = {
            templateSyncState: 'synced',
            templateId: finalTemplateId,
            syncedAmiId: targetAmiId ?? null,
            lastSyncedAt: nowIso,
            syncError: null,
          };

          this.regionTemplatesCache.delete(targetRegion);
          this.db.upsertTemplateRegionSync({
            sourceTemplateId: effectiveSourceTemplateId,
            sourceRegion: effectiveSourceRegion,
            targetRegion,
            replicatedTemplateId: finalTemplateId,
            syncedAmiId: targetAmiId ?? null,
            status: 'synced',
            syncError: null,
            lastSyncedAt: nowIso,
          });

          if (isDefaultTemplate || !this.regionSyncState.has(targetRegion)) {
            this.regionSyncState.set(targetRegion, syncedEntry);
            const optIn =
              this.detectedAwsRegions.find((r) => r.regionCode === targetRegion)
                ?.optInStatus ?? 'opt-in-not-required';
            this.db.upsertRegionSync({
              regionCode: targetRegion,
              optInStatus: optIn,
              ...syncedEntry,
            });
          }

          return {
            regionCode: targetRegion,
            status: 'synced',
            templateId: finalTemplateId,
            amiId: targetAmiId ?? null,
            message: 'Launch Template synced.',
          };
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : 'Unable to replicate template to region.';
          const errEntry: RegionSyncCacheEntry = {
            templateSyncState: 'error',
            templateId: null,
            syncedAmiId: null,
            lastSyncedAt: null,
            syncError: msg.slice(0, 140),
          };
          this.db.upsertTemplateRegionSync({
            sourceTemplateId: effectiveSourceTemplateId,
            sourceRegion: effectiveSourceRegion,
            targetRegion,
            replicatedTemplateId: null,
            syncedAmiId: null,
            status: 'error',
            syncError: msg.slice(0, 140),
            lastSyncedAt: null,
          });
          if (isDefaultTemplate) {
            this.regionSyncState.set(targetRegion, errEntry);
            this.db.upsertRegionSync({
              regionCode: targetRegion,
              optInStatus: 'opt-in-not-required',
              ...errEntry,
            });
          }
          return {
            regionCode: targetRegion,
            status: 'error',
            templateId: null,
            amiId: null,
            message: msg.slice(0, 140),
          };
        }
      })
    );

    return outcomes;
  }

  private async listAwsInstancesInRegion(region: string): Promise<SpotInstanceRecord[]> {
    const res = await this.getClient(region).send(
      new DescribeInstancesCommand({
        Filters: [
          {
            Name: `tag:${MANAGED_TAG_KEY}`,
            Values: [MANAGED_TAG_VALUE],
          },
        ],
      })
    );

    const items: SpotInstanceRecord[] = [];
    for (const reservation of res.Reservations ?? []) {
      for (const inst of reservation.Instances ?? []) {
        items.push(mapAwsInstance(inst, region));
      }
    }
    return items;
  }

  public async listInstances(regionFilter = 'all'): Promise<SpotInstanceRecord[]> {
    if (this.mode === 'sandbox') {
      this.reconcileSandbox();
      const snapshot = this.sandboxInstances.map(
        ({ readyAtMs: _r, plannedPublicIp: _p, ...record }) => ({ ...record })
      );
      this.db.upsertInstances(snapshot);
      return this.db.listInstances(regionFilter);
    }

    await this.ensureAwsRegionsDiscovered(false);
    const regionsToQuery =
      regionFilter !== 'all' && isValidAwsRegion(regionFilter)
        ? [regionFilter]
        : this.getSyncedAwsRegionCodes();

    await Promise.all(
      regionsToQuery.map(async (r) => {
        try {
          const live = await this.listAwsInstancesInRegion(r);
          this.db.syncRegionInstances(r, live);
        } catch {
          // Keep existing local SQLite rows on transient regional AWS errors
        }
      })
    );

    return this.db.listInstances(regionFilter);
  }

  public async launchInstances(
    input: ValidatedLaunchInput,
    operatorEmail?: string | null
  ): Promise<SpotInstanceRecord[]> {
    const now = Date.now();
    const terminateIso = new Date(now + input.durationMinutes * 60_000).toISOString();

    if (this.mode === 'sandbox') {
      const targetRegion = this.sandboxRegions.find(
        (r) => r.regionCode === input.region
      );
      if (!targetRegion || !targetRegion.allowed) {
        throw new Error(`Region ${input.region} is not enabled on this AWS account.`);
      }
      if (
        targetRegion.templateSyncState !== 'source' &&
        targetRegion.templateSyncState !== 'synced'
      ) {
        // Auto-sync template into this allowed region on first launch for seamless UX
        await this.syncTemplateToRegions([input.region]);
      }

      const azSuffixes = ['a', 'b', 'c'];
      const created: SpotInstanceRecord[] = [];
      for (let i = 0; i < input.count; i += 1) {
        const seq = this.sandboxSeq++;
        const plannedIp = generateRegionIp(input.region, seq);
        const az = `${input.region}${azSuffixes[(seq - 1) % azSuffixes.length]}`;
        const entry: SandboxInstanceInternal = {
          instanceId: generateSandboxId(),
          region: input.region,
          state: 'pending',
          publicIp: null,
          plannedPublicIp: plannedIp,
          privateIp: `172.31.${10 + (seq % 40)}.${20 + ((seq * 13) % 200)}`,
          availabilityZone: az,
          instanceType: 'c6i.large (Spot)',
          launchTime: new Date(now).toISOString(),
          autoTerminateAt: terminateIso,
          timerMinutes: input.durationMinutes,
          label: input.label,
          readyAtMs: now + 1200 + i * 250,
        };
        this.sandboxInstances.unshift(entry);
        const { readyAtMs: _r, plannedPublicIp: _p, ...publicRecord } = entry;
        created.push(publicRecord);
      }
      return created;
    }

    await this.ensureAwsRegionsDiscovered(false);
    const regionMeta = this.detectedAwsRegions.find(
      (r) => r.regionCode === input.region
    );
    if (!regionMeta || regionMeta.optInStatus === 'not-opted-in') {
      throw new Error(`Region ${input.region} is not enabled on your AWS account.`);
    }

    let templateIdToUse: string | null = null;
    let versionToUse = '$Latest';

    if (input.templateId) {
      if (
        !input.templateSourceRegion ||
        input.templateSourceRegion === input.region
      ) {
        // Template lives directly in the target region
        templateIdToUse = input.templateId;
        if (
          this.launchTemplateId &&
          input.templateId.toLowerCase() === this.launchTemplateId.toLowerCase() &&
          input.region === this.sourceRegion
        ) {
          versionToUse = this.launchTemplateVersion;
        }
      } else {
        // Template is from another source region: look up or auto-sync its regional copy
        const synced = this.db
          .listTemplateRegionSyncs(input.templateId)
          .find(
            (s) =>
              s.targetRegion === input.region &&
              s.status === 'synced' &&
              s.replicatedTemplateId
          );
        if (synced?.replicatedTemplateId) {
          templateIdToUse = synced.replicatedTemplateId;
        } else {
          const outcomes = await this.syncTemplateToRegions(
            [input.region],
            input.templateId,
            input.templateSourceRegion
          );
          templateIdToUse = outcomes[0]?.templateId ?? null;
          if (!templateIdToUse) {
            throw new Error(
              outcomes[0]?.message ||
                `Could not sync Launch Template ${input.templateId} into ${input.region}.`
            );
          }
        }
      }
    } else {
      templateIdToUse =
        input.region === this.sourceRegion
          ? this.launchTemplateId
          : this.regionSyncState.get(input.region)?.templateId ?? null;

      if (!templateIdToUse) {
        // Automatically replicate default template into the selected allowed region
        const outcomes = await this.syncTemplateToRegions([input.region]);
        templateIdToUse = outcomes[0]?.templateId ?? null;
        if (!templateIdToUse) {
          throw new Error(
            outcomes[0]?.message ||
              `Could not sync Launch Template into ${input.region}.`
          );
        }
      }

      versionToUse =
        input.region === this.sourceRegion ? this.launchTemplateVersion : '$Latest';
    }

    const runRes = await this.getClient(input.region).send(
      new RunInstancesCommand({
        LaunchTemplate: {
          LaunchTemplateId: templateIdToUse,
          Version: versionToUse,
        },
        MinCount: input.count,
        MaxCount: input.count,
        InstanceMarketOptions: {
          MarketType: 'spot',
          SpotOptions: {
            SpotInstanceType: 'one-time',
            InstanceInterruptionBehavior: 'terminate',
          },
        },
        InstanceInitiatedShutdownBehavior: 'terminate',
        TagSpecifications: [
          {
            ResourceType: 'instance',
            Tags: [
              { Key: 'Name', Value: `spotpulse-${input.label}` },
              { Key: MANAGED_TAG_KEY, Value: MANAGED_TAG_VALUE },
              { Key: TERMINATE_AT_TAG, Value: terminateIso },
              { Key: TIMER_MIN_TAG, Value: String(input.durationMinutes) },
              { Key: BATCH_LABEL_TAG, Value: input.label },
            ],
          },
        ],
      })
    );

    const launched = (runRes.Instances ?? []).map((inst) =>
      mapAwsInstance(inst, input.region)
    );
    this.db.upsertInstances(launched, operatorEmail ?? null);
    return launched;
  }

  public async extendInstance(
    instanceId: string,
    region: string,
    addMinutes: number
  ): Promise<SpotInstanceRecord | null> {
    if (this.mode === 'sandbox') {
      this.reconcileSandbox();
      const target = this.sandboxInstances.find(
        (i) => i.instanceId === instanceId && i.region === region
      );
      if (!target || (target.state !== 'running' && target.state !== 'pending')) {
        return null;
      }
      const baseMs = target.autoTerminateAt
        ? Math.max(Date.now(), Date.parse(target.autoTerminateAt))
        : Date.now();
      target.autoTerminateAt = new Date(baseMs + addMinutes * 60_000).toISOString();
      target.timerMinutes += addMinutes;
      const { readyAtMs: _r, plannedPublicIp: _p, ...record } = target;
      return { ...record };
    }

    const owned = await this.findOwnedAwsInstance(instanceId, region);
    if (!owned || (owned.state !== 'running' && owned.state !== 'pending')) {
      return null;
    }

    const baseMs = owned.autoTerminateAt
      ? Math.max(Date.now(), Date.parse(owned.autoTerminateAt))
      : Date.now();
    const nextIso = new Date(baseMs + addMinutes * 60_000).toISOString();
    const nextTimerMinutes = owned.timerMinutes + addMinutes;

    await this.getClient(region).send(
      new CreateTagsCommand({
        Resources: [instanceId],
        Tags: [
          { Key: TERMINATE_AT_TAG, Value: nextIso },
          { Key: TIMER_MIN_TAG, Value: String(nextTimerMinutes) },
        ],
      })
    );

    this.db.updateInstanceTimer(instanceId, nextIso, nextTimerMinutes);

    return {
      ...owned,
      autoTerminateAt: nextIso,
      timerMinutes: nextTimerMinutes,
    };
  }

  public async terminateInstance(
    instanceId: string,
    region: string
  ): Promise<boolean> {
    if (this.mode === 'sandbox') {
      this.reconcileSandbox();
      const target = this.sandboxInstances.find(
        (i) => i.instanceId === instanceId && i.region === region
      );
      if (!target || target.state === 'terminated') {
        return false;
      }
      target.state = 'terminated';
      target.publicIp = null;
      this.db.markInstanceState(instanceId, 'terminated', null);
      return true;
    }

    const owned = await this.findOwnedAwsInstance(instanceId, region);
    if (!owned) {
      return false;
    }

    await this.getClient(region).send(
      new TerminateInstancesCommand({
        InstanceIds: [instanceId],
      })
    );
    this.db.markInstanceState(instanceId, 'shutting-down', null);
    return true;
  }

  public async terminateAllActive(regionFilter = 'all'): Promise<number> {
    if (this.mode === 'sandbox') {
      this.reconcileSandbox();
      let count = 0;
      for (const inst of this.sandboxInstances) {
        if (
          (regionFilter === 'all' || inst.region === regionFilter) &&
          (inst.state === 'running' || inst.state === 'pending')
        ) {
          inst.state = 'terminated';
          inst.publicIp = null;
          this.db.markInstanceState(inst.instanceId, 'terminated', null);
          count += 1;
        }
      }
      return count;
    }

    const all = await this.listInstances(regionFilter);
    const byRegion = new Map<string, string[]>();
    for (const inst of all) {
      if (inst.state === 'running' || inst.state === 'pending') {
        const list = byRegion.get(inst.region) ?? [];
        list.push(inst.instanceId);
        byRegion.set(inst.region, list);
      }
    }

    let terminatedCount = 0;
    await Promise.all(
      Array.from(byRegion.entries()).map(async ([region, ids]) => {
        if (ids.length === 0) return;
        await this.getClient(region).send(
          new TerminateInstancesCommand({ InstanceIds: ids })
        );
        for (const id of ids) {
          this.db.markInstanceState(id, 'shutting-down', null);
        }
        terminatedCount += ids.length;
      })
    );
    return terminatedCount;
  }

  public async sweepExpiredInstances(): Promise<number> {
    if (this.mode === 'sandbox') {
      const beforeActive = this.sandboxInstances.filter(
        (i) => i.state === 'running' || i.state === 'pending'
      ).length;
      this.reconcileSandbox();
      const snapshot = this.sandboxInstances.map(
        ({ readyAtMs: _r, plannedPublicIp: _p, ...record }) => ({ ...record })
      );
      this.db.upsertInstances(snapshot);
      const afterActive = this.sandboxInstances.filter(
        (i) => i.state === 'running' || i.state === 'pending'
      ).length;
      return Math.max(0, beforeActive - afterActive);
    }

    const nowIso = new Date().toISOString();
    // Sync from AWS and also check SQLite timers so timers survive restarts
    const all = await this.listInstances('all');
    const now = Date.now();
    const expiredByRegion = new Map<string, Set<string>>();

    for (const inst of all) {
      if (
        (inst.state === 'running' || inst.state === 'pending') &&
        inst.autoTerminateAt &&
        Date.parse(inst.autoTerminateAt) <= now
      ) {
        const set = expiredByRegion.get(inst.region) ?? new Set<string>();
        set.add(inst.instanceId);
        expiredByRegion.set(inst.region, set);
      }
    }

    for (const row of this.db.listExpiredActiveInstances(nowIso)) {
      const set = expiredByRegion.get(row.region) ?? new Set<string>();
      set.add(row.instanceId);
      expiredByRegion.set(row.region, set);
    }

    let total = 0;
    await Promise.all(
      Array.from(expiredByRegion.entries()).map(async ([region, idSet]) => {
        const ids = Array.from(idSet);
        if (ids.length === 0) return;
        await this.getClient(region).send(
          new TerminateInstancesCommand({ InstanceIds: ids })
        );
        for (const id of ids) {
          this.db.markInstanceState(id, 'shutting-down', null);
        }
        total += ids.length;
      })
    );
    return total;
  }

  private async findOwnedAwsInstance(
    instanceId: string,
    region: string
  ): Promise<SpotInstanceRecord | null> {
    const res = await this.getClient(region).send(
      new DescribeInstancesCommand({
        InstanceIds: [instanceId],
        Filters: [
          {
            Name: `tag:${MANAGED_TAG_KEY}`,
            Values: [MANAGED_TAG_VALUE],
          },
        ],
      })
    );
    const inst = res.Reservations?.[0]?.Instances?.[0];
    return inst ? mapAwsInstance(inst, region) : null;
  }
}
