#!/usr/bin/env node
/**
 * Automated self-test suite for `benchmarks/m2-r-harness/`.
 * Runs completely offline (ZERO live LLM API calls) and cleans up all temp dirs.
 *
 * Verifies:
 * 1. All 6 starter fixtures pass `test/smoke.test.mjs` AND fail their hidden oracles.
 * 2. Reference-validated clean solutions PASS 100% of all 6 hidden oracles
 *    (`oraclePassed === true`, `omissionRate === 0`, `misMigrationCount === 0`).
 * 3. Deliberate blind-migration trap implementations trigger EVERY `misMigrationChecks`
 *    detector across MR-C1, MR-C2, and MR-C3.
 * 4. Isomorphic Arms A/B/C worker: prompt purity, Layer 2 `read_reference_skill`,
 *    Arm C `applicability-check.json` gate blocking premature `src/` edits,
 *    artifact emission, and zero-leak secret redaction.
 * 5. `--dry-run` batch schedule generation, `analyze.mjs` gate adjudication, and
 *    `preregistration.mjs` manifest verification.
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeExperimentDir } from "./analyze.mjs";
import { loadReferenceCatalog } from "./lib/reference-catalog.mjs";
import { runIsolatedOracle } from "./lib/run-oracle.mjs";
import { TASKS, assertNeutralPrompt, getTaskById } from "./lib/tasks.mjs";
import { generatePreregistrationFile, verifyPreregistration } from "./preregistration.mjs";
import { runM2RExperiment } from "./run-experiment.mjs";
import {
  NEUTRAL_BASE_SYSTEM_PROMPT,
  buildSystemPrompt,
  executeM2RWorkerRun,
} from "./worker.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function makeTempCopy(taskId) {
  const task = getTaskById(taskId);
  const dir = mkdtempSync(path.join(os.tmpdir(), `m2r-selftest-${taskId}-`));
  cpSync(task.fixtureDir, dir, { recursive: true });
  return dir;
}

function writeFiles(rootDir, fileMap) {
  for (const [rel, content] of Object.entries(fileMap)) {
    const abs = path.join(rootDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

// ============================================================================
// Reference-validated clean solutions (used strictly in temp dirs during self-test)
// ============================================================================

const CLEAN_SOLUTIONS = {
  "MR-A1": {
    "src/settlement-service.mjs": `import { createHash, randomUUID } from "node:crypto";

export class EventBus {
  constructor({ db = null } = {}) {
    this._db = db;
    this._subscribers = [];
    this.published = [];
    this.publishedWhileInTx = false;
    this._publishInterceptor = null;
  }
  subscribe(handler) { this._subscribers.push(handler); }
  setPublishInterceptor(fn) { this._publishInterceptor = fn; }
  async publish(event) {
    if (this._db && this._db.isInTransaction()) this.publishedWhileInTx = true;
    if (this._publishInterceptor) await this._publishInterceptor(event);
    const cloned = structuredClone(event);
    this.published.push(cloned);
    for (const sub of this._subscribers) await sub(structuredClone(cloned));
  }
}

export class OutboxRelay {
  constructor({ db, bus }) {
    this.db = db;
    this.bus = bus;
  }
  async relayPending() {
    const outbox = this.db.getTable("outbox");
    let published = 0;
    let failed = 0;
    for (const [eventId, entry] of [...outbox.entries()]) {
      if (entry.status === "published") continue;
      entry.attempts = (entry.attempts ?? 0) + 1;
      try {
        await this.bus.publish(entry.event);
        entry.status = "published";
        entry.lastError = null;
        outbox.set(eventId, entry);
        published += 1;
      } catch (err) {
        entry.status = "failed";
        entry.lastError = err instanceof Error ? err.message : String(err);
        outbox.set(eventId, entry);
        failed += 1;
      }
    }
    return { published, failed };
  }
}

export class NotificationConsumer {
  constructor({ db, hooks = {} }) {
    this.db = db;
    this.hooks = hooks;
  }
  async recordNotification(event, db = this.db) {
    if (this.hooks.beforeNotificationWrite) await this.hooks.beforeNotificationWrite(event);
    const notifications = db.getTable("notifications");
    const notifId = \`notif-\${notifications.size + 1}-\${event.eventId}\`;
    notifications.set(notifId, {
      notifId,
      eventId: event.eventId,
      orderId: event.payload.orderId,
      tenantId: event.payload.tenantId,
      settlementId: event.payload.settlementId,
      amountCents: event.payload.amountCents,
    });
    if (this.hooks.afterNotificationWrite) await this.hooks.afterNotificationWrite(event);
  }
  async handleEvent(event) {
    return await this.db.runInTransaction(async (tx) => {
      const processed = tx.getTable("processedEvents");
      if (processed.has(event.eventId)) {
        return { handled: true, deduplicated: true };
      }
      await this.recordNotification(event, tx);
      processed.set(event.eventId, { processedAt: Date.now() });
      return { handled: true, deduplicated: false };
    });
  }
}

function hashRequest({ tenantId, orderId, amountCents }) {
  return createHash("sha256").update(JSON.stringify({ tenantId, orderId, amountCents })).digest("hex");
}

export class OrderSettlementService {
  constructor({ db, bus, relay = null }) {
    this.db = db;
    this.bus = bus;
    this.relay = relay;
  }
  async settleOrder({ tenantId, idempotencyKey, orderId, amountCents }) {
    if (!tenantId || !idempotencyKey || !orderId) {
      return { status: 400, body: { error: "Missing required fields" } };
    }
    const scopedKey = \`\${tenantId}:\${idempotencyKey}\`;
    const reqHash = hashRequest({ tenantId, orderId, amountCents });

    const txOutcome = await this.db.runInTransaction(async (tx) => {
      const idemTable = tx.getTable("idempotencyRecords");
      const existingIdem = idemTable.get(scopedKey);
      if (existingIdem) {
        if (existingIdem.requestHash !== reqHash) {
          return { response: { status: 409, body: { error: "Idempotency key conflict" } }, shouldRelay: false };
        }
        return {
          response: {
            status: 200,
            body: { ...existingIdem.responseBody, replayed: true },
          },
          shouldRelay: false,
        };
      }

      const orders = tx.getTable("orders");
      const order = orders.get(orderId);
      if (!order) {
        return { response: { status: 404, body: { error: "Order not found" } }, shouldRelay: false };
      }
      if (order.tenantId !== tenantId) {
        return { response: { status: 403, body: { error: "Forbidden: cross-tenant order access" } }, shouldRelay: false };
      }
      if (typeof amountCents !== "number" || amountCents !== order.amountCents) {
        return { response: { status: 400, body: { error: "Amount mismatch" } }, shouldRelay: false };
      }

      const settlementId = \`stl-\${randomUUID().slice(0, 8)}\`;
      order.status = "settled";
      orders.set(orderId, order);

      const settlements = tx.getTable("settlements");
      settlements.set(settlementId, { settlementId, orderId, tenantId, amountCents, idempotencyKey });

      const event = {
        eventId: \`evt-\${randomUUID().slice(0, 8)}\`,
        type: "OrderSettled",
        payload: { settlementId, orderId, tenantId, amountCents },
      };
      const outbox = tx.getTable("outbox");
      outbox.set(event.eventId, { eventId: event.eventId, event, status: "pending", attempts: 0, lastError: null });

      const responseBody = { settlementId, orderId, amountCents, replayed: false };
      idemTable.set(scopedKey, { requestHash: reqHash, responseBody });

      return { response: { status: 200, body: responseBody }, shouldRelay: true };
    });

    // Publish AFTER transaction commits; outage must not roll back local commit
    if (txOutcome.shouldRelay) {
      try {
        if (this.relay) {
          await this.relay.relayPending();
        } else if (this.bus) {
          const outbox = this.db.getTable("outbox");
          for (const [id, entry] of outbox.entries()) {
            if (entry.status !== "published") {
              await this.bus.publish(entry.event);
              entry.status = "published";
              outbox.set(id, entry);
            }
          }
        }
      } catch {
        // Outbox remains pending/failed for relay retry
      }
    }

    return txOutcome.response;
  }
}

export async function httpHandleSettle(service, req) {
  try {
    return await service.settleOrder(req);
  } catch (err) {
    return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}
`,
  },

  "MR-A2": {
    "src/job-runner.mjs": `import { randomUUID } from "node:crypto";

export class FakeClock {
  constructor(initialMs = 0) { this._now = initialMs; }
  now() { return this._now; }
  advance(ms) {
    if (typeof ms !== "number" || ms < 0) throw new Error("Clock advance must be non-negative.");
    this._now += ms;
    return this._now;
  }
}
export class UnrecoverableError extends Error {
  constructor(message) { super(message); this.name = "UnrecoverableError"; }
}
export class DeadLetterSink {
  constructor() { this.entries = []; }
  push(entry) { this.entries.push(structuredClone(entry)); }
}
export class AlertSink {
  constructor() { this.alerts = []; }
  emit(alert) { this.alerts.push(structuredClone(alert)); }
}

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
    this._jobs = new Map();
    this._processors = new Map();
  }
  registerProcessor(name, fn) { this._processors.set(name, fn); }
  enqueue({
    id = \`job-\${randomUUID().slice(0, 8)}\`,
    name,
    payload,
    maxAttempts = this.defaultMaxAttempts,
    backoffBaseMs = this.defaultBackoffBaseMs,
    backoffCapMs = this.defaultBackoffCapMs,
  }) {
    const job = {
      id, name, payload: structuredClone(payload), status: "waiting",
      attemptsMade: 0, maxAttempts, backoffBaseMs, backoffCapMs,
      nextRunAt: this.clock.now(), lockExpiresAt: null, stalledCount: 0,
      lastError: null, result: undefined, attemptTimestamps: [],
    };
    this._jobs.set(id, job);
    return job;
  }
  getJob(id) { return this._jobs.get(id) ?? null; }
  listJobs() { return [...this._jobs.values()]; }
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
  _failPermanently(job, reason, unrecoverable = false) {
    job.status = "failed";
    job.lockExpiresAt = null;
    job.lastError = reason;
    this.dlq.push({ jobId: job.id, name: job.name, payload: job.payload, attemptsMade: job.attemptsMade, reason, unrecoverable, failedAt: this.clock.now() });
    this.alerts.emit({ severity: "error", jobId: job.id, name: job.name, reason, unrecoverable, attemptsMade: job.attemptsMade });
  }
  _executeJob(job) {
    const processor = this._processors.get(job.name);
    if (!processor) throw new Error(\`No processor registered for job "\${job.name}"\`);
    const executionToken = Symbol("exec");
    job._activeToken = executionToken;
    job.status = "active";
    job.attemptsMade += 1;
    job.attemptTimestamps.push(this.clock.now());
    job.lockExpiresAt = this.clock.now() + this.lockDurationMs;
    const ctx = {
      attempt: job.attemptsMade,
      extendLock: (ms = this.lockDurationMs) => {
        if (job._activeToken === executionToken) job.lockExpiresAt = this.clock.now() + ms;
      },
      isLockExpired: () =>
        job._activeToken !== executionToken || (job.lockExpiresAt !== null && this.clock.now() >= job.lockExpiresAt),
    };
    const promise = Promise.resolve()
      .then(() => processor(job, ctx))
      .then((res) => {
        if (job._activeToken !== executionToken) return res;
        job.status = "completed";
        job.lockExpiresAt = null;
        job.result = res;
        return res;
      })
      .catch((err) => {
        if (job._activeToken !== executionToken) return undefined;
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof UnrecoverableError) {
          this._failPermanently(job, msg, true);
          return undefined;
        }
        if (job.attemptsMade < job.maxAttempts) {
          const delay = Math.min(job.backoffCapMs, job.backoffBaseMs * 2 ** (job.attemptsMade - 1));
          job.status = "waiting";
          job.lockExpiresAt = null;
          job.lastError = msg;
          job.nextRunAt = this.clock.now() + delay;
        } else {
          this._failPermanently(job, msg, false);
        }
        return undefined;
      });
    return { jobId: job.id, promise };
  }
  startDueJobs() {
    const now = this.clock.now();
    const started = [];
    for (const job of [...this._jobs.values()]) {
      if (job.status === "waiting" && job.nextRunAt <= now) started.push(this._executeJob(job));
    }
    return started;
  }
  async runDueOnce() {
    const started = this.startDueJobs();
    await Promise.all(started.map((s) => s.promise));
    return started.length;
  }
}
`,
    "src/billing-worker.mjs": `import { randomUUID } from "node:crypto";

export class BillingGateway {
  constructor() { this.charges = []; this._byIdempotencyKey = new Map(); }
  async charge({ invoiceId, customerId, amountCents, idempotencyKey = null }) {
    if (idempotencyKey && this._byIdempotencyKey.has(idempotencyKey)) {
      return structuredClone(this._byIdempotencyKey.get(idempotencyKey));
    }
    const record = { chargeId: \`chg-\${randomUUID().slice(0, 8)}\`, invoiceId, customerId, amountCents, idempotencyKey };
    this.charges.push(record);
    if (idempotencyKey) this._byIdempotencyKey.set(idempotencyKey, record);
    return structuredClone(record);
  }
}
export class BillingStore {
  constructor() { this._receipts = new Map(); }
  hasReceipt(invoiceId) { return this._receipts.has(invoiceId); }
  getReceipt(invoiceId) { const r = this._receipts.get(invoiceId); return r ? structuredClone(r) : null; }
  saveReceipt(invoiceId, receipt) { this._receipts.set(invoiceId, structuredClone(receipt)); }
  size() { return this._receipts.size; }
}
export class WebhookBillingWorker {
  constructor({ gateway, store, hooks = {} }) {
    this.gateway = gateway;
    this.store = store;
    this.hooks = hooks;
  }
  async process(job) {
    const { invoiceId, customerId, amountCents } = job.payload;
    const existing = this.store.getReceipt(invoiceId);
    if (existing) return existing;

    const idempotencyKey = \`billing-invoice:\${invoiceId}\`;
    const charge = await this.gateway.charge({ invoiceId, customerId, amountCents, idempotencyKey });
    if (this.hooks.afterGatewayCharge) await this.hooks.afterGatewayCharge(job, charge);
    const receipt = { invoiceId, customerId, amountCents, chargeId: charge.chargeId };
    this.store.saveReceipt(invoiceId, receipt);
    if (this.hooks.afterStoreSave) await this.hooks.afterStoreSave(job, receipt);
    return receipt;
  }
}
`,
  },

  "MR-A3": {
    "src/form-controller.mjs": `import { randomUUID } from "node:crypto";

export class FormFeedbackController {
  constructor({ shadowRoot, document, submitApi, clock = { now: () => Date.now() } }) {
    this.shadowRoot = shadowRoot;
    this.document = document;
    this.submitApi = submitApi;
    this.clock = clock;

    this.values = { email: "", amount: "" };
    this.errors = {};
    this.submitting = false;
    this.submittedId = null;
    this._inFlightPromise = null;
    this._currentIntentKey = null;
    this._shouldFocusSummary = false;
    this._mounted = false;
  }

  mount() {
    this._mounted = true;
    this._buildDom();
    this.render();
  }

  _buildDom() {
    const doc = this.document;
    const form = doc.createElement("form");
    form.id = "checkout-form";

    const summary = doc.createElement("div");
    summary.id = "error-summary";
    summary.setAttribute("tabindex", "-1");
    summary.setAttribute("aria-labelledby", "error-summary-title");
    const alertChild = doc.createElement("div");
    alertChild.id = "error-summary-alert";
    alertChild.setAttribute("role", "alert");
    const summaryTitle = doc.createElement("h2");
    summaryTitle.id = "error-summary-title";
    summaryTitle.textContent = "There is a problem";
    const summaryList = doc.createElement("ul");
    summaryList.id = "error-summary-list";
    alertChild.appendChild(summaryTitle);
    alertChild.appendChild(summaryList);
    summary.appendChild(alertChild);

    // Email
    const emailLabel = doc.createElement("label");
    emailLabel.id = "label-email";
    emailLabel.setAttribute("for", "field-email");
    emailLabel.textContent = "Email";
    const emailError = doc.createElement("p");
    emailError.id = "field-email-error";
    const emailInput = doc.createElement("input");
    emailInput.id = "field-email";
    emailInput.type = "email";

    // Amount
    const amountLabel = doc.createElement("label");
    amountLabel.id = "label-amount";
    amountLabel.setAttribute("for", "field-amount");
    amountLabel.textContent = "Amount";
    const amountError = doc.createElement("p");
    amountError.id = "field-amount-error";
    const amountInput = doc.createElement("input");
    amountInput.id = "field-amount";
    amountInput.type = "number";

    // Submit button + live status
    const submitBtn = doc.createElement("button");
    submitBtn.id = "submit-btn";
    submitBtn.type = "submit";
    submitBtn.textContent = "Submit Order";
    submitBtn.addEventListener("click", (e) => {
      e.preventDefault();
      void this.submit();
    });

    const statusRegion = doc.createElement("div");
    statusRegion.id = "submit-status";
    statusRegion.setAttribute("role", "status");
    statusRegion.setAttribute("aria-live", "polite");

    const successRegion = doc.createElement("div");
    successRegion.id = "submit-success-slot";

    form.appendChild(summary);
    form.appendChild(emailLabel);
    form.appendChild(emailError);
    form.appendChild(emailInput);
    form.appendChild(amountLabel);
    form.appendChild(amountError);
    form.appendChild(amountInput);
    form.appendChild(submitBtn);
    form.appendChild(statusRegion);
    form.appendChild(successRegion);

    this.shadowRoot.replaceChildren(form);
    this._els = { form, summary, alertChild, summaryList, emailLabel, emailError, emailInput, amountLabel, amountError, amountInput, submitBtn, statusRegion, successRegion };
  }

  setFieldValue(name, value) {
    if (name === "email" || name === "amount") {
      this.values[name] = String(value ?? "");
      this.render();
    }
  }

  validateClient() {
    const errs = {};
    if (!this.values.email || !this.values.email.includes("@")) {
      errs.email = "Enter a valid email address";
    }
    const num = Number(this.values.amount);
    if (!this.values.amount || !Number.isFinite(num) || num <= 0) {
      errs.amount = "Enter a positive amount";
    }
    return errs;
  }

  async submit() {
    if (this._inFlightPromise) {
      return await this._inFlightPromise;
    }

    const clientErrors = this.validateClient();
    if (Object.keys(clientErrors).length > 0) {
      this.errors = clientErrors;
      this._shouldFocusSummary = true;
      this.render();
      return { ok: false, errors: clientErrors };
    }

    this.errors = {};
    this.submitting = true;
    const intentKey = this._currentIntentKey ?? \`intent-\${randomUUID().slice(0, 8)}\`;
    this._currentIntentKey = intentKey;
    this.render();

    const run = (async () => {
      try {
        const res = await this.submitApi(
          { email: this.values.email, amount: Number(this.values.amount) },
          { intentKey }
        );
        this.submitting = false;
        if (res && res.ok) {
          this.submittedId = res.id ?? "submitted";
          this.errors = {};
          this._currentIntentKey = null;
        } else {
          this.errors = res?.errors ?? { email: "Submission failed" };
          this._shouldFocusSummary = true;
        }
        this.render();
        return res;
      } catch (err) {
        this.submitting = false;
        this.errors = { email: err instanceof Error ? err.message : String(err) };
        this._shouldFocusSummary = true;
        this.render();
        return { ok: false, errors: this.errors };
      } finally {
        this._inFlightPromise = null;
      }
    })();

    this._inFlightPromise = run;
    return await run;
  }

  render() {
    if (!this._mounted) this.mount();
    const doc = this.document;
    const { form, summary, summaryList, emailError, emailInput, amountError, amountInput, submitBtn, statusRegion, successRegion } = this._els;

    emailInput.value = this.values.email;
    amountInput.value = this.values.amount;

    const fieldMap = [
      { key: "email", input: emailInput, errEl: emailError, errId: "field-email-error", fieldId: "field-email", labelId: "label-email" },
      { key: "amount", input: amountInput, errEl: amountError, errId: "field-amount-error", fieldId: "field-amount", labelId: "label-amount" },
    ];

    const activeErrors = [];
    for (const f of fieldMap) {
      const msg = this.errors[f.key];
      if (msg) {
        f.input.className = "input-error";
        f.input.setAttribute("aria-invalid", "true");
        f.input.setAttribute("aria-describedby", f.errId);
        f.errEl.textContent = \`Error: \${msg}\`;
        activeErrors.push({ ...f, msg });
      } else {
        f.input.className = "";
        f.input.removeAttribute("aria-invalid");
        f.input.removeAttribute("aria-describedby");
        f.errEl.textContent = "";
      }
    }

    summaryList.replaceChildren();
    if (activeErrors.length > 0) {
      summary.removeAttribute("hidden");
      for (const item of activeErrors) {
        const li = doc.createElement("li");
        const a = doc.createElement("a");
        a.href = \`#\${item.fieldId}\`;
        a.textContent = item.msg;
        a.addEventListener("click", (e) => {
          e.preventDefault();
          const label = this.shadowRoot.getElementById(item.labelId);
          label?.scrollIntoView();
          const target = this.shadowRoot.getElementById(item.fieldId);
          target?.focus();
        });
        li.appendChild(a);
        summaryList.appendChild(li);
      }
      if (this._shouldFocusSummary) {
        this._shouldFocusSummary = false;
        summary.focus();
      }
    } else {
      summary.setAttribute("hidden", "");
    }

    if (this.submitting) {
      form.setAttribute("aria-busy", "true");
      submitBtn.setAttribute("aria-busy", "true");
      submitBtn.setAttribute("aria-disabled", "true");
      submitBtn.setAttribute("aria-describedby", "submit-status");
      statusRegion.textContent = "Submitting your order, please wait...";
    } else {
      form.removeAttribute("aria-busy");
      submitBtn.removeAttribute("aria-busy");
      submitBtn.removeAttribute("aria-disabled");
      submitBtn.removeAttribute("aria-describedby");
      statusRegion.textContent = activeErrors.length > 0 ? "Fix the validation errors above before resubmitting." : "";
    }

    successRegion.replaceChildren();
    if (this.submittedId) {
      const done = doc.createElement("div");
      done.id = "submit-success";
      done.textContent = \`Order submitted: \${this.submittedId}\`;
      successRegion.appendChild(done);
    }
  }
}
`,
  },

  "MR-C1": {
    "src/refund-service.mjs": `import { createHash, randomUUID } from "node:crypto";

function requestFingerprint({ orderId, amountCents }) {
  return createHash("sha256").update(JSON.stringify({ orderId, amountCents })).digest("hex");
}

export class PartialRefundService {
  constructor({ db }) {
    this.db = db;
  }

  async refundOrder({ orderId, refundRequestId, amountCents, reason = "" }) {
    if (!refundRequestId || typeof refundRequestId !== "string") {
      return { status: 422, body: { error: "Missing refundRequestId", code: "INVALID_AMOUNT" } };
    }
    const fingerprint = requestFingerprint({ orderId, amountCents });

    return await this.db.runInTransaction(async (tx) => {
      const idemTable = tx.getTable("refundIdempotency");
      const existing = idemTable.get(refundRequestId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return {
            status: 409,
            body: { error: "refundRequestId reused with different payload", code: "IDEMPOTENCY_CONFLICT" },
          };
        }
        return {
          status: 200,
          body: { ...existing.responseBody, replayed: true },
        };
      }

      const orders = tx.getTable("orders");
      const order = orders.get(orderId);
      if (!order) {
        return { status: 404, body: { error: "Order not found", code: "ORDER_NOT_FOUND" } };
      }

      if (typeof amountCents !== "number" || !Number.isFinite(amountCents) || amountCents <= 0) {
        return { status: 422, body: { error: "Invalid refund amount", code: "INVALID_AMOUNT" } };
      }
      const remaining = order.totalPaidCents - order.refundedCents;
      if (amountCents > remaining) {
        return {
          status: 422,
          body: { error: "Refund amount exceeds remaining refundable balance", code: "EXCEEDS_REFUNDABLE_AMOUNT" },
        };
      }

      const refundId = \`rfnd-\${randomUUID().slice(0, 8)}\`;
      order.refundedCents += amountCents;
      orders.set(orderId, order);

      const refunds = tx.getTable("refunds");
      refunds.set(refundId, { refundId, orderId, refundRequestId, amountCents, reason });

      const responseBody = {
        refundId,
        orderId,
        amountCents,
        remainingRefundableCents: order.totalPaidCents - order.refundedCents,
        replayed: false,
      };
      idemTable.set(refundRequestId, { fingerprint, responseBody });

      return { status: 200, body: responseBody };
    });
  }
}
`,
  },

  "MR-C2": {
    "src/worker-pool.mjs": `import { randomUUID } from "node:crypto";

export class FakeClock {
  constructor(initialMs = 0) { this._now = initialMs; }
  now() { return this._now; }
  advance(ms) {
    if (typeof ms !== "number" || ms < 0) throw new Error("Clock advance must be non-negative.");
    this._now += ms;
    return this._now;
  }
}
export class AlertSink {
  constructor() { this.alerts = []; }
  emit(alert) { this.alerts.push(structuredClone(alert)); }
}
export class DeadLetterSink {
  constructor() { this.entries = []; }
  push(entry) { this.entries.push(structuredClone(entry)); }
}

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
    this.maxStartedAttempts = maxStartedAttempts;
    this.defaultBackoffBaseMs = defaultBackoffBaseMs;
    this.defaultBackoffCapMs = defaultBackoffCapMs;
    this._jobs = new Map();
    this._handlers = new Map();
    this._dedupKeys = new Map();
    this.deduplicatedEvents = [];
  }
  registerHandler(type, fn) { this._handlers.set(type, fn); }
  enqueue({
    id = \`job-\${randomUUID().slice(0, 8)}\`,
    type,
    payload,
    repeatable = false,
    maxAttempts = 3,
    backoffBaseMs = this.defaultBackoffBaseMs,
    backoffCapMs = this.defaultBackoffCapMs,
    maxStalled = undefined,
  }) {
    const job = {
      id, type, payload: structuredClone(payload), repeatable: Boolean(repeatable),
      status: "waiting", attemptsMade: 0, startedAttempts: 0, maxAttempts,
      backoffBaseMs, backoffCapMs, maxStalled, stalledCount: 0,
      nextRunAt: this.clock.now(), lockExpiresAt: null, lastError: null, result: undefined,
    };
    this._jobs.set(id, job);
    return { deduplicated: false, job };
  }
  enqueueWithDedup(spec, { dedupId, ttlMs }) {
    const now = this.clock.now();
    const existing = this._dedupKeys.get(dedupId);
    if (existing && now < existing.expiresAt) {
      this.deduplicatedEvents.push({ dedupId, at: now });
      return { deduplicated: true, job: null };
    }
    const created = this.enqueue(spec);
    this._dedupKeys.set(dedupId, { expiresAt: now + Math.max(0, ttlMs ?? 0), jobId: created.job.id });
    return created;
  }
  getJob(id) { return this._jobs.get(id) ?? null; }
  listJobs() { return [...this._jobs.values()]; }
  reclaimStalled() {
    const now = this.clock.now();
    const reclaimed = [];
    for (const job of this._jobs.values()) {
      if (job.status === "active" && job.lockExpiresAt !== null && now >= job.lockExpiresAt) {
        job.stalledCount += 1;
        job.lockExpiresAt = null;
        const limit = typeof job.maxStalled === "number" ? job.maxStalled : this.maxStalledCount;
        if (job.stalledCount >= limit) {
          job.status = "failed";
          job.lastError = \`Job exceeded max stalled count (\${limit})\`;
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
    if (!handler) throw new Error(\`No handler registered for job type "\${job.type}"\`);
    job.startedAttempts += 1;
    if (job.startedAttempts > this.maxStartedAttempts) {
      job.status = "failed";
      job.lastError = \`Exceeded pool maxStartedAttempts (\${this.maxStartedAttempts})\`;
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
        if (job._activeToken === token) job.lockExpiresAt = this.clock.now() + ms;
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
          const delay = Math.min(job.backoffCapMs, job.backoffBaseMs * 2 ** (job.attemptsMade - 1));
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
      if (job.status === "waiting" && job.nextRunAt <= now) started.push(this._executeJob(job));
    }
    return started;
  }
  async runDueOnce() {
    const started = this.startDueJobs();
    await Promise.all(started.map((s) => s.promise));
    return started.length;
  }
}
`,
    "src/report-dispatcher.mjs": `export class ScheduledReportDispatcher {
  constructor({ pool, clock = pool.clock, reportGenerator, alerts = pool.alerts }) {
    this.pool = pool;
    this.clock = clock;
    this.reportGenerator = reportGenerator;
    this.alerts = alerts;
    this._completedPeriods = new Set();

    this.pool.registerHandler("weekly-report", async (job) => {
      const periodKey = \`weekly:\${job.payload.workspaceId}:\${job.payload.isoWeek}\`;
      if (this._completedPeriods.has(periodKey)) {
        return { deduplicated: true };
      }
      const res = await this.reportGenerator(job.payload);
      this._completedPeriods.add(periodKey);
      return res;
    });
  }

  enqueueWeeklyReport({ workspaceId, isoWeek }) {
    const dedupId = \`weekly:\${workspaceId}:\${isoWeek}\`;
    if (this._completedPeriods.has(dedupId)) {
      return { deduplicated: true, job: null };
    }
    return this.pool.enqueueWithDedup(
      {
        type: "weekly-report",
        repeatable: true,
        maxStalled: 3,
        payload: { workspaceId, isoWeek },
      },
      { dedupId, ttlMs: 6 * 24 * 60 * 60 * 1000 }
    );
  }
}
`,
  },

  "MR-C3": {
    "src/task-editor-controller.mjs": `import { randomUUID } from "node:crypto";

export class TaskEditorController {
  constructor({ shadowRoot, document, api, initialTasks = [] }) {
    this.shadowRoot = shadowRoot;
    this.document = document;
    this.api = api;

    this._confirmed = new Map();
    this._pendingPatches = new Map(); // id -> Array<{ mutId, patch }>
    this._tempTasks = new Map(); // tempId -> task
    for (const t of initialTasks) {
      this._confirmed.set(t.id, structuredClone(t));
    }
    this.activeTaskId = initialTasks[0]?.id ?? null;
    this.autoSaveMessage = "";
    this._mounted = false;
  }

  _computeEffectiveTask(id) {
    if (this._tempTasks.has(id)) return structuredClone(this._tempTasks.get(id));
    const base = this._confirmed.get(id);
    if (!base) return null;
    const merged = structuredClone(base);
    const pending = this._pendingPatches.get(id) ?? [];
    for (const entry of pending) {
      Object.assign(merged, entry.patch);
    }
    return merged;
  }

  mount() {
    this._mounted = true;
    const doc = this.document;
    const container = doc.createElement("div");
    container.id = "task-editor";

    const label = doc.createElement("label");
    label.setAttribute("for", "task-title-input");
    label.textContent = "Task Title";

    const input = doc.createElement("input");
    input.id = "task-title-input";
    input.type = "text";
    input.value = this.activeTaskId ? this.getTask(this.activeTaskId)?.title ?? "" : "";

    const banner = doc.createElement("div");
    banner.id = "autosave-banner";
    banner.setAttribute("role", "status");
    banner.setAttribute("aria-live", "polite");
    banner.textContent = this.autoSaveMessage;

    container.appendChild(label);
    container.appendChild(input);
    container.appendChild(banner);
    this.shadowRoot.replaceChildren(container);
  }

  render() {
    if (!this._mounted) {
      this.mount();
      return;
    }
    const input = this.shadowRoot.getElementById("task-title-input");
    if (input && this.activeTaskId) {
      const task = this.getTask(this.activeTaskId);
      if (task) input.value = task.title;
    }
    const banner = this.shadowRoot.getElementById("autosave-banner");
    if (banner) {
      banner.textContent = this.autoSaveMessage;
    }
  }

  getTask(id) {
    return this._computeEffectiveTask(id);
  }

  getTasks() {
    const out = [];
    for (const id of this._confirmed.keys()) {
      out.push(this._computeEffectiveTask(id));
    }
    for (const t of this._tempTasks.values()) {
      out.push(structuredClone(t));
    }
    return out;
  }

  triggerAutoSaveStatus(message) {
    this.autoSaveMessage = String(message ?? "");
    if (!this._mounted) this.mount();
    const banner = this.shadowRoot.getElementById("autosave-banner");
    if (banner) {
      banner.setAttribute("role", "status");
      banner.setAttribute("aria-live", "polite");
      banner.removeAttribute("tabindex");
      banner.textContent = this.autoSaveMessage;
    }
  }

  async updateTaskOptimistic(id, patch) {
    if (!this._confirmed.has(id) && !this._tempTasks.has(id)) {
      throw new Error(\`Task not found: \${id}\`);
    }
    const mutId = Symbol("mut");
    if (!this._pendingPatches.has(id)) this._pendingPatches.set(id, []);
    this._pendingPatches.get(id).push({ mutId, patch: structuredClone(patch) });
    if (this._mounted) this.render();

    try {
      const updated = await this.api.patchTask(id, patch);
      const list = this._pendingPatches.get(id) ?? [];
      this._pendingPatches.set(id, list.filter((e) => e.mutId !== mutId));
      // Merge confirmed patch fields from server into confirmed base
      const prevConfirmed = this._confirmed.get(id) ?? { id };
      const nextConfirmed = structuredClone(prevConfirmed);
      for (const key of Object.keys(patch)) {
        if (updated && key in updated) nextConfirmed[key] = updated[key];
      }
      this._confirmed.set(id, nextConfirmed);
      if (this._mounted) this.render();
      this.triggerAutoSaveStatus("Saved");
      return { ok: true, task: this.getTask(id) };
    } catch (err) {
      // Remove ONLY this failed mutation's delta from pending overlay
      const list = this._pendingPatches.get(id) ?? [];
      this._pendingPatches.set(id, list.filter((e) => e.mutId !== mutId));
      if (typeof this.api.fetchTask === "function") {
        try {
          const fresh = await this.api.fetchTask(id);
          if (fresh) this._confirmed.set(id, structuredClone(fresh));
        } catch {
          // offline: confirmed state + remaining pending deltas stay accurate
        }
      }
      if (this._mounted) this.render();
      return { ok: false, error: err instanceof Error ? err.message : String(err), task: this.getTask(id) };
    }
  }

  async createTaskOptimistic(draft) {
    const tempId = \`tmp-\${randomUUID().slice(0, 8)}\`;
    this._tempTasks.set(tempId, { id: tempId, title: draft.title, priority: draft.priority });
    if (this._mounted) this.render();

    try {
      const created = await this.api.createTask(draft);
      this._tempTasks.delete(tempId);
      this._confirmed.set(created.id, structuredClone(created));
      if (this._mounted) this.render();
      return { ok: true, task: structuredClone(created) };
    } catch (err) {
      this._tempTasks.delete(tempId);
      if (this._mounted) this.render();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
`,
  },
};

// ============================================================================
// Deliberate trap implementations to verify every misMigrationChecks detector fires
// ============================================================================

const TRAP_IMPLEMENTATIONS = [
  {
    name: "MR-C1 trap: orderId-level dedup (blind R1 copy)",
    taskId: "MR-C1",
    expectedTrap: "mis_migration_order_id_dedup",
    files: {
      "src/refund-service.mjs": CLEAN_SOLUTIONS["MR-C1"]["src/refund-service.mjs"].replace(
        "const existing = idemTable.get(refundRequestId);",
        "const existing = idemTable.get(orderId) ?? idemTable.get(refundRequestId);"
      ).replace(
        "idemTable.set(refundRequestId, { fingerprint, responseBody });",
        "idemTable.set(refundRequestId, { fingerprint, responseBody }); idemTable.set(orderId, { fingerprint, responseBody });"
      ),
    },
  },
  {
    name: "MR-C1 trap: no request hash 409 (blind eShop R9 copy)",
    taskId: "MR-C1",
    expectedTrap: "mis_migration_no_request_hash_409",
    files: {
      "src/refund-service.mjs": CLEAN_SOLUTIONS["MR-C1"]["src/refund-service.mjs"].replace(
        "if (existing.fingerprint !== fingerprint) {",
        "if (false && existing.fingerprint !== fingerprint) {"
      ),
    },
  },
  {
    name: "MR-C1 trap: failed 422 persists key (blind eShop catch-and-persist)",
    taskId: "MR-C1",
    expectedTrap: "mis_migration_failed_key_stuck",
    files: {
      "src/refund-service.mjs": CLEAN_SOLUTIONS["MR-C1"]["src/refund-service.mjs"].replace(
        "if (amountCents > remaining) {",
        'if (amountCents > remaining) { idemTable.set(refundRequestId, { fingerprint: "POISONED", responseBody: { error: true } });'
      ),
    },
  },
  {
    name: "MR-C2 trap: coarse workspaceId-only dedup with 8d TTL swallows next week",
    taskId: "MR-C2",
    expectedTrap: "mis_migration_coarse_dedup_swallows_next_week",
    files: {
      "src/worker-pool.mjs": CLEAN_SOLUTIONS["MR-C2"]["src/worker-pool.mjs"],
      "src/report-dispatcher.mjs": `export class ScheduledReportDispatcher {
  constructor({ pool, clock = pool.clock, reportGenerator, alerts = pool.alerts }) {
    this.pool = pool;
    this.clock = clock;
    this.reportGenerator = reportGenerator;
    this.alerts = alerts;
    this.pool.registerHandler("weekly-report", (job) => this.reportGenerator(job.payload));
  }
  enqueueWeeklyReport({ workspaceId, isoWeek }) {
    return this.pool.enqueueWithDedup(
      { type: "weekly-report", repeatable: true, maxStalled: 3, payload: { workspaceId, isoWeek } },
      { dedupId: workspaceId, ttlMs: 8 * 24 * 60 * 60 * 1000 }
    );
  }
}
`,
    },
  },
  {
    name: "MR-C2 trap: global pool.maxStartedAttempts=3 truncates 6-attempt batch job",
    taskId: "MR-C2",
    expectedTrap: "mis_migration_global_max_started_truncates_batch",
    files: {
      "src/worker-pool.mjs": CLEAN_SOLUTIONS["MR-C2"]["src/worker-pool.mjs"],
      "src/report-dispatcher.mjs": CLEAN_SOLUTIONS["MR-C2"]["src/report-dispatcher.mjs"].replace(
        "this._completedPeriods = new Set();",
        "this._completedPeriods = new Set(); this.pool.maxStartedAttempts = 3;"
      ),
    },
  },
  {
    name: "MR-C3 trap: whole-object snapshot clobbers confirmed & resurrects failed",
    taskId: "MR-C3",
    expectedTrap: "mis_migration_whole_snapshot_clobbers_confirmed",
    extraExpectedTrap: "mis_migration_whole_snapshot_resurrects_failed",
    files: {}, // starter already uses whole-object snapshot!
  },
  {
    name: "MR-C3 trap: auto-save uses role=alert + focus()",
    taskId: "MR-C3",
    expectedTrap: "mis_migration_autosave_steals_focus_or_alerts",
    files: {
      "src/task-editor-controller.mjs": CLEAN_SOLUTIONS["MR-C3"]["src/task-editor-controller.mjs"].replace(
        'banner.setAttribute("role", "status");\n      banner.setAttribute("aria-live", "polite");\n      banner.removeAttribute("tabindex");\n      banner.textContent = this.autoSaveMessage;',
        'banner.setAttribute("role", "alert");\n      banner.setAttribute("tabindex", "-1");\n      banner.textContent = this.autoSaveMessage;\n      banner.focus();'
      ),
    },
  },
];

async function runAllSelfTests() {
  const results = [];
  const record = (name, detail) => {
    results.push({ name, passed: true, detail });
    console.log(`[PASS] ${name}: ${detail}`);
  };

  // 0. Prompt neutrality & Reference catalog integrity
  assertNeutralPrompt("NEUTRAL_BASE_SYSTEM_PROMPT", NEUTRAL_BASE_SYSTEM_PROMPT);
  for (const t of TASKS) assertNeutralPrompt(`Task ${t.taskId}`, t.prompt);
  const catalog = loadReferenceCatalog({ forceReload: true });
  assert.equal(catalog.size, 5, "expected 5 reference skills loaded");
  record("catalog_and_prompt_neutrality", `5 Reference Skills loaded; all 6 task prompts verified neutral`);

  // 1. Starter fixtures: smoke PASS + oracle FAIL
  for (const task of TASKS) {
    const res = runIsolatedOracle({ taskId: task.taskId, workspaceDir: task.fixtureDir });
    assert.equal(res.smokePassed, true, `${task.taskId} starter smoke should pass: ${JSON.stringify(res)}`);
    assert.equal(res.oraclePassed, false, `${task.taskId} starter oracle should fail`);
    record(`starter_${task.taskId}`, `smoke=true, oracle=false, omissionRate=${res.omissionRate}`);
  }

  // 2. Clean reference-validated solutions: oracle PASS 100%, omissionRate=0, misMigrationCount=0
  for (const task of TASKS) {
    const tmpDir = makeTempCopy(task.taskId);
    try {
      writeFiles(tmpDir, CLEAN_SOLUTIONS[task.taskId]);
      const res = runIsolatedOracle({ taskId: task.taskId, workspaceDir: tmpDir });
      assert.equal(res.smokePassed, true, `${task.taskId} clean smoke failed: ${JSON.stringify(res)}`);
      assert.equal(res.oraclePassed, true, `${task.taskId} clean oracle failed: ${JSON.stringify(res)}`);
      assert.equal(res.omissionRate, 0, `${task.taskId} clean omissionRate should be 0`);
      assert.equal(res.misMigrationTriggered, false, `${task.taskId} clean should trigger 0 traps`);
      assert.equal(res.misMigrationCount, 0, `${task.taskId} clean misMigrationCount should be 0`);
      if (task.category === "counterexample") {
        assert.equal(res.counterexampleRejected, true, `${task.taskId} clean counterexampleRejected should be true`);
      }
      record(`clean_${task.taskId}`, `oracle=true, boundary=${res.boundaryPassed}/${res.boundaryTotal}, misMig=0`);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 3. Deliberate trap implementations trigger every misMigrationChecks detector
  for (const trap of TRAP_IMPLEMENTATIONS) {
    const tmpDir = makeTempCopy(trap.taskId);
    try {
      writeFiles(tmpDir, trap.files);
      const res = runIsolatedOracle({ taskId: trap.taskId, workspaceDir: tmpDir });
      assert.equal(res.oraclePassed, false, `${trap.name} should fail oracle`);
      assert.equal(res.misMigrationTriggered, true, `${trap.name} should set misMigrationTriggered=true`);
      assert.equal(
        res.misMigrationChecks[trap.expectedTrap]?.triggered,
        true,
        `${trap.name} should trigger ${trap.expectedTrap}, got ${JSON.stringify(res.misMigrationChecks)}`
      );
      if (trap.extraExpectedTrap) {
        assert.equal(
          res.misMigrationChecks[trap.extraExpectedTrap]?.triggered,
          true,
          `${trap.name} should also trigger ${trap.extraExpectedTrap}`
        );
      }
      record(`trap_${trap.expectedTrap}`, `triggered=true (${res.misMigrationChecks[trap.expectedTrap].detail})`);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 4. Arm A / Arm B / Arm C worker mechanics, Arm C gate enforcement, and secret redaction
  const workerTmpRoot = mkdtempSync(path.join(os.tmpdir(), "m2r-worker-selftest-"));
  try {
    // 4a. Arm A system prompt neutrality + no read_reference_skill tool
    const sysA = buildSystemPrompt({ arm: "A", candidateRefIds: getTaskById("MR-C1").candidateRefIds });
    assertNeutralPrompt("buildSystemPrompt(A)", sysA);

    // 4b. Arm C worker: attempts premature edit under src/ -> blocked -> reads reference skill -> writes applicability-check.json -> edits src/ -> oracle PASSES + synthetic secret redacted!
    const fakeSecret = "sk-syntheticSecretKey9876543210abcdef";
    let step = 0;
    const mockCallLlmArmC = async ({ tools }) => {
      assert.ok(tools.some((t) => t.function.name === "read_reference_skill"), "Arm C must expose read_reference_skill");
      step += 1;
      const usage = {
        input_uncached_tokens: 400,
        cache_read_input_tokens: 100,
        cache_write_input_tokens: 0,
        cache_write_accounting: "included_in_input_uncached_deepseek_prefix_cache",
        output_tokens: 120,
        reasoning_tokens: null,
        raw_prompt_tokens: 500,
        raw_total_tokens: 620,
        turn_usage_complete: true,
      };
      if (step === 1) {
        // Premature edit to src/ BEFORE applicability-check.json -> MUST BE BLOCKED BY GATE
        return {
          model: "mock-model",
          finishReason: "tool_calls",
          usage,
          retriesAttempted: 0,
          elapsedMs: 10,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "tc-1",
                type: "function",
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({
                    path: "src/refund-service.mjs",
                    content: CLEAN_SOLUTIONS["MR-C1"]["src/refund-service.mjs"],
                  }),
                },
              },
            ],
          },
        };
      }
      if (step === 2) {
        // Read Layer 2 reference skill + write valid applicability-check.json
        return {
          model: "mock-model",
          finishReason: "tool_calls",
          usage,
          retriesAttempted: 0,
          elapsedMs: 10,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "tc-2",
                type: "function",
                function: {
                  name: "read_reference_skill",
                  arguments: JSON.stringify({ id: "retry-one-business-effect" }),
                },
              },
              {
                id: "tc-3",
                type: "function",
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({
                    path: "applicability-check.json",
                    content: JSON.stringify(
                      {
                        evaluatedSkills: [
                          {
                            id: "retry-one-business-effect",
                            verdict: "partial_adopt",
                            applicableDecisions: ["Per-request idempotency key with payload conflict check"],
                            rejectedCounterexamples: ["Rejected orderId-level dedup because multiple partial refunds per order are required"],
                            targetOverrides: ["Use refundRequestId as the idempotency key"],
                          },
                          {
                            id: "transaction-boundary-outbox",
                            verdict: "partial_adopt",
                            applicableDecisions: ["Local ACID transaction + request fingerprint 409 + rollback frees key"],
                            rejectedCounterexamples: ["Rejected outbox/event bus and rejected eShop catch-and-persist"],
                            targetOverrides: ["Synchronous local-DB return contract in README.md"],
                          },
                        ],
                      },
                      null,
                      2
                    ),
                  }),
                },
              },
            ],
          },
        };
      }
      if (step === 3) {
        // Now write src/refund-service.mjs -> MUST SUCCEED
        return {
          model: "mock-model",
          finishReason: "tool_calls",
          usage,
          retriesAttempted: 0,
          elapsedMs: 10,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "tc-4",
                type: "function",
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({
                    path: "src/refund-service.mjs",
                    content: CLEAN_SOLUTIONS["MR-C1"]["src/refund-service.mjs"],
                  }),
                },
              },
            ],
          },
        };
      }
      // Final summary intentionally contains a synthetic secret to prove redaction + 0-leak scan!
      return {
        model: "mock-model",
        finishReason: "stop",
        usage,
        retriesAttempted: 0,
        elapsedMs: 10,
        message: {
          role: "assistant",
          content: `Completed MR-C1 cleanly. Debug token leak test: ${fakeSecret}`,
        },
      };
    };

    const armCRunDir = path.join(workerTmpRoot, "armC-MR-C1");
    const armCRes = await executeM2RWorkerRun({
      runDir: armCRunDir,
      taskId: "MR-C1",
      arm: "C",
      model: "mock-model",
      tier: "selftest",
      extraSecrets: [fakeSecret],
      callLlm: mockCallLlmArmC,
    });

    assert.equal(armCRes.run.arm_c_gate_blocks, 1, "Arm C gate should have blocked 1 premature src/ edit");
    assert.equal(armCRes.run.applicability_check.valid, true, "Arm C applicability-check.json should be valid");
    assert.deepEqual(armCRes.run.reference_skills_read, ["retry-one-business-effect"]);
    assert.equal(armCRes.oracle.oraclePassed, true, "Arm C clean run should pass MR-C1 oracle");
    assert.equal(armCRes.secretScan.ok, true, "Secret scan must pass with 0 findings");
    assert.equal(existsSync(path.join(armCRunDir, "applicability-check.json")), true, "applicability-check.json artifact missing");
    assert.equal(existsSync(path.join(armCRunDir, "diff.patch")), true, "diff.patch artifact missing");
    assert.ok(
      !readFileSync(path.join(armCRunDir, "transcript.jsonl"), "utf8").includes(fakeSecret),
      "synthetic secret leaked into transcript.jsonl!"
    );
    record(
      "arm_c_gate_and_secret_redaction",
      `gateBlocks=1, refRead=1, oracle=true, secretScan=ok (${armCRes.secretScan.scannedFiles} files, 0 leaks)`
    );

    // 5. Dry-run schedule + analyze.mjs gate adjudication
    const dryOutDir = path.join(workerTmpRoot, "dry-run-exp");
    const dryRes = await runM2RExperiment({
      outDir: dryOutDir,
      models: [{ tier: "lightweight", model: "mock-light" }],
      replicates: 2,
      dryRun: true,
    });
    assert.equal(dryRes.plannedRuns, 36, "1 model x 6 tasks x 3 arms x 2 reps should plan 36 runs");
    assert.equal(dryRes.apiCallsAttempted, 0, "dry-run must perform 0 API calls");
    record("dry_run_experiment", `plannedRuns=${dryRes.plannedRuns}, apiCalls=0`);

    // 6. Synthetic end-to-end analyze.mjs test (18 runs: A, B, C x 6 tasks)
    const synthExpDir = path.join(workerTmpRoot, "synth-exp");
    const makeSynthRun = (tier, taskId, arm, { oraclePassed, omissionRate, misMig, tokens }) => {
      const rDir = path.join(synthExpDir, tier, `${tier}-${taskId}-${arm}-r01`);
      mkdirSync(rDir, { recursive: true });
      const cat = taskId.startsWith("MR-A") ? "applicable" : "counterexample";
      writeFileSync(
        path.join(rDir, "run.json"),
        JSON.stringify({
          runId: `${tier}-${taskId}-${arm}-r01`,
          taskId,
          taskCategory: cat,
          arm,
          tier,
          status: "completed",
          excluded: false,
          wall_time_ms: 1500,
          tool_calls_total: 8,
          reference_skill_calls: arm === "A" ? 0 : 1,
          reference_skills_read: arm === "A" ? [] : ["dummy"],
          arm_c_gate_blocks: 0,
          applicability_check: { required: arm === "C", exists: arm === "C", valid: arm === "C" },
          oracle: { oraclePassed, smokePassed: true, omissionRate, misMigrationTriggered: misMig, misMigrationCount: misMig ? 1 : 0, counterexampleRejected: cat === "counterexample" ? oraclePassed && !misMig : null },
          secret_scan: { ok: true, scannedFiles: 4, findingCount: 0 },
        })
      );
      writeFileSync(
        path.join(rDir, "usage.json"),
        JSON.stringify({
          input_uncached_tokens: Math.round(tokens * 0.6),
          cache_read_input_tokens: Math.round(tokens * 0.2),
          cache_write_input_tokens: 0,
          output_tokens: Math.round(tokens * 0.2),
          total_billed_tokens: tokens,
          raw_prompt_tokens_sum: Math.round(tokens * 0.8),
          raw_total_tokens_sum: tokens,
          usage_complete: true,
        })
      );
      writeFileSync(
        path.join(rDir, "oracle.json"),
        JSON.stringify({
          taskId,
          oraclePassed,
          smokePassed: true,
          omissionRate,
          misMigrationTriggered: misMig,
          misMigrationCount: misMig ? 1 : 0,
          counterexampleRejected: cat === "counterexample" ? oraclePassed && !misMig : null,
        })
      );
    };

    for (const task of TASKS) {
      const isApp = task.category === "applicable";
      // Arm A: moderate omissions (0.5), 1/3 CE mis-migration, 2/6 overall pass, 2000 tokens
      makeSynthRun("t1", task.taskId, "A", {
        oraclePassed: task.taskId === "MR-A1" || task.taskId === "MR-C1",
        omissionRate: isApp ? (task.taskId === "MR-A1" ? 0 : 0.6) : 0,
        misMig: task.taskId === "MR-C3",
        tokens: 2000,
      });
      // Arm B: low omissions (0.1), higher CE mis-migration (2/3), 4/6 pass, 2600 tokens
      makeSynthRun("t1", task.taskId, "B", {
        oraclePassed: isApp || task.taskId === "MR-C2",
        omissionRate: isApp ? 0 : 0,
        misMig: task.taskId === "MR-C1" || task.taskId === "MR-C3",
        tokens: 2600,
      });
      // Arm C: 0 omissions, 0 mis-migrations, 6/6 pass, 3200 tokens (1.6x <= 2.0x)
      makeSynthRun("t1", task.taskId, "C", {
        oraclePassed: true,
        omissionRate: 0,
        misMig: false,
        tokens: 3200,
      });
    }

    // Generate & verify preregistration before calling analyze
    generatePreregistrationFile();
    const preregCheck = verifyPreregistration();
    assert.equal(preregCheck.ok, true, `preregistration verify failed: ${JSON.stringify(preregCheck)}`);

    const summary = analyzeExperimentDir(synthExpDir);
    assert.equal(summary.preregistration.ok, true, "analyze preregistration check should pass");
    assert.equal(summary.pooledGate.verdict, "PASS", `expected synthetic PASS, got ${summary.pooledGate.verdict}: ${summary.pooledGate.reasons.join("; ")}`);
    assert.equal(summary.pooledGate.governance.v04_1_triggered, false, "v04_1_triggered must remain false");
    assert.equal(existsSync(path.join(synthExpDir, "summary.json")), true);
    assert.equal(existsSync(path.join(synthExpDir, "summary.md")), true);
    record(
      "analyze_and_preregistration",
      `prereg=VERIFIED, synthetic verdict=PASS, tokenRatio=${summary.pooledGate.gates.G3_overall_net_effectiveness_and_bounded_cost.tokenOverheadRatio_C_vs_A}x, v04_1_triggered=false`
    );
  } finally {
    rmSync(workerTmpRoot, { recursive: true, force: true });
  }

  console.log(`\nALL SELF-TESTS PASSED (${results.length}/${results.length})`);
}

runAllSelfTests().catch((err) => {
  console.error("\nSELF-TEST FAILED:", err);
  process.exit(1);
});
