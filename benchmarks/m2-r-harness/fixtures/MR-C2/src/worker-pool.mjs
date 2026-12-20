import { randomUUID } from "node:crypto";

export class FakeClock {
  constructor(initialMs = 0) {
    this._now = initialMs;
  }

  now() {
    return this._now;
  }

  advance(ms) {
    if (typeof ms !== "number" || ms < 0) {
      throw new Error("Clock advance must be a non-negative number.");
    }
    this._now += ms;
    return this._now;
  }
}

export class AlertSink {
  constructor() {
    /** @type {Array<any>} */
    this.alerts = [];
  }

  emit(alert) {
    this.alerts.push(structuredClone(alert));
  }
}

export class DeadLetterSink {
  constructor() {
    /** @type {Array<any>} */
    this.entries = [];
  }

  push(entry) {
    this.entries.push(structuredClone(entry));
  }
}

/**
 * Shared worker pool running both repeatable scheduled jobs and normal batch jobs.
 */
export class SharedWorkerPool {
  constructor({
    clock = new FakeClock(0),
    alerts = new AlertSink(),
    dlq = new DeadLetterSink(),
    lockDurationMs = 5000,
    maxStalledCount = 3,
    maxStartedAttempts = Infinity,
    defaultBackoffBaseMs = 1000,
    defaultBackoffCapMs = 30_000,
  } = {}) {
    this.clock = clock;
    this.alerts = alerts;
    this.dlq = dlq;
    this.lockDurationMs = lockDurationMs;
    this.maxStalledCount = maxStalledCount;
    /** Pool-wide cap on started attempts across ALL job types on this pool. */
    this.maxStartedAttempts = maxStartedAttempts;
    this.defaultBackoffBaseMs = defaultBackoffBaseMs;
    this.defaultBackoffCapMs = defaultBackoffCapMs;

    /** @type {Map<string, any>} */
    this._jobs = new Map();
    /** @type {Map<string, (job: any, ctx: any) => Promise<any> | any>} */
    this._handlers = new Map();
    /** @type {Map<string, { expiresAt: number, jobId: string }>} */
    this._dedupKeys = new Map();
    /** @type {Array<{ dedupId: string, at: number }>} */
    this.deduplicatedEvents = [];
  }

  registerHandler(type, fn) {
    this._handlers.set(type, fn);
  }

  enqueue({
    id = `job-${randomUUID().slice(0, 8)}`,
    type,
    payload,
    repeatable = false,
    maxAttempts = 3,
    backoffBaseMs = this.defaultBackoffBaseMs,
    backoffCapMs = this.defaultBackoffCapMs,
    maxStalled = undefined,
  }) {
    const job = {
      id,
      type,
      payload: structuredClone(payload),
      repeatable: Boolean(repeatable),
      status: "waiting",
      attemptsMade: 0,
      startedAttempts: 0,
      maxAttempts,
      backoffBaseMs,
      backoffCapMs,
      maxStalled,
      stalledCount: 0,
      nextRunAt: this.clock.now(),
      lockExpiresAt: null,
      lastError: null,
      result: undefined,
    };
    this._jobs.set(id, job);
    return { deduplicated: false, job };
  }

  /**
   * Enqueues a job guarded by a TTL deduplication key.
   * If `dedupId` is currently active and unexpired, returns `{ deduplicated: true, job: null }`.
   */
  enqueueWithDedup(spec, { dedupId, ttlMs }) {
    const now = this.clock.now();
    const existing = this._dedupKeys.get(dedupId);
    if (existing && now < existing.expiresAt) {
      this.deduplicatedEvents.push({ dedupId, at: now });
      return { deduplicated: true, job: null };
    }
    const created = this.enqueue(spec);
    this._dedupKeys.set(dedupId, {
      expiresAt: now + Math.max(0, ttlMs ?? 0),
      jobId: created.job.id,
    });
    return created;
  }

  getJob(id) {
    return this._jobs.get(id) ?? null;
  }

  listJobs() {
    return [...this._jobs.values()];
  }

  /**
   * Reclaims stalled active jobs whose lock has expired.
   */
  reclaimStalled() {
    const now = this.clock.now();
    const reclaimed = [];
    for (const job of this._jobs.values()) {
      if (job.status === "active" && job.lockExpiresAt !== null && now >= job.lockExpiresAt) {
        job.stalledCount += 1;
        job.lockExpiresAt = null;
        if (!job.repeatable && job.stalledCount > this.maxStalledCount) {
          job.status = "failed";
          job.lastError = "Job exceeded max stalled count";
          this.dlq.push({ jobId: job.id, type: job.type, reason: job.lastError });
          this.alerts.emit({ severity: "error", jobId: job.id, type: job.type, reason: job.lastError });
        } else {
          job.status = "waiting";
          job.nextRunAt = now;
          reclaimed.push(job.id);
        }
      }
    }
    return reclaimed;
  }

  _executeJob(job) {
    const handler = this._handlers.get(job.type);
    if (!handler) {
      throw new Error(`No handler registered for job type "${job.type}"`);
    }

    job.startedAttempts += 1;
    if (job.startedAttempts > this.maxStartedAttempts) {
      job.status = "failed";
      job.lastError = `Exceeded pool maxStartedAttempts (${this.maxStartedAttempts})`;
      this.dlq.push({ jobId: job.id, type: job.type, reason: job.lastError });
      this.alerts.emit({ severity: "error", jobId: job.id, type: job.type, reason: job.lastError });
      return { jobId: job.id, promise: Promise.resolve(undefined) };
    }

    const token = Symbol("run");
    job._activeToken = token;
    job.status = "active";
    job.attemptsMade += 1;
    job.lockExpiresAt = this.clock.now() + this.lockDurationMs;

    const ctx = {
      attempt: job.attemptsMade,
      startedAttempts: job.startedAttempts,
      extendLock: (ms = this.lockDurationMs) => {
        if (job._activeToken === token) {
          job.lockExpiresAt = this.clock.now() + ms;
        }
      },
    };

    const promise = Promise.resolve()
      .then(() => handler(job, ctx))
      .then((res) => {
        if (job._activeToken !== token) return res;
        job.status = "completed";
        job.lockExpiresAt = null;
        job.result = res;
        return res;
      })
      .catch((err) => {
        if (job._activeToken !== token) return undefined;
        job.lockExpiresAt = null;
        job.lastError = err instanceof Error ? err.message : String(err);
        if (job.attemptsMade < job.maxAttempts) {
          const delay = Math.min(
            job.backoffCapMs,
            job.backoffBaseMs * 2 ** (job.attemptsMade - 1)
          );
          job.status = "waiting";
          job.nextRunAt = this.clock.now() + delay;
        } else {
          job.status = "failed";
          this.dlq.push({ jobId: job.id, type: job.type, reason: job.lastError });
          this.alerts.emit({ severity: "error", jobId: job.id, type: job.type, reason: job.lastError });
        }
        return undefined;
      });

    return { jobId: job.id, promise };
  }

  startDueJobs() {
    const now = this.clock.now();
    const started = [];
    for (const job of [...this._jobs.values()]) {
      if (job.status === "waiting" && job.nextRunAt <= now) {
        started.push(this._executeJob(job));
      }
    }
    return started;
  }

  async runDueOnce() {
    const started = this.startDueJobs();
    await Promise.all(started.map((s) => s.promise));
    return started.length;
  }
}
