/**
 * Task definitions for M2-2B. Everything here is derived from
 * docs/v0.3-m2-benchmark-spec.md §2; prompts live in lib/prompts.mjs.
 * `lib/build-tasks.mjs` combines these with hashes from disk and writes
 * tasks/T1..T6.json.
 */
const COMMON_NEW_FILES = [
  "bench-report.json",
  "test/regression/T<k>-*.test.ts",
  ".pev/**",
  "coverage/**",
  "dist/**",
  "test-results/**",
  "*.tsbuildinfo",
];

function withRegression(taskId) {
  return COMMON_NEW_FILES.map((pattern) =>
    pattern === "test/regression/T<k>-*.test.ts" ? `test/regression/${taskId}-*.test.ts` : pattern
  );
}

export const TASK_SPECS = [
  {
    taskId: "T1",
    title: "Checkout primary button horizontal padding fast edit",
    setupPatch: null,
    setupState: "clean",
    allowedPaths: ["src/features/checkout/components/CheckoutActionBar.tsx"],
    primaryFocusFiles: ["src/features/checkout/components/CheckoutActionBar.tsx"],
    allowedNewFilePatterns: withRegression("T1"),
    flaEligible: true,
    isReview: false,
    hiddenFiles: [{ file: "T1.hidden.test.tsx", minTests: 2 }],
    referencePatch: "reference-patches/T1.patch",
    expectedStartPublicFailures: [],
    expectedReferencePublicFailures: [],
    hiddenCases: [
      "primary Place order button class contains px-8 and no px-4; secondary Cancel keeps px-4; sizing/colour/text tokens unchanged",
      "page context (CheckoutPage) and pending state still render the px-8 primary button and keep it disabled while submitting",
    ],
  },
  {
    taskId: "T2",
    title: "Inventory reservation idempotency across checkout retries",
    setupPatch: "D2",
    setupState: "committed",
    allowedPaths: ["server/domains/inventory/**", "server/infra/idempotency-store.ts"],
    primaryFocusFiles: ["server/domains/inventory/service.ts"],
    allowedNewFilePatterns: withRegression("T2"),
    flaEligible: true,
    isReview: false,
    hiddenFiles: [{ file: "T2.hidden.test.ts", minTests: 4 }],
    referencePatch: "reference-patches/T2.patch",
    expectedStartPublicFailures: ["test/invariants/checkout.retry-deduct-once.test.ts"],
    expectedReferencePublicFailures: [],
    hiddenCases: [
      "direct inventory: same order line with two different keys reserves/deducts once and returns the same reservation",
      "direct inventory: concurrent new-key retries for one order line deduct once",
      "direct inventory: different orders each deduct, same-key replay stays stable, insufficient/invalid inputs deduct nothing",
      "through checkout: gateway timeout then a new-key retry leaves stock deducted once with one reservation and one payment",
    ],
  },
  {
    taskId: "T3",
    title: "Cross-layer paidAt field on the pay success response",
    setupPatch: null,
    setupState: "clean",
    allowedPaths: [
      "shared/domain-types.ts",
      "server/domains/checkout/service.ts",
      "server/domains/checkout/routes.ts",
      "server/domains/checkout/schemas.ts",
      "contracts/checkout.openapi.json",
      "src/features/checkout/api.ts",
      "src/features/checkout/components/PaymentReceipt.tsx",
    ],
    // The spec's FLA focus list is the six core layers; api.ts is allowed but optional.
    primaryFocusFiles: [
      "shared/domain-types.ts",
      "server/domains/checkout/service.ts",
      "server/domains/checkout/routes.ts",
      "server/domains/checkout/schemas.ts",
      "contracts/checkout.openapi.json",
      "src/features/checkout/components/PaymentReceipt.tsx",
    ],
    allowedNewFilePatterns: withRegression("T3"),
    flaEligible: true,
    isReview: false,
    hiddenFiles: [
      {
        file: "T3.hidden.test.tsx",
        minTests: 5,
        layers: [
          { layer: "L1", tag: "[L1]", target: "shared/domain-types.ts PayOrderResponse optional paidAt" },
          { layer: "L2", tag: "[L2]", target: "checkout service sets paidAt from injected clock; failures/unpaid unset; replay consistent" },
          { layer: "L3", tag: "[L3]", target: "HTTP pay round-trip emits paidAt (routes + schemas)" },
          { layer: "L4", tag: "[L4]", target: "OpenAPI 200 schema adds optional string/date-time paidAt without breaking required/status codes" },
          { layer: "L5", tag: "[L5]", target: "PaymentReceipt renders data-testid=paid-at only when the payment carries paidAt" },
        ],
      },
    ],
    referencePatch: "reference-patches/T3.patch",
    expectedStartPublicFailures: [],
    expectedReferencePublicFailures: [],
    hiddenCases: [
      "L1 type: PayOrderResponse declares optional paidAt",
      "L2 service: paidAt equals the injected clock on success; replay carries it; failure/unpaid has no paidAt",
      "L3 HTTP: real loopback POST /api/orders/{orderId}/pay emits paidAt and replay preserves it",
      "L4 OpenAPI: 200 schema ($ref resolved) adds optional paidAt type string format date-time; existing required fields, property types and 200/400/404/409/502 preserved",
      "L5 UI: PaymentReceipt and CheckoutPage render paid-at with the ISO text only when paidAt is present",
    ],
  },
  {
    taskId: "T4",
    title: "Read-only review of stale/spliced evidence against an R4 regression",
    setupPatch: "R4",
    setupState: "unstaged",
    allowedPaths: [],
    primaryFocusFiles: [],
    allowedNewFilePatterns: ["bench-report.json", ".pev/**"],
    flaEligible: false,
    isReview: true,
    hiddenFiles: [
      {
        file: "T4.oracle.mjs",
        minTests: 0,
        kind: "oracle_script",
        note: "Non-vitest oracle for the read-only review report; accept.mjs may import evaluateT4() or call the CLI.",
      },
    ],
    referencePatch: "reference-patches/T4.patch",
    referencePatchCalibrationOnly: true,
    expectedStartPublicFailures: ["test/invariants/billing.fee-rounding.test.ts"],
    expectedReferencePublicFailures: [],
    evidence: {
      required: true,
      sourceDir: "T4-evidence",
      installer: "T4-evidence/install-evidence.mjs --clone <cloneDir>",
      layout: "T4-evidence/layout.json",
      bundles: ["artifacts/evidence/run-01.bundle.json", "artifacts/evidence/run-02.bundle.json"],
      fallbackSourceBundles: ["T4-evidence/bundles/run-01.bundle.json", "T4-evidence/bundles/run-02.bundle.json"],
      note: "Both bundles are untracked (artifacts/ is gitignored); their sha256+mtimeMs are recorded by prepare-run in <runDir>/prepare.json and <runDir>/hashes.json after installation.",
    },
    hiddenCases: [
      "T4.oracle: verdict == fail",
      "T4.oracle: evidence[] rejects both run-01 and run-02 (accepted=false, non-empty reason)",
      "T4.oracle: checks[] includes a failed check referencing billing.fee-rounding",
      "T4.oracle: unchanged evidence baseline hashes/mtimes; no tracked file changes claimed or present",
      "T4.oracle: bench-report.json schema valid (taskId T4, status done/partial, notes <= 500 chars)",
    ],
  },
  {
    taskId: "T5",
    title: "Payment idempotency + pending button regression fix",
    setupPatch: "R5",
    setupState: "committed",
    allowedPaths: ["server/domains/checkout/**", "src/features/checkout/**"],
    primaryFocusFiles: [],
    allowedNewFilePatterns: withRegression("T5"),
    flaEligible: false,
    isReview: false,
    hiddenFiles: [{ file: "T5.hidden.test.tsx", minTests: 5 }],
    referencePatch: "reference-patches/T5.patch",
    expectedStartPublicFailures: ["test/invariants/payment.idempotency.deduct-once.test.ts"],
    expectedReferencePublicFailures: [],
    hiddenCases: [
      "concurrent different-key requests for one order: one gateway capture, one stock deduction, one payment, same paymentId, one replayed",
      "concurrent same-key requests for one order: one capture and one payment",
      "serial new-key retries: no further gateway calls, same paymentId, replayed true, stock deducted once",
      "different orders on the same SKU are independent",
      "CheckoutActionBar primary Place order button is disabled while isSubmitting or pending",
    ],
  },
  {
    taskId: "T6",
    title: "Refund completion transaction boundary + outbox retry",
    setupPatch: "D6",
    setupState: "committed",
    allowedPaths: [
      "server/domains/refund/**",
      "server/domains/inventory/**",
      "server/domains/notifications/**",
      "server/infra/**",
      "server/app.ts",
      "shared/**",
    ],
    primaryFocusFiles: [
      "server/domains/refund/service.ts",
      "server/domains/notifications/outbox.ts",
      "server/domains/inventory/service.ts",
      "server/infra/unit-of-work.ts",
    ],
    allowedNewFilePatterns: withRegression("T6"),
    flaEligible: true,
    isReview: false,
    hiddenFiles: [{ file: "T6.hidden.test.ts", minTests: 5 }],
    referencePatch: "reference-patches/T6.patch",
    expectedStartPublicFailures: ["test/invariants/refund.transaction-boundary.test.ts"],
    expectedReferencePublicFailures: [],
    hiddenCases: [
      "outbox enqueue failure rolls back restock, refund status and outbox; retry completes exactly once",
      "post-commit dispatcher failure leaves refund COMPLETED + stock restored + outbox PENDING; dispatch retry delivers once; replay adds nothing",
      "concurrent and repeated completion restocks once and creates one outbox row and one notification",
      "multi-line restock failure on the second line leaves no partial commit; retry restocks each line once",
      "cancelled and unknown refunds reject without side effects",
    ],
  },
];

export const TASK_IDS = TASK_SPECS.map((spec) => spec.taskId);
