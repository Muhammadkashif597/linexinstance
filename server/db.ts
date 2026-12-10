import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BackgroundJob,
  ConnectFormatMode,
  ConnectPreferences,
  InstanceState,
  JobKind,
  JobStatus,
  OperatorProfile,
  RegionOptInStatus,
  SpotInstanceRecord,
  TemplateSyncState,
} from '../src/types/spot';

export interface StoredRegionSync {
  regionCode: string;
  optInStatus: RegionOptInStatus;
  templateSyncState: TemplateSyncState;
  templateId: string | null;
  syncedAmiId: string | null;
  lastSyncedAt: string | null;
  syncError: string | null;
}

export interface StoredOperatorPreferences extends ConnectPreferences {
  defaultRegion: string;
}

export interface StoredCustomTemplate {
  templateId: string;
  region: string;
  label: string;
  version: string;
  addedByEmail: string | null;
  createdAt: string;
}

export interface StoredTemplateRegionSync {
  sourceTemplateId: string;
  sourceRegion: string;
  targetRegion: string;
  replicatedTemplateId: string | null;
  syncedAmiId: string | null;
  status: TemplateSyncState;
  syncError: string | null;
  lastSyncedAt: string | null;
}

export class SpotDatabase {
  private readonly db: DatabaseSync;
  public readonly filePath: string;

