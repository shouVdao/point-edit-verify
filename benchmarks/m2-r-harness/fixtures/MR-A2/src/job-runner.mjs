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

export class UnrecoverableError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnrecoverableError";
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

export class AlertSink {
  constructor() {
    /** @type {Array<any>} */
    this.alerts = [];
  }

  emit(alert) {
    this.alerts.push(structuredClone(alert));
  }
}

/**
 * In-memory AsyncJobRunner for scheduled and webhook jobs.
 */
export class AsyncJobRunner {
  constructor({
    clock = new FakeClock(0),
    dlq = new DeadLetterSink(),
    alerts = new AlertSink(),
    defaultMaxAttempts = 3,
    defaultBackoffBaseMs = 1000,
    defaultBackoffCapMs = 30_000,
    lockDurationMs = 5000,
  } = {}) {
    this.clock = clock;
    this.dlq = dlq;
    this.alerts = alerts;
    this.defaultMaxAttempts = defaultMaxAttempts;
    this.defaultBackoffBaseMs = defaultBackoffBaseMs;
    this.defaultBackoffCapMs = defaultBackoffCapMs;
    this.lockDurationMs = lockDurationMs;

    /** @type {Map<string, any>} */
    this._jobs = new Map();
    /** @type {Map<string, (job: any, ctx: any) => Promise<any> | any>} */
    this._processors = new Map();
  }

  registerProcessor(name, fn) {
    this._processors.set(name, fn);
  }

  enqueue({
    id = `job-${randomUUID().slice(0, 8)}`,
    name,
    payload,
    maxAttempts = this.defaultMaxAttempts,
    backoffBaseMs = this.defaultBackoffBaseMs,
    backoffCapMs = this.defaultBackoffCapMs,
  }) {
    const job = {
      id,
      name,
      payload: structuredClone(payload),
      status: "waiting",
      attemptsMade: 0,
      maxAttempts,
      backoffBaseMs,
      backoffCapMs,
      nextRunAt: this.clock.now(),
      lockExpiresAt: null,
      stalledCount: 0,
      lastError: null,
      result: undefined,
      attemptTimestamps: [],
    };
    this._jobs.set(id, job);
    return job;
  }

  getJob(id) {
    return this._jobs.get(id) ?? null;
  }

  listJobs() {
    return [...this._jobs.values()];
  }

  /**
   * Reclaims active jobs whose worker lock has expired and moves them back to waiting.
   */
  reclaimStalled() {
    const now = this.clock.now();
    const reclaimed = [];
    for (const job of this._jobs.values()) {
      if (job.status === "active" && job.lockExpiresAt !== null && now >= job.lockExpiresAt) {
        job.stalledCount += 1;
        job.status = "waiting";
        job.lockExpiresAt = null;
        job.nextRunAt = now;
        reclaimed.push(job.id);
      }
    }
    return reclaimed;
  }

  _executeJob(job) {
    const processor = this._processors.get(job.name);
    if (!processor) {
      throw new Error(`No processor registered for job "${job.name}"`);
    }

    const executionToken = Symbol("exec");
    job._activeToken = executionToken;
    job.status = "active";
    job.attemptsMade += 1;
    job.attemptTimestamps.push(this.clock.now());
    job.lockExpiresAt = this.clock.now() + this.lockDurationMs;

    const ctx = {
      attempt: job.attemptsMade,
      extendLock: (ms = this.lockDurationMs) => {
        if (job._activeToken === executionToken) {
          job.lockExpiresAt = this.clock.now() + ms;
        }
      },
      isLockExpired: () =>
        job._activeToken !== executionToken ||
        (job.lockExpiresAt !== null && this.clock.now() >= job.lockExpiresAt),
    };

    const promise = Promise.resolve()
      .then(() => processor(job, ctx))
      .then((res) => {
        if (job._activeToken !== executionToken) {
          // Stale completion from a reclaimed/stalled delivery
          return res;
        }
        job.status = "completed";
        job.lockExpiresAt = null;
        job.result = res;
        return res;
      })
      .catch((err) => {
        if (job._activeToken !== executionToken) {
          return undefined;
        }
        job.lockExpiresAt = null;
        job.lastError = err instanceof Error ? err.message : String(err);

        if (job.attemptsMade < job.maxAttempts) {
          job.status = "waiting";
          job.nextRunAt = this.clock.now();
        } else {
          job.status = "failed";
          this._jobs.delete(job.id);
        }
        return undefined;
      });

    return { jobId: job.id, promise };
  }

  /**
   * Starts all due jobs without awaiting completion (allows simulating stalled workers).
   */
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

  /**
   * Executes all currently due jobs and awaits their completion.
   */
  async runDueOnce() {
    const started = this.startDueJobs();
    await Promise.all(started.map((s) => s.promise));
    return started.length;
  }
}
