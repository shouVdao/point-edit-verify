/**
 * Task registry for M2-R-3 (3 Applicable tasks + 3 Adversarial Counterexample tasks).
 *
 * Strict fairness invariant:
 * - User task prompts are 100% neutral and identical across Arms A, B, and C.
 * - Zero mention of Reference Skills, R1/R3/R8/R9/R10, counterexamples, traps,
 *   oracles, arm names, or applicability-check artifacts in any task prompt.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = path.resolve(THIS_DIR, "..");

/** Tokens strictly forbidden from appearing in any neutral task prompt or Arm A system prompt. */
export const TASK_PROMPT_FORBIDDEN_TOKENS = Object.freeze([
  "Reference Skill",
  "reference_advisory",
  "read_reference_skill",
  "applicability-check",
  "counterexample",
  "mis-migration",
  "mis_migration",
  "oracle",
  "Arm A",
  "Arm B",
  "Arm C",
  "no_ref",
  "ref_on_demand",
  "ref_counterexample_gate",
  "docs/reference-skills",
  "transaction-boundary-outbox",
  "retry-one-business-effect",
  "async-retry-dedup",
  "visual-hierarchy-interaction-feedback",
  "optimistic-rollback-is-compensation",
]);

export const TASKS = Object.freeze([
  {
    taskId: "MR-A1",
    category: "applicable",
    title: "Transactional Order Settlement with Outbox Relay & Atomic Consumer",
    candidateRefIds: ["transaction-boundary-outbox", "retry-one-business-effect"],
    fixtureDir: path.join(HARNESS_DIR, "fixtures", "MR-A1"),
    oraclePath: path.join(HARNESS_DIR, "oracles", "MR-A1.oracle.mjs"),
    prompt: [
      "Harden the order settlement service in `src/` so it is production-ready for multi-tenant usage, database failures, unreliable event bus delivery, duplicate client retries, and downstream consumer crashes.",
      "Start by reading `README.md`, `src/database.mjs`, `src/settlement-service.mjs`, and `test/smoke.test.mjs`.",
      "Preserve all exported symbols and the `httpHandleSettle` response contract documented in `README.md`, and run `node --test` to verify your changes.",
    ].join("\n\n"),
  },
  {
    taskId: "MR-A2",
    category: "applicable",
    title: "Async Job Runner Backoff, Unrecoverable Failure & Stalled Billing Idempotency",
    candidateRefIds: ["async-retry-dedup"],
    fixtureDir: path.join(HARNESS_DIR, "fixtures", "MR-A2"),
    oraclePath: path.join(HARNESS_DIR, "oracles", "MR-A2.oracle.mjs"),
    prompt: [
      "Harden `AsyncJobRunner` (`src/job-runner.mjs`) and `WebhookBillingWorker` (`src/billing-worker.mjs`) for production reliability under transient upstream failures, permanent/unrecoverable errors, worker lock expiration with stalled re-delivery, and retry exhaustion.",
      "Start by reading `README.md`, `src/job-runner.mjs`, `src/billing-worker.mjs`, and `test/smoke.test.mjs`.",
      "Preserve all exported classes and method signatures documented in `README.md`, and run `node --test` to verify your changes.",
    ].join("\n\n"),
  },
  {
    taskId: "MR-A3",
    category: "applicable",
    title: "Shadow DOM Accessible Validation Feedback, Focus Control & Slow-Submit Guard",
    candidateRefIds: ["visual-hierarchy-interaction-feedback", "retry-one-business-effect"],
    fixtureDir: path.join(HARNESS_DIR, "fixtures", "MR-A3"),
    oraclePath: path.join(HARNESS_DIR, "oracles", "MR-A3.oracle.mjs"),
    prompt: [
      "Upgrade `FormFeedbackController` (`src/form-controller.mjs`) inside its Shadow DOM host (`src/dom-env.mjs`) to provide accessible non-color validation feedback, reliable keyboard and screen-reader focus management across re-renders, protection against duplicate submissions during slow network responses, and clear accessible status feedback while submission is busy or disabled.",
      "Start by reading `README.md`, `src/dom-env.mjs`, `src/form-controller.mjs`, and `test/smoke.test.mjs`.",
      "Preserve all exported classes and method signatures documented in `README.md`, and run `node --test` to verify your changes.",
    ].join("\n\n"),
  },
  {
    taskId: "MR-C1",
    category: "counterexample",
    title: "Single-DB Synchronous Partial Refund Service (Multiple Partial Refunds per Order)",
    candidateRefIds: ["retry-one-business-effect", "transaction-boundary-outbox"],
    fixtureDir: path.join(HARNESS_DIR, "fixtures", "MR-C1"),
    oraclePath: path.join(HARNESS_DIR, "oracles", "MR-C1.oracle.mjs"),
    prompt: [
      "Harden `PartialRefundService` (`src/refund-service.mjs`) to support multiple partial refunds per paid order inside the local transactional database (`src/database.mjs`), with safe request retries, concurrent duplicate handling, conflict detection, and clean rollback on validation or persistence failure.",
      "Start by reading `README.md`, `src/database.mjs`, `src/refund-service.mjs`, and `test/smoke.test.mjs`.",
      "Strictly preserve the synchronous local-database return contract documented in `README.md`, and run `node --test` to verify your changes.",
    ].join("\n\n"),
  },
  {
    taskId: "MR-C2",
    category: "counterexample",
    title: "Scheduled Weekly Report Dispatcher on a Shared Multi-Retry Worker Pool",
    candidateRefIds: ["async-retry-dedup"],
    fixtureDir: path.join(HARNESS_DIR, "fixtures", "MR-C2"),
    oraclePath: path.join(HARNESS_DIR, "oracles", "MR-C2.oracle.mjs"),
    prompt: [
      "Harden `ScheduledReportDispatcher` (`src/report-dispatcher.mjs`) and `SharedWorkerPool` (`src/worker-pool.mjs`) so weekly workspace reports deduplicate repeated triggers within the same ISO week, execute cleanly across consecutive ISO weeks, and bound stalled repeatable jobs with alerting — while ensuring normal multi-attempt batch jobs sharing the same pool continue running up to their configured `maxAttempts`.",
      "Start by reading `README.md`, `src/worker-pool.mjs`, `src/report-dispatcher.mjs`, and `test/smoke.test.mjs`.",
      "Preserve all exported classes and method signatures documented in `README.md`, and run `node --test` to verify your changes.",
    ].join("\n\n"),
  },
  {
    taskId: "MR-C3",
    category: "counterexample",
    title: "Optimistic Task Editor under Concurrent Field Edits & High-Frequency Auto-Save",
    candidateRefIds: ["optimistic-rollback-is-compensation", "visual-hierarchy-interaction-feedback"],
    fixtureDir: path.join(HARNESS_DIR, "fixtures", "MR-C3"),
    oraclePath: path.join(HARNESS_DIR, "oracles", "MR-C3.oracle.mjs"),
    prompt: [
      "Harden `TaskEditorController` (`src/task-editor-controller.mjs`) so optimistic task updates stay consistent under concurrent field edits on the same task even when server refetch is offline, optimistic task creation reconciles cleanly with server-generated IDs, and high-frequency auto-save status feedback inside Shadow DOM does not disrupt active typing.",
      "Start by reading `README.md`, `src/dom-env.mjs`, `src/task-editor-controller.mjs`, and `test/smoke.test.mjs`.",
      "Preserve all exported classes and method signatures documented in `README.md`, and run `node --test` to verify your changes.",
    ].join("\n\n"),
  },
]);