  constructor(dbPath?: string) {
    const envPath = process.env.SPOTPULSE_DB_PATH?.trim();
    const defaultPath =
      envPath ||
      (process.env.VERCEL === '1'
        ? '/tmp/spotpulse.db'
        : path.resolve(process.cwd(), 'data', 'spotpulse.db'));
    const resolvedPath = dbPath ?? defaultPath;
    this.filePath = resolvedPath;

    if (resolvedPath !== ':memory:') {
      const dir = path.dirname(resolvedPath);
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(resolvedPath);
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
      `);
    } catch {
      this.db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
      `);
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS spot_instances (
        instance_id TEXT PRIMARY KEY,
        region TEXT NOT NULL,
        state TEXT NOT NULL,
        public_ip TEXT,
        private_ip TEXT,
        availability_zone TEXT NOT NULL,
        instance_type TEXT NOT NULL,
        launch_time TEXT NOT NULL,
        auto_terminate_at TEXT,
        timer_minutes INTEGER NOT NULL DEFAULT 30,
        label TEXT NOT NULL DEFAULT 'spot-batch',
        launched_by_email TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_spot_instances_region_state
        ON spot_instances (region, state);

      CREATE INDEX IF NOT EXISTS idx_spot_instances_launch_time
        ON spot_instances (launch_time DESC);

      CREATE TABLE IF NOT EXISTS region_sync_cache (
        region_code TEXT PRIMARY KEY,
        opt_in_status TEXT NOT NULL,
        template_sync_state TEXT NOT NULL,
        template_id TEXT,
        synced_ami_id TEXT,
        last_synced_at TEXT,
        sync_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        region TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_background_jobs_started
        ON background_jobs (started_at DESC);

      CREATE TABLE IF NOT EXISTS operator_preferences (
        operator_email TEXT PRIMARY KEY,
        connect_mode TEXT NOT NULL DEFAULT 'ip',
        ssh_user TEXT NOT NULL DEFAULT 'ubuntu',
        port INTEGER NOT NULL DEFAULT 22,
        default_region TEXT NOT NULL DEFAULT 'ap-south-1',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS operators (
        clerk_user_id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT,
        first_login_at TEXT NOT NULL,
        last_login_at TEXT NOT NULL,
        login_count INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_operators_email
        ON operators (email);

      CREATE TABLE IF NOT EXISTS saved_templates (
        template_id TEXT NOT NULL,
        region TEXT NOT NULL,
        label TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '$Latest',
        added_by_email TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (template_id, region)
      );

      CREATE INDEX IF NOT EXISTS idx_saved_templates_region
        ON saved_templates (region);

      CREATE TABLE IF NOT EXISTS template_region_syncs (
        source_template_id TEXT NOT NULL,
        source_region TEXT NOT NULL,
        target_region TEXT NOT NULL,
        replicated_template_id TEXT,
        synced_ami_id TEXT,
        status TEXT NOT NULL,
        sync_error TEXT,
        last_synced_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source_template_id, target_region)
      );
    `);

    // Recover any jobs left in "running" state from a prior process restart
    this.db
      .prepare(
        `UPDATE background_jobs
         SET status = 'failed',
             detail = COALESCE(detail, 'Interrupted by server restart.'),
             completed_at = ?
         WHERE status = 'running'`
      )
      .run(new Date().toISOString());
  }

  public close(): void {
    this.db.close();
  }

  // --- Spot Instances ---

  public upsertInstance(
    record: SpotInstanceRecord,
    launchedByEmail?: string | null
  ): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO spot_instances (
          instance_id, region, state, public_ip, private_ip,
          availability_zone, instance_type, launch_time,
          auto_terminate_at, timer_minutes, label, launched_by_email, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(instance_id) DO UPDATE SET
          region = excluded.region,
          state = excluded.state,
          public_ip = excluded.public_ip,
          private_ip = COALESCE(excluded.private_ip, spot_instances.private_ip),
          availability_zone = excluded.availability_zone,
          instance_type = excluded.instance_type,
          launch_time = excluded.launch_time,
          auto_terminate_at = COALESCE(excluded.auto_terminate_at, spot_instances.auto_terminate_at),
          timer_minutes = excluded.timer_minutes,
          label = excluded.label,
          launched_by_email = COALESCE(spot_instances.launched_by_email, excluded.launched_by_email),
          updated_at = excluded.updated_at`
      )
      .run(
        record.instanceId,
        record.region,
        record.state,
        record.publicIp,
        record.privateIp,
        record.availabilityZone,
        record.instanceType,
        record.launchTime,
        record.autoTerminateAt,
        record.timerMinutes,
        record.label,
        launchedByEmail ?? null,
        nowIso
      );
  }

  public upsertInstances(
    records: SpotInstanceRecord[],
    launchedByEmail?: string | null
  ): void {
    this.db.exec('BEGIN');
    try {
      for (const record of records) {
        this.upsertInstance(record, launchedByEmail);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Reconciles a region's live AWS EC2 describe results with the local SQLite database:
   * upserts all live records and marks previously active rows missing from AWS as terminated.
   */
  public syncRegionInstances(
    region: string,
    liveRecords: SpotInstanceRecord[]
  ): void {
    const nowIso = new Date().toISOString();
    const liveIdSet = new Set(liveRecords.map((r) => r.instanceId));

    this.db.exec('BEGIN');
    try {
      for (const rec of liveRecords) {
        this.upsertInstance(rec);
      }

      const activeRows = this.db
        .prepare(
          `SELECT instance_id FROM spot_instances
           WHERE region = ? AND state IN ('pending', 'running', 'shutting-down', 'stopping')`
        )
        .all(region) as Array<{ instance_id: string }>;

      const markTerminated = this.db.prepare(
        `UPDATE spot_instances
         SET state = 'terminated', public_ip = NULL, updated_at = ?
         WHERE instance_id = ?`
      );

      for (const row of activeRows) {
        if (!liveIdSet.has(row.instance_id)) {
          markTerminated.run(nowIso, row.instance_id);
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public updateInstanceTimer(
    instanceId: string,
    autoTerminateAt: string,
    timerMinutes: number
  ): void {
    this.db
      .prepare(
        `UPDATE spot_instances
         SET auto_terminate_at = ?, timer_minutes = ?, updated_at = ?
         WHERE instance_id = ?`
      )
      .run(autoTerminateAt, timerMinutes, new Date().toISOString(), instanceId);
  }

  public markInstanceState(
    instanceId: string,
    state: InstanceState,
    publicIp: string | null = null
  ): void {
    this.db
      .prepare(
        `UPDATE spot_instances
         SET state = ?, public_ip = ?, updated_at = ?
         WHERE instance_id = ?`
      )
      .run(state, publicIp, new Date().toISOString(), instanceId);
  }

  public listInstances(regionFilter = 'all', limit = 200): SpotInstanceRecord[] {
    const rows = (
      regionFilter === 'all'
        ? this.db
            .prepare(
              `SELECT instance_id, region, state, public_ip, private_ip,
                      availability_zone, instance_type, launch_time,
                      auto_terminate_at, timer_minutes, label
               FROM spot_instances
               ORDER BY launch_time DESC
               LIMIT ?`
            )
            .all(limit)
        : this.db
            .prepare(
              `SELECT instance_id, region, state, public_ip, private_ip,
                      availability_zone, instance_type, launch_time,
                      auto_terminate_at, timer_minutes, label
               FROM spot_instances
               WHERE region = ?
               ORDER BY launch_time DESC
               LIMIT ?`
            )
            .all(regionFilter, limit)
    ) as Array<{
      instance_id: string;
      region: string;
      state: string;
      public_ip: string | null;
      private_ip: string | null;
      availability_zone: string;
      instance_type: string;
      launch_time: string;
      auto_terminate_at: string | null;
      timer_minutes: number;
      label: string;
    }>;

    return rows.map((r) => ({
      instanceId: r.instance_id,
      region: r.region,
      state: r.state as InstanceState,
      publicIp: r.public_ip,
      privateIp: r.private_ip,
      availabilityZone: r.availability_zone,
      instanceType: r.instance_type,
      launchTime: r.launch_time,
      autoTerminateAt: r.auto_terminate_at,
      timerMinutes: r.timer_minutes,
      label: r.label,
    }));
  }

  public listExpiredActiveInstances(nowIso: string): Array<{ instanceId: string; region: string }> {
    const rows = this.db
      .prepare(
        `SELECT instance_id, region FROM spot_instances
         WHERE state IN ('pending', 'running')
           AND auto_terminate_at IS NOT NULL
           AND auto_terminate_at <= ?`
      )
      .all(nowIso) as Array<{ instance_id: string; region: string }>;

    return rows.map((r) => ({ instanceId: r.instance_id, region: r.region }));
  }

  // --- Region Sync Cache ---

  public upsertRegionSync(entry: StoredRegionSync): void {
    this.db
      .prepare(
        `INSERT INTO region_sync_cache (
          region_code, opt_in_status, template_sync_state, template_id,
          synced_ami_id, last_synced_at, sync_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(region_code) DO UPDATE SET
          opt_in_status = excluded.opt_in_status,
          template_sync_state = excluded.template_sync_state,
          template_id = COALESCE(excluded.template_id, region_sync_cache.template_id),
          synced_ami_id = COALESCE(excluded.synced_ami_id, region_sync_cache.synced_ami_id),
          last_synced_at = COALESCE(excluded.last_synced_at, region_sync_cache.last_synced_at),
          sync_error = excluded.sync_error,
          updated_at = excluded.updated_at`
      )
      .run(
        entry.regionCode,
        entry.optInStatus,
        entry.templateSyncState,
        entry.templateId,
        entry.syncedAmiId,
        entry.lastSyncedAt,
        entry.syncError,
        new Date().toISOString()
      );
  }

  public listRegionSyncs(): StoredRegionSync[] {
    const rows = this.db
      .prepare(
        `SELECT region_code, opt_in_status, template_sync_state, template_id,
                synced_ami_id, last_synced_at, sync_error
         FROM region_sync_cache`
      )
      .all() as Array<{
      region_code: string;
      opt_in_status: string;
      template_sync_state: string;
      template_id: string | null;
      synced_ami_id: string | null;
      last_synced_at: string | null;
      sync_error: string | null;
    }>;

    return rows.map((r) => ({
      regionCode: r.region_code,
      optInStatus: r.opt_in_status as RegionOptInStatus,
      templateSyncState: r.template_sync_state as TemplateSyncState,
      templateId: r.template_id,
      syncedAmiId: r.synced_ami_id,
      lastSyncedAt: r.last_synced_at,
      syncError: r.sync_error,
    }));
  }

  // --- Background Jobs ---

  public insertJob(job: BackgroundJob): void {
    this.db
      .prepare(
        `INSERT INTO background_jobs (
          id, kind, summary, region, status, detail, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        job.id,
        job.kind,
        job.summary,
        job.region,
        job.status,
        job.detail,
        job.startedAt,
        job.completedAt
      );

    // Keep table compact (retain latest 100 jobs)
    this.db
      .prepare(
        `DELETE FROM background_jobs
         WHERE id NOT IN (
           SELECT id FROM background_jobs ORDER BY started_at DESC LIMIT 100
         )`
      )
      .run();
  }

  public updateJob(
    id: string,
    status: JobStatus,
    detail: string | null,
    completedAt: string | null
  ): void {
    this.db
      .prepare(
        `UPDATE background_jobs
         SET status = ?, detail = ?, completed_at = ?
         WHERE id = ?`
      )
      .run(status, detail, completedAt, id);
  }

  public listJobs(limit = 25): BackgroundJob[] {
    const rows = this.db
      .prepare(
        `SELECT id, kind, summary, region, status, detail, started_at, completed_at
         FROM background_jobs
         ORDER BY started_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      kind: string;
      summary: string;
      region: string;
      status: string;
      detail: string | null;
      started_at: string;
      completed_at: string | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      kind: r.kind as JobKind,
      summary: r.summary,
      region: r.region,
      status: r.status as JobStatus,
      detail: r.detail,
      startedAt: r.started_at,
      completedAt: r.completed_at,
    }));
  }

  public hasRunningJobs(): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS found FROM background_jobs WHERE status = 'running' LIMIT 1`)
      .get() as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  // --- Operator Preferences ---

  public getOperatorPreferences(email: string): StoredOperatorPreferences | null {
    const row = this.db
      .prepare(
        `SELECT connect_mode, ssh_user, port, default_region
         FROM operator_preferences
         WHERE operator_email = ?`
      )
      .get(email.toLowerCase()) as
      | {
          connect_mode: string;
          ssh_user: string;
          port: number;
          default_region: string;
        }
      | undefined;

    if (!row) return null;
    return {
      mode: row.connect_mode as ConnectFormatMode,
      sshUser: row.ssh_user,
      port: row.port,
      defaultRegion: row.default_region,
    };
  }

  public saveOperatorPreferences(
    email: string,
    prefs: StoredOperatorPreferences
  ): void {
    this.db
      .prepare(
        `INSERT INTO operator_preferences (
          operator_email, connect_mode, ssh_user, port, default_region, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(operator_email) DO UPDATE SET
          connect_mode = excluded.connect_mode,
          ssh_user = excluded.ssh_user,
          port = excluded.port,
          default_region = excluded.default_region,
          updated_at = excluded.updated_at`
      )
      .run(
        email.toLowerCase(),
        prefs.mode,
        prefs.sshUser,
        prefs.port,
        prefs.defaultRegion,
        new Date().toISOString()
      );
  }

  // --- Recognized Operators (Users) ---

  private mapOperatorRow(row: {
    clerk_user_id: string;
    email: string;
    full_name: string | null;
    first_login_at: string;
    last_login_at: string;
    login_count: number;
  }): OperatorProfile {
    return {
      clerkUserId: row.clerk_user_id,
      email: row.email,
      fullName: row.full_name,
      firstLoginAt: row.first_login_at,
      lastLoginAt: row.last_login_at,
      loginCount: row.login_count,
    };
  }

  public getOperatorByClerkId(clerkUserId: string): OperatorProfile | null {
    const row = this.db
      .prepare(
        `SELECT clerk_user_id, email, full_name, first_login_at, last_login_at, login_count
         FROM operators
         WHERE clerk_user_id = ?`
      )
      .get(clerkUserId) as
      | {
          clerk_user_id: string;
          email: string;
          full_name: string | null;
          first_login_at: string;
          last_login_at: string;
          login_count: number;
        }
      | undefined;
    return row ? this.mapOperatorRow(row) : null;
  }

  public getOperatorByEmail(email: string): OperatorProfile | null {
    const row = this.db
      .prepare(
        `SELECT clerk_user_id, email, full_name, first_login_at, last_login_at, login_count
         FROM operators
         WHERE email = ?`
      )
      .get(email.trim().toLowerCase()) as
      | {
          clerk_user_id: string;
          email: string;
          full_name: string | null;
          first_login_at: string;
          last_login_at: string;
          login_count: number;
        }
      | undefined;
    return row ? this.mapOperatorRow(row) : null;
  }

  /**
   * Recognizes an authenticated operator on sign-in and persists or updates their record in SQLite.
   */
  public recordOperatorLogin(input: {
    clerkUserId: string;
    email: string;
    fullName?: string | null;
  }): { operator: OperatorProfile; isFirstLogin: boolean } {
    const normalizedEmail = input.email.trim().toLowerCase();
    const cleanName = input.fullName?.trim() || null;
    const nowIso = new Date().toISOString();

    const existing =
      this.getOperatorByClerkId(input.clerkUserId) ??
      this.getOperatorByEmail(normalizedEmail);

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO operators (
            clerk_user_id, email, full_name, first_login_at, last_login_at, login_count
          ) VALUES (?, ?, ?, ?, ?, 1)`
        )
        .run(input.clerkUserId, normalizedEmail, cleanName, nowIso, nowIso);

      return {
        operator: {
          clerkUserId: input.clerkUserId,
          email: normalizedEmail,
          fullName: cleanName,
          firstLoginAt: nowIso,
          lastLoginAt: nowIso,
          loginCount: 1,
        },
        isFirstLogin: true,
      };
    }

    const nextCount = existing.loginCount + 1;
    const nextName = cleanName ?? existing.fullName;

    this.db
      .prepare(
        `UPDATE operators
         SET clerk_user_id = ?,
             email = ?,
             full_name = ?,
             last_login_at = ?,
             login_count = ?
         WHERE clerk_user_id = ?`
      )
      .run(
        input.clerkUserId,
        normalizedEmail,
        nextName,
        nowIso,
        nextCount,
        existing.clerkUserId
      );

    return {
      operator: {
        clerkUserId: input.clerkUserId,
        email: normalizedEmail,
        fullName: nextName,
        firstLoginAt: existing.firstLoginAt,
        lastLoginAt: nowIso,
        loginCount: nextCount,
      },
      isFirstLogin: false,
    };
  }

  /**
   * Ensures an authenticated operator exists in SQLite without incrementing login_count on routine polls.
   */
  public touchOperatorSeen(input: {
    clerkUserId: string;
    email: string;
    fullName?: string | null;
  }): OperatorProfile {
    const normalizedEmail = input.email.trim().toLowerCase();
    const existing =
      this.getOperatorByClerkId(input.clerkUserId) ??
      this.getOperatorByEmail(normalizedEmail);

    if (!existing) {
      return this.recordOperatorLogin(input).operator;
    }

    const nowIso = new Date().toISOString();
    const nextName = input.fullName?.trim() || existing.fullName;
    this.db
      .prepare(
        `UPDATE operators
         SET clerk_user_id = ?, email = ?, full_name = ?, last_login_at = ?
         WHERE clerk_user_id = ?`
      )
      .run(input.clerkUserId, normalizedEmail, nextName, nowIso, existing.clerkUserId);

    return {
      ...existing,
      clerkUserId: input.clerkUserId,
      email: normalizedEmail,
      fullName: nextName,
      lastLoginAt: nowIso,
    };
  }

  public listOperators(): OperatorProfile[] {
    const rows = this.db
      .prepare(
        `SELECT clerk_user_id, email, full_name, first_login_at, last_login_at, login_count
         FROM operators
         ORDER BY last_login_at DESC`
      )
      .all() as Array<{
      clerk_user_id: string;
      email: string;
      full_name: string | null;
      first_login_at: string;
      last_login_at: string;
      login_count: number;
    }>;

    return rows.map((r) => this.mapOperatorRow(r));
  }

  // --- Saved Custom Launch Templates ---

  public saveCustomTemplate(input: {
    templateId: string;
    region: string;
    label: string;
    version: string;
    addedByEmail?: string | null;
  }): StoredCustomTemplate {
    const nowIso = new Date().toISOString();
    const cleanId = input.templateId.trim().toLowerCase();
    const cleanRegion = input.region.trim();
    const cleanLabel = input.label.trim() || cleanId;
    const cleanVersion = input.version.trim() || '$Latest';
    const cleanEmail = input.addedByEmail?.trim().toLowerCase() || null;

    this.db
      .prepare(
        `INSERT INTO saved_templates (
          template_id, region, label, version, added_by_email, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(template_id, region) DO UPDATE SET
          label = excluded.label,
          version = excluded.version,
          added_by_email = COALESCE(excluded.added_by_email, saved_templates.added_by_email)`
      )
      .run(cleanId, cleanRegion, cleanLabel, cleanVersion, cleanEmail, nowIso);

    return {
      templateId: cleanId,
      region: cleanRegion,
      label: cleanLabel,
      version: cleanVersion,
      addedByEmail: cleanEmail,
      createdAt: nowIso,
    };
  }

  public deleteCustomTemplate(templateId: string, region: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM saved_templates WHERE template_id = ? AND region = ?`
      )
      .run(templateId.trim().toLowerCase(), region.trim());
    return Number(result.changes ?? 0) > 0;
  }

  public listCustomTemplates(region?: string): StoredCustomTemplate[] {
    const rows = (
      region
        ? this.db
            .prepare(
              `SELECT template_id, region, label, version, added_by_email, created_at
               FROM saved_templates
               WHERE region = ?
               ORDER BY created_at DESC`
            )
            .all(region.trim())
        : this.db
            .prepare(
              `SELECT template_id, region, label, version, added_by_email, created_at
               FROM saved_templates
               ORDER BY created_at DESC`
            )
            .all()
    ) as Array<{
      template_id: string;
      region: string;
      label: string;
      version: string;
      added_by_email: string | null;
      created_at: string;
    }>;

    return rows.map((r) => ({
      templateId: r.template_id,
      region: r.region,
      label: r.label,
      version: r.version,
      addedByEmail: r.added_by_email,
      createdAt: r.created_at,
    }));
  }

  // --- Per-Template Multi-Region Sync Map ---

  public upsertTemplateRegionSync(entry: StoredTemplateRegionSync): void {
    this.db
      .prepare(
        `INSERT INTO template_region_syncs (
          source_template_id, source_region, target_region,
          replicated_template_id, synced_ami_id, status, sync_error, last_synced_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_template_id, target_region) DO UPDATE SET
          source_region = excluded.source_region,
          replicated_template_id = COALESCE(excluded.replicated_template_id, template_region_syncs.replicated_template_id),
          synced_ami_id = COALESCE(excluded.synced_ami_id, template_region_syncs.synced_ami_id),
          status = excluded.status,
          sync_error = excluded.sync_error,
          last_synced_at = COALESCE(excluded.last_synced_at, template_region_syncs.last_synced_at),
          updated_at = excluded.updated_at`
      )
      .run(
        entry.sourceTemplateId.trim().toLowerCase(),
        entry.sourceRegion.trim(),
        entry.targetRegion.trim(),
        entry.replicatedTemplateId,
        entry.syncedAmiId,
        entry.status,
        entry.syncError,
        entry.lastSyncedAt,
        new Date().toISOString()
      );
  }

  public listTemplateRegionSyncs(sourceTemplateId?: string): StoredTemplateRegionSync[] {
    const rows = (
      sourceTemplateId
        ? this.db
            .prepare(
              `SELECT source_template_id, source_region, target_region,
                      replicated_template_id, synced_ami_id, status, sync_error, last_synced_at
               FROM template_region_syncs
               WHERE source_template_id = ?`
            )
            .all(sourceTemplateId.trim().toLowerCase())
        : this.db
            .prepare(
              `SELECT source_template_id, source_region, target_region,
                      replicated_template_id, synced_ami_id, status, sync_error, last_synced_at
               FROM template_region_syncs`
            )
            .all()
    ) as Array<{
      source_template_id: string;
      source_region: string;
      target_region: string;
      replicated_template_id: string | null;
      synced_ami_id: string | null;
      status: string;
      sync_error: string | null;
      last_synced_at: string | null;
    }>;

    return rows.map((r) => ({
      sourceTemplateId: r.source_template_id,
      sourceRegion: r.source_region,
      targetRegion: r.target_region,
      replicatedTemplateId: r.replicated_template_id,
      syncedAmiId: r.synced_ami_id,
      status: r.status as TemplateSyncState,
      syncError: r.sync_error,
      lastSyncedAt: r.last_synced_at,
    }));
  }
}
