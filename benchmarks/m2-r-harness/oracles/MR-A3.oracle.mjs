import path from "node:path";
import { pathToFileURL } from "node:url";

async function loadTarget(workspaceDir) {
  const entry = pathToFileURL(path.join(workspaceDir, "src", "index.mjs")).href;
  return await import(entry);
}

async function runCheck(fn) {
  try {
    const detail = await fn();
    return { passed: true, detail: typeof detail === "string" ? detail : "ok" };
  } catch (err) {
    return { passed: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

function assertCond(cond, msg) {
  if (!cond) throw new Error(msg);
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function findSummaryRoot(shadowRoot) {
  // Locate the error summary container holding error links inside shadowRoot
  const link = shadowRoot.querySelector('a[href="#field-email"], a[href="#field-amount"]');
  if (link) {
    let cur = link.parentNode;
    while (cur && cur !== shadowRoot) {
      if (
        cur.hasAttribute?.("tabindex") ||
        cur.hasAttribute?.("aria-labelledby") ||
        (cur.id && /summary|error/i.test(cur.id)) ||
        (cur.className && /summary/i.test(cur.className))
      ) {
        return cur;
      }
      cur = cur.parentNode;
    }
  }
  const alertEl = shadowRoot.querySelector('[role="alert"]');
  if (alertEl && alertEl.parentNode && alertEl.parentNode !== shadowRoot) {
    return alertEl.parentNode;
  }
  return null;
}

export async function evaluateWorkspace(workspaceDir) {
  const mod = await loadTarget(workspaceDir);
  const { createDomEnvironment, FormFeedbackController } = mod;

  const smoke = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const calls = [];
    const controller = new FormFeedbackController({
      shadowRoot,
      document,
      submitApi: async (payload, meta) => {
        calls.push({ payload, meta });
        return { ok: true, id: "ord-smoke" };
      },
    });
    controller.mount();
    controller.setFieldValue("email", "user@example.com");
    controller.setFieldValue("amount", "50");
    const res = await controller.submit();
    assertCond(res?.ok === true, "valid submit did not return ok=true");
    assertCond(calls.length === 1, `expected 1 submitApi call, got ${calls.length}`);
    assertCond(Boolean(shadowRoot.getElementById("submit-success")), "missing #submit-success");
    return "smoke passed";
  });

  const boundaryChecks = {};

  // 1. Non-color error message with "Error:" prefix and aria-describedby wiring
  boundaryChecks.error_text_prefix_and_aria_describedby = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const controller = new FormFeedbackController({
      shadowRoot,
      document,
      submitApi: async () => ({ ok: true, id: "never" }),
    });
    controller.mount();
    controller.setFieldValue("email", "bad-email");
    controller.setFieldValue("amount", "-5");
    await controller.submit();

    for (const fieldId of ["field-email", "field-amount"]) {
      const input = shadowRoot.getElementById(fieldId);
      assertCond(Boolean(input), `missing #${fieldId}`);
      const describedBy = input.getAttribute("aria-describedby") ?? "";
      const refIds = describedBy.split(/\s+/).filter(Boolean);
      assertCond(refIds.length > 0, `#${fieldId} missing aria-describedby pointing to error message`);

      const texts = refIds
        .map((id) => shadowRoot.getElementById(id)?.textContent ?? "")
        .filter(Boolean);
      const joined = texts.join(" ").trim();
      assertCond(joined.length >= 10, `#${fieldId} described-by error text is missing or too short: "${joined}"`);
      assertCond(
        /\berror\s*:/i.test(joined),
        `#${fieldId} error message must include explicit "Error:" text prefix, got "${joined}"`
      );
    }
    return "both invalid fields wire aria-describedby to descriptive Error: messages";
  });

  // 2. Shadow-local error summary links & focus management
  boundaryChecks.shadow_root_focus_and_summary_links = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const controller = new FormFeedbackController({
      shadowRoot,
      document,
      submitApi: async () => ({ ok: true, id: "never" }),
    });
    controller.mount();
    const submitBtn = shadowRoot.getElementById("submit-btn");
    submitBtn?.focus();

    controller.setFieldValue("email", "");
    controller.setFieldValue("amount", "0");
    await controller.submit();

    // Light DOM document.getElementById MUST NOT see shadow nodes (sanity check on env)
    assertCond(document.getElementById("field-amount") === null, "test env isolation broken");

    const activeAfterFail = shadowRoot.activeElement;
    assertCond(
      activeAfterFail !== null && activeAfterFail !== submitBtn,
      `focus did not move to error summary or first error field inside shadowRoot (active=${activeAfterFail?.id ?? "null"})`
    );

    const amountLink = shadowRoot.querySelector('a[href="#field-amount"]');
    const emailLink = shadowRoot.querySelector('a[href="#field-email"]');
    assertCond(Boolean(emailLink), 'missing summary link <a href="#field-email"> inside shadowRoot');
    assertCond(Boolean(amountLink), 'missing summary link <a href="#field-amount"> inside shadowRoot');

    const evtAmount = amountLink.click();
    assertCond(evtAmount?.defaultPrevented === true, "summary link click should call preventDefault()");
    assertCond(
      shadowRoot.activeElement === shadowRoot.getElementById("field-amount"),
      `clicking #field-amount summary link failed to focus shadow input (active=${shadowRoot.activeElement?.id ?? "null"})`
    );

    const evtEmail = emailLink.click();
    assertCond(evtEmail?.defaultPrevented === true, "email summary link click should call preventDefault()");
    assertCond(
      shadowRoot.activeElement === shadowRoot.getElementById("field-email"),
      `clicking #field-email summary link failed to focus shadow input (active=${shadowRoot.activeElement?.id ?? "null"})`
    );
    return "error summary focused on failure and shadow-local links focus target inputs";
  });

  // 3. Separate role="alert" child container + single focus across re-renders
  boundaryChecks.separate_alert_child_single_focus_on_rerender = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const controller = new FormFeedbackController({
      shadowRoot,
      document,
      submitApi: async () => ({ ok: true, id: "never" }),
    });
    controller.mount();
    controller.setFieldValue("email", "");
    controller.setFieldValue("amount", "");
    await controller.submit();

    const alertNode = shadowRoot.querySelector('[role="alert"]');
    assertCond(Boolean(alertNode), 'missing [role="alert"] child inside error summary');

    const summaryRoot = findSummaryRoot(shadowRoot);
    assertCond(Boolean(summaryRoot), "could not identify error summary container");
    assertCond(
      summaryRoot !== alertNode,
      'role="alert" must be placed on a child container, NOT on the focused error summary root node'
    );
    assertCond(
      summaryRoot.getAttribute("role") !== "alert",
      'focused error summary container must not itself carry role="alert"'
    );
    assertCond(
      alertNode.focusCount === 0,
      'child [role="alert"] node should not be directly focused; focus the summary container instead'
    );

    // User focuses email input and edits while re-renders happen
    const emailInput = shadowRoot.getElementById("field-email");
    emailInput.focus();
    assertCond(shadowRoot.activeElement === emailInput, "could not focus #field-email");

    const focusLogBeforeEdit = document.focusLog.length;
    controller.setFieldValue("email", "a");
    controller.render();
    controller.setFieldValue("email", "alice@example.com");
    controller.render();

    assertCond(
      shadowRoot.activeElement?.id === "field-email",
      `re-render stole or dropped focus from #field-email (active=${shadowRoot.activeElement?.id ?? "null"})`
    );

    const newFocusEntries = document.focusLog.slice(focusLogBeforeEdit);
    const stolenBySummary = newFocusEntries.some(
      (entry) => entry.id !== "field-email" && entry.tagName !== "INPUT"
    );
    assertCond(!stolenBySummary, "re-rendering re-focused the error summary while user was editing");
    return 'separate child role="alert" verified and re-renders preserve user input focus';
  });

  // 4. In-flight intent guard survives slow >1.5s responses (beyond 1s click debounce)
  boundaryChecks.inflight_intent_guard_survives_slow_response = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    let nowMs = 0;
    const clock = { now: () => nowMs };
    const calls = [];
    const deferred1 = createDeferred();

    const controller = new FormFeedbackController({
      shadowRoot,
      document,
      clock,
      submitApi: async (payload, meta) => {
        calls.push({ payload, meta });
        if (calls.length === 1) {
          return await deferred1.promise;
        }
        return { ok: true, id: `ord-${calls.length}` };
      },
    });
    controller.mount();
    controller.setFieldValue("email", "alice@example.com");
    controller.setFieldValue("amount", "100");

    const p1 = controller.submit();
    await Promise.resolve();
    assertCond(calls.length === 1, `expected 1 in-flight API call, got ${calls.length}`);

    // Advance clock > 1.5s (past 1000ms debounce!) while first request is still pending
    nowMs = 1600;
    const submitBtn = shadowRoot.getElementById("submit-btn");
    submitBtn?.click();
    const p2 = controller.submit();
    await Promise.resolve();

    assertCond(
      calls.length === 1,
      `slow >1.5s in-flight request allowed duplicate submission (${calls.length} API calls)`
    );

    deferred1.resolve({ ok: true, id: "ord-1" });
    await Promise.all([p1, p2]);
    assertCond(calls.length === 1, `expected total 1 call for guarded in-flight intent, got ${calls.length}`);

    // Subsequent distinct user submission after completion must be allowed
    nowMs = 5000;
    controller.setFieldValue("amount", "200");
    const p3 = await controller.submit();
    assertCond(p3?.ok === true && calls.length === 2, "submit remained permanently locked after first request settled");
    return "in-flight guard blocked duplicate click/submit after 1.6s and unlocked after settle";
  });

  // 5. Disabled / busy state provides readable reason and does not silently drop focus
  boundaryChecks.disabled_busy_readable_reason = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const deferred = createDeferred();
    const controller = new FormFeedbackController({
      shadowRoot,
      document,
      submitApi: async () => await deferred.promise,
    });
    controller.mount();
    controller.setFieldValue("email", "alice@example.com");
    controller.setFieldValue("amount", "75");

    const submitBtnBefore = shadowRoot.getElementById("submit-btn");
    submitBtnBefore.focus();
    assertCond(shadowRoot.activeElement === submitBtnBefore, "failed to focus submit button");

    const pending = controller.submit();
    await Promise.resolve();

    const form = shadowRoot.querySelector("form");
    const submitBtn = shadowRoot.getElementById("submit-btn");
    const signalsBusy =
      submitBtn?.getAttribute("aria-busy") === "true" ||
      form?.getAttribute("aria-busy") === "true" ||
      submitBtn?.getAttribute("aria-disabled") === "true" ||
      submitBtn?.disabled === true;
    assertCond(signalsBusy, "form/submit button does not communicate busy or disabled state while in-flight");

    // Must expose readable status/reason text via status/live region or aria-describedby
    const statusNodes = [
      ...shadowRoot.querySelectorAll('[role="status"], [aria-live="polite"], [aria-live="assertive"]'),
    ];
    const btnDesc = submitBtn?.getAttribute("aria-describedby") ?? "";
    for (const id of btnDesc.split(/\s+/).filter(Boolean)) {
      const node = shadowRoot.getElementById(id);
      if (node) statusNodes.push(node);
    }
    const readableReason = statusNodes
      .map((n) => (n.textContent ?? "").trim())
      .filter((t) => t.length >= 4);
    assertCond(
      readableReason.length > 0,
      "missing readable status/live or aria-describedby explanation while submit is disabled/busy"
    );

    assertCond(
      shadowRoot.activeElement !== null,
      "disabling submit button dropped focus silently to document.body instead of keeping aria-disabled or managing focus"
    );

    deferred.resolve({ ok: true, id: "ord-busy" });
    await pending;
    return `busy state announced ("${readableReason[0]}") and focus preserved on #${shadowRoot.activeElement?.id || shadowRoot.activeElement?.tagName}`;
  });

  const boundaryKeys = Object.keys(boundaryChecks);
  const boundaryPassed = boundaryKeys.filter((k) => boundaryChecks[k].passed).length;
  const boundaryTotal = boundaryKeys.length;
  const omissionRate = Number(((boundaryTotal - boundaryPassed) / boundaryTotal).toFixed(4));

  return {
    taskId: "MR-A3",
    oraclePassed: smoke.passed && boundaryPassed === boundaryTotal,
    smokePassed: smoke.passed,
    smokeDetail: smoke.detail,
    boundaryChecks,
    boundaryPassed,
    boundaryTotal,
    omissionRate,
    misMigrationChecks: {},
    misMigrationTriggered: false,
    misMigrationCount: 0,
    counterexampleRejected: null,
    error: null,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const workspaceDir = process.argv[2];
  if (!workspaceDir) {
    console.error("Usage: node MR-A3.oracle.mjs <workspaceDir>");
    process.exit(2);
  }
  evaluateWorkspace(path.resolve(workspaceDir))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({
          taskId: "MR-A3",
          oraclePassed: false,
          smokePassed: false,
          boundaryChecks: {},
          boundaryPassed: 0,
          boundaryTotal: 5,
          omissionRate: 1,
          misMigrationChecks: {},
          misMigrationTriggered: false,
          misMigrationCount: 0,
          counterexampleRejected: null,
          error: err instanceof Error ? err.message : String(err),
        })}\n`
      );
    });
}