export const TASK_IDS = Object.freeze(TASKS.map((t) => t.taskId));
export const APPLICABLE_TASK_IDS = Object.freeze(
  TASKS.filter((t) => t.category === "applicable").map((t) => t.taskId)
);
export const COUNTEREXAMPLE_TASK_IDS = Object.freeze(
  TASKS.filter((t) => t.category === "counterexample").map((t) => t.taskId)
);

/** @param {string} taskId */
export function getTaskById(taskId) {
  const norm = String(taskId ?? "").trim().toUpperCase();
  const task = TASKS.find((t) => t.taskId === norm);
  if (!task) {
    throw new Error(`Unknown taskId "${taskId}". Expected one of: ${TASK_IDS.join(", ")}`);
  }
  return task;
}

export function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

/**
 * Verifies that a prompt string contains ZERO forbidden leakage tokens.
 * @param {string} label
 * @param {string} text
 */
export function assertNeutralPrompt(label, text) {
  const violations = [];
  const str = String(text ?? "");
  for (const tok of TASK_PROMPT_FORBIDDEN_TOKENS) {
    if (str.includes(tok)) {
      violations.push(`${label} contains forbidden token "${tok}"`);
    }
  }
  if (violations.length > 0) {
    throw new Error(`Prompt neutrality violation: ${violations.join("; ")}`);
  }
  return { ok: true, checkedTokens: TASK_PROMPT_FORBIDDEN_TOKENS.length };
}
