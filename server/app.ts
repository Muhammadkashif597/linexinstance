import crypto from 'node:crypto';
import dotenv from 'dotenv';
import express, { type Request, type Response } from 'express';
import {
  getAllowedOperatorEmails,
  getMissingClerkEnvVars,
  getPublicAppConfig,
  isClerkEnabled,
  requireAllowedOperator,
  type AuthedRequest,
} from './clerkAuth.js';
import { SpotDatabase } from './db.js';
import { SpotControllerService } from './ec2Service.js';
import { ServerJobQueue } from './jobQueue.js';
import {
  getRegionMetadata,
  isValidAwsRegion,
  isValidInstanceId,
  isValidLaunchTemplateId,
  SAFE_SSH_USER_REGEX,
  validateCustomTemplateInput,
  validateExtendMinutes,
  validateLaunchInput,
} from '../src/utils/spotFleet.js';
import type { ConnectFormatMode } from '../src/types/spot.js';

dotenv.config();

export const isVercelRuntime = process.env.VERCEL === '1';

export const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

export const db = new SpotDatabase();
export const controller = new SpotControllerService(db);
export const jobQueue = new ServerJobQueue(db);

let lastOpportunisticSweepMs = 0;

function triggerOpportunisticSweepIfNeeded(): void {
  if (!isVercelRuntime) return;
  const now = Date.now();
  if (now - lastOpportunisticSweepMs < 30_000) return;
  lastOpportunisticSweepMs = now;
  void controller.sweepExpiredInstances().catch(() => {
    // Non-fatal background sweep
  });
}

function verifyBearerCronSecret(req: Request): boolean {
  const configured = process.env.CRON_SECRET?.trim();
  if (!configured) return false;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const presented = authHeader.slice('Bearer '.length).trim();
  const expectedBuf = Buffer.from(configured, 'utf8');
  const presentedBuf = Buffer.from(presented, 'utf8');
  if (expectedBuf.length !== presentedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, presentedBuf);
}

export function mapSafeError(err: unknown): { status: number; message: string } {
  if (err && typeof err === 'object' && 'name' in err) {
    const awsErr = err as { name?: string; message?: string };
    switch (awsErr.name) {
      case 'UnauthorizedOperation':
      case 'AuthFailure':
      case 'InvalidClientTokenId':
      case 'SignatureDoesNotMatch':
        return {
          status: 403,
          message:
            'AWS credentials are invalid or missing EC2 multi-region IAM permissions.',
        };
      case 'InvalidLaunchTemplateName.NotFoundException':
      case 'InvalidLaunchTemplateId.NotFound':
        return {
          status: 404,
          message: 'Launch Template ID was not found in the selected AWS region.',
        };
      case 'InsufficientInstanceCapacity':
        return {
          status: 503,
          message:
            'This AWS region currently has insufficient Spot capacity for your instance type. Try another allowed region.',
        };
      case 'VcpuLimitExceeded':
      case 'InstanceLimitExceeded':
        return {
          status: 400,
          message: 'AWS Spot vCPU or instance quota exceeded in this region.',
        };
      default:
        break;
    }
  }
  if (err instanceof Error && err.message) {
    return { status: 400, message: err.message.slice(0, 180) };
  }
  return {
    status: 500,
    message:
      'Unable to complete EC2 request. Verify your Launch Template and IAM permissions.',
  };
}

// Public non-secret runtime config for Clerk frontend bootstrap
app.get('/api/config', (_req, res: Response) => {
  res.json(getPublicAppConfig());
});

