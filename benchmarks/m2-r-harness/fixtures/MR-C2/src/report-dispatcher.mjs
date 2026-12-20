/**
 * Dispatches scheduled weekly workspace reports onto a SharedWorkerPool.
 */
export class ScheduledReportDispatcher {
  /**
   * @param {{
   *   pool: import('./worker-pool.mjs').SharedWorkerPool,
   *   clock?: import('./worker-pool.mjs').FakeClock,
   *   reportGenerator: (payload: { workspaceId: string, isoWeek: string }) => Promise<any> | any,
   *   alerts?: import('./worker-pool.mjs').AlertSink,
   * }} options
   */
  constructor({ pool, clock = pool.clock, reportGenerator, alerts = pool.alerts }) {
    this.pool = pool;
    this.clock = clock;
    this.reportGenerator = reportGenerator;
    this.alerts = alerts;

    this.pool.registerHandler("weekly-report", async (job) => {
      return await this.reportGenerator(job.payload);
    });
  }

  /**
   * Enqueues a weekly report for `(workspaceId, isoWeek)`.
   * @param {{ workspaceId: string, isoWeek: string, nowMs?: number }} params
   */
  enqueueWeeklyReport({ workspaceId, isoWeek, nowMs }) {
    void nowMs;
    return this.pool.enqueue({
      type: "weekly-report",
      repeatable: true,
      payload: { workspaceId, isoWeek },
    });
  }
}
