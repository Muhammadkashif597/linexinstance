import crypto from 'node:crypto';
import type { BackgroundJob, JobKind } from '../src/types/spot.js';
import type { SpotDatabase } from './db.js';

export class ServerJobQueue {
  private readonly db: SpotDatabase;

  constructor(db: SpotDatabase) {
    this.db = db;
  }

  public listJobs(): BackgroundJob[] {
    return this.db.listJobs(25);
  }

  public hasRunningJobs(): boolean {
    return this.db.hasRunningJobs();
  }

  /**
   * Dispatches a detached server-side job persisted in SQLite that runs to
   * completion even if the caller closes their browser tab immediately.
   */
  public dispatch<T>(
    meta: { kind: JobKind; summary: string; region: string },
    work: () => Promise<{ detail: string; result: T }>
  ): { job: BackgroundJob; promise: Promise<T> } {
    const job: BackgroundJob = {
      id: `job-${crypto.randomBytes(4).toString('hex')}`,
      kind: meta.kind,
      summary: meta.summary,
      region: meta.region,
      status: 'running',
      detail: 'Running on server...',
      startedAt: new Date().toISOString(),
      completedAt: null,
    };

    this.db.insertJob(job);

    const promise = (async () => {
      try {
        const { detail, result } = await work();
        const completedAt = new Date().toISOString();
        this.db.updateJob(job.id, 'completed', detail, completedAt);
        return result;
      } catch (err) {
        const detail =
          err instanceof Error ? err.message.slice(0, 160) : 'Background action failed.';
        this.db.updateJob(job.id, 'failed', detail, new Date().toISOString());
        throw err;
      }
    })();

    promise.catch(() => undefined);

    return { job: { ...job }, promise };
  }
}