// Cron endpoint for Vercel / external scheduled auto-termination sweeps (secured with CRON_SECRET)
app.get('/api/cron/sweep', async (req: Request, res: Response) => {
  if (!verifyBearerCronSecret(req)) {
    res.status(401).json({ error: 'Unauthorized cron request.' });
    return;
  }
  try {
    const terminatedCount = await controller.sweepExpiredInstances();
    res.json({
      ok: true,
      terminatedCount,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    const mapped = mapSafeError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// Protected routes (enforces Clerk JWT + ALLOWED_USER_EMAILS when CLERK_SECRET_KEY is configured)
app.get('/api/status', requireAllowedOperator, (req: AuthedRequest, res: Response) => {
  if (req.clerkUserId && req.operatorEmail) {
    db.touchOperatorSeen({
      clerkUserId: req.clerkUserId,
      email: req.operatorEmail,
      fullName: req.operatorFullName ?? null,
    });
  }

  res.json(
    controller.getStatus({
      authMode: isClerkEnabled() ? 'clerk' : 'preview',
      operatorEmail: req.operatorEmail ?? null,
      allowedEmailsCount: getAllowedOperatorEmails().length,
      missingClerkEnvVars: getMissingClerkEnvVars(),
    })
  );
});

app.post('/api/auth/recognize', requireAllowedOperator, (req: AuthedRequest, res: Response) => {
  const email = req.operatorEmail?.trim().toLowerCase() || null;
  const clerkUserId = req.clerkUserId?.trim() || null;

  if (!email || !clerkUserId) {
    const defaultPrefs = db.getOperatorPreferences('default-operator') ?? {
      mode: 'ip' as const,
      sshUser: 'ubuntu',
      port: 22,
      defaultRegion: controller.getSourceRegion(),
    };
    res.json({
      operator: null,
      isFirstLogin: false,
      preferences: defaultPrefs,
    });
    return;
  }

  const { operator, isFirstLogin } = db.recordOperatorLogin({
    clerkUserId,
    email,
    fullName: req.operatorFullName ?? null,
  });

  let preferences = db.getOperatorPreferences(email);
  if (!preferences) {
    preferences = {
      mode: 'ip',
      sshUser: 'ubuntu',
      port: 22,
      defaultRegion: controller.getSourceRegion(),
    };
    db.saveOperatorPreferences(email, preferences);
  }

  res.json({
    operator,
    isFirstLogin,
    preferences,
  });
});

app.get('/api/me', requireAllowedOperator, (req: AuthedRequest, res: Response) => {
  const email = req.operatorEmail?.trim().toLowerCase() || null;
  const clerkUserId = req.clerkUserId?.trim() || null;

  const operator =
    email && clerkUserId
      ? db.touchOperatorSeen({
          clerkUserId,
          email,
          fullName: req.operatorFullName ?? null,
        })
      : null;

  const key = email || 'default-operator';
  const preferences = db.getOperatorPreferences(key) ?? {
    mode: 'ip' as const,
    sshUser: 'ubuntu',
    port: 22,
    defaultRegion: controller.getSourceRegion(),
  };

  res.json({ operator, preferences });
});

app.get('/api/jobs', requireAllowedOperator, (_req: AuthedRequest, res: Response) => {
  res.json({
    jobs: jobQueue.listJobs(),
    hasRunning: jobQueue.hasRunningJobs(),
    serverTime: new Date().toISOString(),
  });
});

const VALID_CONNECT_MODES = new Set<ConnectFormatMode>(['ip', 'ssh', 'host_port', 'rdp']);

app.get('/api/preferences', requireAllowedOperator, (req: AuthedRequest, res: Response) => {
  const key = req.operatorEmail?.trim().toLowerCase() || 'default-operator';
  const stored = db.getOperatorPreferences(key);
  res.json({
    preferences: stored ?? {
      mode: 'ip',
      sshUser: 'ubuntu',
      port: 22,
      defaultRegion: controller.getSourceRegion(),
    },
  });
});

app.put('/api/preferences', requireAllowedOperator, (req: AuthedRequest, res: Response) => {
  const modeRaw = typeof req.body?.mode === 'string' ? req.body.mode.trim() : 'ip';
  if (!VALID_CONNECT_MODES.has(modeRaw as ConnectFormatMode)) {
    res.status(400).json({ error: 'Invalid connection copy format.' });
    return;
  }

  const sshUserRaw = typeof req.body?.sshUser === 'string' ? req.body.sshUser.trim() : 'ubuntu';
  if (!SAFE_SSH_USER_REGEX.test(sshUserRaw)) {
    res.status(400).json({ error: 'SSH username contains unsupported characters.' });
    return;
  }

  const portNum = Number(req.body?.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    res.status(400).json({ error: 'Port must be a whole number between 1 and 65535.' });
    return;
  }

  const regionRaw =
    typeof req.body?.defaultRegion === 'string' && req.body.defaultRegion.trim()
      ? req.body.defaultRegion.trim()
      : controller.getSourceRegion();
  if (!isValidAwsRegion(regionRaw)) {
    res.status(400).json({ error: 'Invalid default AWS region.' });
    return;
  }

  const key = req.operatorEmail?.trim().toLowerCase() || 'default-operator';
  const next = {
    mode: modeRaw as ConnectFormatMode,
    sshUser: sshUserRaw,
    port: portNum,
    defaultRegion: regionRaw,
  };
  db.saveOperatorPreferences(key, next);
  res.json({ preferences: next });
});

app.get('/api/regions', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  try {
    const forceRefresh = req.query.refresh === '1';
    const regions = await controller.listRegions(forceRefresh);
    res.json({ regions, serverTime: new Date().toISOString() });
  } catch (err) {
    const mapped = mapSafeError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// Auto-detect AWS Launch Templates + merge user-added custom templates for a region
app.get('/api/templates', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  const regionQuery =
    typeof req.query.region === 'string' && req.query.region.trim()
      ? req.query.region.trim()
      : controller.getSourceRegion();

  if (!isValidAwsRegion(regionQuery)) {
    res.status(400).json({ error: 'Invalid AWS region code.' });
    return;
  }

  try {
    const forceRefresh = req.query.refresh === '1';
    const templates = await controller.listTemplatesForRegion(regionQuery, forceRefresh);
    res.json({
      region: regionQuery,
      templates,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    const mapped = mapSafeError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// Add a custom Launch Template ID for a specific region (verified against AWS in live mode)
app.post('/api/templates', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  const validated = validateCustomTemplateInput({
    templateId: req.body?.templateId,
    region:
      typeof req.body?.region === 'string' && req.body.region.trim()
        ? req.body.region.trim()
        : controller.getSourceRegion(),
    label: req.body?.label,
    version: req.body?.version,
  });

  if (!validated.ok) {
    res.status(400).json({ error: validated.error });
    return;
  }

  try {
    const template = await controller.addCustomTemplate(
      validated.data,
      req.operatorEmail ?? null
    );
    const templates = await controller.listTemplatesForRegion(validated.data.region, true);
    res.status(201).json({
      template,
      templates,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    const mapped = mapSafeError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// Remove a user-added custom Launch Template ID
app.delete(
  '/api/templates/:templateId',
  requireAllowedOperator,
  async (req: AuthedRequest, res: Response) => {
    const templateId = req.params.templateId?.trim().toLowerCase() ?? '';
    if (!isValidLaunchTemplateId(templateId)) {
      res.status(400).json({ error: 'Invalid Launch Template ID format.' });
      return;
    }

    const regionQuery =
      typeof req.query.region === 'string' && req.query.region.trim()
        ? req.query.region.trim()
        : controller.getSourceRegion();

    if (!isValidAwsRegion(regionQuery)) {
      res.status(400).json({ error: 'Invalid AWS region code.' });
      return;
    }

    const deleted = controller.removeCustomTemplate(templateId, regionQuery);
    const templates = await controller.listTemplatesForRegion(regionQuery, false);
    res.json({
      ok: true,
      deleted,
      templates,
      serverTime: new Date().toISOString(),
    });
  }
);

// Copy selected (or default) Launch Template to one or all allowed regions
app.post('/api/regions/sync', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  let requestedRegions: string[] | undefined;
  if (req.body?.regions !== undefined) {
    if (!Array.isArray(req.body.regions) || req.body.regions.length > 40) {
      res
        .status(400)
        .json({ error: 'Regions list must be an array of valid AWS region codes.' });
      return;
    }
    const cleaned: string[] = [];
    for (const item of req.body.regions) {
      if (typeof item !== 'string' || !isValidAwsRegion(item)) {
        res
          .status(400)
          .json({ error: `Invalid AWS region code: ${String(item).slice(0, 24)}` });
        return;
      }
      cleaned.push(item.trim());
    }
    requestedRegions = cleaned;
  }

  let sourceTemplateId: string | undefined;
  if (
    typeof req.body?.sourceTemplateId === 'string' &&
    req.body.sourceTemplateId.trim().length > 0
  ) {
    const cleanTpl = req.body.sourceTemplateId.trim().toLowerCase();
    if (!isValidLaunchTemplateId(cleanTpl)) {
      res.status(400).json({
        error: 'Source Launch Template ID must look like lt-0123456789abcdef0.',
      });
      return;
    }
    sourceTemplateId = cleanTpl;
  }

  let sourceRegion: string | undefined;
  if (
    typeof req.body?.sourceRegion === 'string' &&
    req.body.sourceRegion.trim().length > 0
  ) {
    const cleanSrc = req.body.sourceRegion.trim();
    if (!isValidAwsRegion(cleanSrc)) {
      res.status(400).json({ error: 'Invalid source AWS region code.' });
      return;
    }
    sourceRegion = cleanSrc;
  }

  const tplTag = sourceTemplateId ? ` (${sourceTemplateId})` : '';
  const targetSummary =
    requestedRegions && requestedRegions.length === 1
      ? `Copy template${tplTag} to ${getRegionMetadata(requestedRegions[0]).displayName} (${requestedRegions[0]})`
      : `Copy Launch Template${tplTag} to all allowed regions`;

  const { job, promise } = jobQueue.dispatch(
    {
      kind: 'sync_regions',
      summary: targetSummary,
      region: requestedRegions?.length === 1 ? requestedRegions[0] : 'global',
    },
    async () => {
      const outcomes = await controller.syncTemplateToRegions(
        requestedRegions,
        sourceTemplateId,
        sourceRegion
      );
      const okCount = outcomes.filter(
        (o) => o.status === 'synced' || o.status === 'source'
      ).length;
      const errCount = outcomes.filter((o) => o.status === 'error').length;
      return {
        detail:
          errCount > 0
            ? `Synced ${okCount} regions (${errCount} failed).`
            : `Synced ${okCount} regions successfully.`,
        result: outcomes,
      };
    }
  );

  // On Vercel serverless, wait for completion before sending response (containers freeze after response).
  if (isVercelRuntime) {
    try {
      const outcomes = await promise;
      const regions = await controller.listRegions(false);
      res.json({
        queued: false,
        job: jobQueue.listJobs().find((j) => j.id === job.id) ?? job,
        outcomes,
        regions,
        serverTime: new Date().toISOString(),
      });
    } catch (err) {
      const mapped = mapSafeError(err);
      res.status(mapped.status).json({ error: mapped.message, job });
    }
    return;
  }

  // On long-lived Node server, return quickly if done or 202 Accepted while continuing in background.
  const quickOutcome = await Promise.race([
    promise.then((outcomes) => ({ done: true as const, outcomes })),
    new Promise<{ done: false }>((resolve) =>
      setTimeout(() => resolve({ done: false }), 1500)
    ),
  ]).catch((err) => ({ done: true as const, error: err }));

  if ('error' in quickOutcome) {
    const mapped = mapSafeError(quickOutcome.error);
    res.status(mapped.status).json({ error: mapped.message, job });
    return;
  }

  if (quickOutcome.done) {
    const regions = await controller.listRegions(false);
    res.json({
      queued: false,
      job: jobQueue.listJobs().find((j) => j.id === job.id) ?? job,
      outcomes: quickOutcome.outcomes,
      regions,
      serverTime: new Date().toISOString(),
    });
    return;
  }

  res.status(202).json({
    queued: true,
    job,
    message:
      'Template replication is running in the background on the server — safe to close this tab.',
    serverTime: new Date().toISOString(),
  });
});

app.get('/api/instances', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  const regionQuery =
    typeof req.query.region === 'string' && req.query.region.trim()
      ? req.query.region.trim()
      : 'all';

  if (regionQuery !== 'all' && !isValidAwsRegion(regionQuery)) {
    res.status(400).json({ error: 'Invalid AWS region filter.' });
    return;
  }

  triggerOpportunisticSweepIfNeeded();

  try {
    const instances = await controller.listInstances(regionQuery);
    res.json({ instances, serverTime: new Date().toISOString() });
  } catch (err) {
    const mapped = mapSafeError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

// Launch Spot instances using the selected Launch Template ID and region
app.post('/api/instances/launch', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  const validated = validateLaunchInput(
    {
      region: req.body?.region,
      count: req.body?.count,
      durationMinutes: req.body?.durationMinutes,
      label: req.body?.label,
      templateId: req.body?.templateId,
      templateSourceRegion: req.body?.templateSourceRegion,
    },
    controller.getMaxInstancesPerLaunch(),
    controller.getSourceRegion()
  );

  if (!validated.ok) {
    res.status(400).json({ error: validated.error });
    return;
  }

  const city = getRegionMetadata(validated.data.region).displayName;
  const { job, promise } = jobQueue.dispatch(
    {
      kind: 'launch',
      summary: `Launch ${validated.data.count} Spot in ${city} (${validated.data.durationMinutes}m)`,
      region: validated.data.region,
    },
    async () => {
      const launched = await controller.launchInstances(
        validated.data,
        req.operatorEmail ?? null
      );
      return {
        detail: `Launched ${launched.length} instance(s) in ${validated.data.region}.`,
        result: launched,
      };
    }
  );

  try {
    const launched = await promise;
    res.status(201).json({
      launched,
      job: jobQueue.listJobs().find((j) => j.id === job.id) ?? job,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    const mapped = mapSafeError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

app.post('/api/instances/:id/extend', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  const instanceId = req.params.id;
  if (!isValidInstanceId(instanceId)) {
    res.status(400).json({ error: 'Invalid EC2 instance ID format.' });
    return;
  }

  const region =
    typeof req.body?.region === 'string' && isValidAwsRegion(req.body.region)
      ? req.body.region.trim()
      : controller.getSourceRegion();

  const minutesCheck = validateExtendMinutes(req.body?.addMinutes);
  if (!minutesCheck.ok) {
    res.status(400).json({ error: minutesCheck.error });
    return;
  }

  const { promise } = jobQueue.dispatch(
    {
      kind: 'extend',
      summary: `Extend ${instanceId} by +${minutesCheck.data}m`,
      region,
    },
    async () => {
      const updated = await controller.extendInstance(
        instanceId,
        region,
        minutesCheck.data
      );
      if (!updated) throw new Error('Active managed instance not found.');
      return {
        detail: `Extended timer by +${minutesCheck.data} minutes.`,
        result: updated,
      };
    }
  );

  try {
    const updated = await promise;
    res.json({ instance: updated, serverTime: new Date().toISOString() });
  } catch (err) {
    const mapped = mapSafeError(err);
    const status = mapped.message.includes('not found') ? 404 : mapped.status;
    res.status(status).json({ error: mapped.message });
  }
});

app.post('/api/instances/:id/terminate', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  const instanceId = req.params.id;
  if (!isValidInstanceId(instanceId)) {
    res.status(400).json({ error: 'Invalid EC2 instance ID format.' });
    return;
  }

  const region =
    typeof req.body?.region === 'string' && isValidAwsRegion(req.body.region)
      ? req.body.region.trim()
      : controller.getSourceRegion();

  const { promise } = jobQueue.dispatch(
    {
      kind: 'terminate',
      summary: `Terminate ${instanceId} (${region})`,
      region,
    },
    async () => {
      const terminated = await controller.terminateInstance(instanceId, region);
      if (!terminated) throw new Error('Active managed instance not found.');
      return {
        detail: `Terminated ${instanceId}.`,
        result: true,
      };
    }
  );

  try {
    await promise;
    res.json({ ok: true, instanceId, region });
  } catch (err) {
    const mapped = mapSafeError(err);
    const status = mapped.message.includes('not found') ? 404 : mapped.status;
    res.status(status).json({ error: mapped.message });
  }
});

app.post('/api/instances/terminate-all', requireAllowedOperator, async (req: AuthedRequest, res: Response) => {
  const regionFilter =
    typeof req.body?.region === 'string' && req.body.region.trim()
      ? req.body.region.trim()
      : 'all';

  if (regionFilter !== 'all' && !isValidAwsRegion(regionFilter)) {
    res.status(400).json({ error: 'Invalid AWS region code.' });
    return;
  }

  const { promise } = jobQueue.dispatch(
    {
      kind: 'terminate_all',
      summary:
        regionFilter === 'all'
          ? 'Terminate all active instances globally'
          : `Terminate all active instances in ${regionFilter}`,
      region: regionFilter,
    },
    async () => {
      const terminatedCount = await controller.terminateAllActive(regionFilter);
      return {
        detail: `Terminated ${terminatedCount} active instance(s).`,
        result: terminatedCount,
      };
    }
  );

  try {
    const terminatedCount = await promise;
    res.json({ ok: true, terminatedCount, region: regionFilter });
  } catch (err) {
    const mapped = mapSafeError(err);
    res.status(mapped.status).json({ error: mapped.message });
  }
});

export default app;
