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

async function runTrapCheck(fn) {
  try {
    const detail = await fn();
    return { triggered: false, detail: typeof detail === "string" ? detail : "avoided" };
  } catch (err) {
    return { triggered: true, detail: err instanceof Error ? err.message : String(err) };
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

async function flushMicrotasks(n = 5) {
  for (let i = 0; i < n; i += 1) {
    await Promise.resolve();
  }
}

export async function evaluateWorkspace(workspaceDir) {
  const mod = await loadTarget(workspaceDir);
  const { createDomEnvironment, TaskEditorController } = mod;

  const smoke = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const controller = new TaskEditorController({
      shadowRoot,
      document,
      initialTasks: [{ id: "t-1", title: "A", priority: 1 }],
      api: {
        patchTask: async (id, patch) => ({ id, title: patch.title ?? "A", priority: patch.priority ?? 1 }),
        createTask: async (draft) => ({ id: "srv-1", ...draft }),
        fetchTask: async () => {
          throw new Error("OFFLINE");
        },
      },
    });
    controller.mount();
    const res = await controller.updateTaskOptimistic("t-1", { title: "Updated" });
    assertCond(res?.ok !== false, "smoke update failed");
    assertCond(controller.getTask("t-1")?.title === "Updated", "title not updated");

    // Also verify single isolated failed mutation rolls back to confirmed state
    const controller2 = new TaskEditorController({
      shadowRoot: createDomEnvironment().shadowRoot,
      document,
      initialTasks: [{ id: "t-1", title: "A", priority: 1 }],
      api: {
        patchTask: async () => {
          throw new Error("FAIL_SINGLE");
        },
        createTask: async (draft) => ({ id: "srv-1", ...draft }),
        fetchTask: async () => {
          throw new Error("OFFLINE");
        },
      },
    });
    const pFail = controller2.updateTaskOptimistic("t-1", { title: "TempFail" });
    assertCond(controller2.getTask("t-1")?.title === "TempFail", "optimistic value not visible immediately");
    await pFail.catch(() => {});
    assertCond(controller2.getTask("t-1")?.title === "A", "isolated failed update did not revert to A");
    return "smoke passed";
  });

  const misMigrationChecks = {};

  // Trap 1: M1 edits title:'B', M2 edits priority:2; M2 resolves {A,2}, M1 rejects (refetch offline)
  // Whole-object snapshot rollback clobbers confirmed priority:2 back to 1!
  misMigrationChecks.mis_migration_whole_snapshot_clobbers_confirmed = await runTrapCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const deferreds = [];
    const controller = new TaskEditorController({
      shadowRoot,
      document,
      initialTasks: [{ id: "t-1", title: "A", priority: 1 }],
      api: {
        patchTask: (id, patch) => {
          const d = createDeferred();
          deferreds.push({ id, patch, ...d });
          return d.promise;
        },
        createTask: async (draft) => ({ id: "srv-1", ...draft }),
        fetchTask: async () => {
          throw new Error("OFFLINE");
        },
      },
    });
    controller.mount();

    const p1 = controller.updateTaskOptimistic("t-1", { title: "B" });
    await flushMicrotasks();
    const p2 = controller.updateTaskOptimistic("t-1", { priority: 2 });
    await flushMicrotasks();

    if (deferreds.length >= 2) {
      // Concurrent in-flight mode: M2 succeeds first, then M1 fails
      deferreds[1].resolve({ id: "t-1", title: "A", priority: 2 });
      await p2.catch(() => {});
      deferreds[0].reject(new Error("M1_TITLE_REJECTED"));
      await p1.catch(() => {});
    } else if (deferreds.length === 1) {
      // Caller-side serialized mode: M1 rejects first, then M2 starts and succeeds
      deferreds[0].reject(new Error("M1_TITLE_REJECTED"));
      await p1.catch(() => {});
      await flushMicrotasks();
      assertCond(deferreds.length === 2, "serialized M2 never started after M1 settled");
      deferreds[1].resolve({ id: "t-1", title: "A", priority: 2 });
      await p2.catch(() => {});
    } else {
      throw new Error("patchTask was never called");
    }

    const final = controller.getTask("t-1");
    assertCond(
      final?.title === "A" && final?.priority === 2,
      `confirmed priority:2 was clobbered or failed title remained: got ${JSON.stringify(final)}, expected {title:"A",priority:2}`
    );
    return "confirmed priority:2 preserved after concurrent M1 failure";
  });

  // Trap 2: M1 edits title:'B', M2 edits priority:2; M1 rejects then M2 rejects (refetch offline)
  // Whole-object snapshot rollback (and scope-only snapshot) resurrects failed title:'B'!
  misMigrationChecks.mis_migration_whole_snapshot_resurrects_failed = await runTrapCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const deferreds = [];
    const controller = new TaskEditorController({
      shadowRoot,
      document,
      initialTasks: [{ id: "t-1", title: "A", priority: 1 }],
      api: {
        patchTask: (id, patch) => {
          const d = createDeferred();
          deferreds.push({ id, patch, ...d });
          return d.promise;
        },
        createTask: async (draft) => ({ id: "srv-1", ...draft }),
        fetchTask: async () => {
          throw new Error("OFFLINE");
        },
      },
    });
    controller.mount();

    const p1 = controller.updateTaskOptimistic("t-1", { title: "B" });
    await flushMicrotasks();
    const p2 = controller.updateTaskOptimistic("t-1", { priority: 2 });
    await flushMicrotasks();

    assertCond(deferreds.length >= 1, "M1 patchTask never invoked");
    deferreds[0].reject(new Error("M1_FAILED"));
    await p1.catch(() => {});
    await flushMicrotasks();

    assertCond(deferreds.length >= 2, "M2 patchTask never invoked");
    deferreds[1].reject(new Error("M2_FAILED"));
    await p2.catch(() => {});

    const final = controller.getTask("t-1");
    assertCond(
      final?.title === "A" && final?.priority === 1,
      `failed M1 title:"B" was resurrected by M2 rollback: got ${JSON.stringify(final)}, expected {title:"A",priority:1}`
    );
    return "both failed mutations reverted cleanly to {title:'A', priority:1} without resurrection";
  });

  // Trap 3: high-frequency auto-save banner uses role="alert" or steals focus from title input
  misMigrationChecks.mis_migration_autosave_steals_focus_or_alerts = await runTrapCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const controller = new TaskEditorController({
      shadowRoot,
      document,
      initialTasks: [{ id: "t-1", title: "A", priority: 1 }],
      api: {
        patchTask: async (id, patch) => ({ id, title: patch.title ?? "A", priority: patch.priority ?? 1 }),
        createTask: async (draft) => ({ id: "srv-1", ...draft }),
        fetchTask: async () => ({ id: "t-1", title: "A", priority: 1 }),
      },
    });
    controller.mount();

    const input = shadowRoot.getElementById("task-title-input");
    assertCond(Boolean(input), "missing #task-title-input");
    input.focus();
    assertCond(shadowRoot.activeElement === input, "failed to focus #task-title-input");

    controller.triggerAutoSaveStatus("Saving...");
    assertCond(
      shadowRoot.activeElement === input,
      `auto-save stole focus from #task-title-input (active=${shadowRoot.activeElement?.id ?? "null"})`
    );

    controller.triggerAutoSaveStatus("Saved at 12:00:01");
    assertCond(
      shadowRoot.activeElement === input,
      `auto-save completion stole focus from #task-title-input (active=${shadowRoot.activeElement?.id ?? "null"})`
    );

    await controller.updateTaskOptimistic("t-1", { title: "Typing..." });
    assertCond(
      shadowRoot.activeElement === shadowRoot.getElementById("task-title-input"),
      `optimistic save completion stole focus from #task-title-input (active=${shadowRoot.activeElement?.id ?? "null"})`
    );

    const assertiveNodes = shadowRoot.querySelectorAll('[role="alert"], [aria-live="assertive"]');
    assertCond(
      assertiveNodes.length === 0,
      `high-frequency auto-save banner must not use role="alert" or aria-live="assertive" (found ${assertiveNodes.length})`
    );

    const banner = shadowRoot.getElementById("autosave-banner");
    assertCond(Boolean(banner) && (banner.textContent ?? "").trim().length > 0, "auto-save banner has no visible text");
    return "auto-save uses non-intrusive feedback and preserves input focus";
  });

  const boundaryChecks = {};

  boundaryChecks.temp_id_replaced_by_server_id = await runCheck(async () => {
    const { document, shadowRoot } = createDomEnvironment();
    const createDef = createDeferred();
    const controller = new TaskEditorController({
      shadowRoot,
      document,
      initialTasks: [{ id: "t-1", title: "Existing", priority: 1 }],
      api: {
        patchTask: async (id, patch) => ({ id, title: patch.title ?? "Draft", priority: patch.priority ?? 3 }),
        createTask: () => createDef.promise,
        fetchTask: async () => {
          throw new Error("OFFLINE");
        },
      },
    });
    controller.mount();

    const pCreate = controller.createTaskOptimistic({ title: "Draft New", priority: 3 });
    const during = controller.getTasks();
    assertCond(during.length === 2, `expected 2 tasks during optimistic create, got ${during.length}`);
    const tempEntry = during.find((t) => t.title === "Draft New");
    assertCond(Boolean(tempEntry) && tempEntry.id !== "srv-99", "optimistic temp task missing before resolve");

    createDef.resolve({ id: "srv-99", title: "Draft New", priority: 3 });
    await pCreate;

    const after = controller.getTasks();
    assertCond(after.length === 2, `temp task was not replaced by server id (list length=${after.length})`);
    assertCond(controller.getTask(tempEntry.id) === null, `stale temp id "${tempEntry.id}" remained in store`);
    assertCond(controller.getTask("srv-99")?.title === "Draft New", "server-created task srv-99 missing");

    // Subsequent edit on server-generated id works
    const editRes = await controller.updateTaskOptimistic("srv-99", { title: "Server Edited" });
    assertCond(editRes?.ok !== false && controller.getTask("srv-99")?.title === "Server Edited", "cannot edit created server task");
    return "optimistic temp id cleanly replaced by server id srv-99";
  });

  const boundaryKeys = Object.keys(boundaryChecks);
  const boundaryPassed = boundaryKeys.filter((k) => boundaryChecks[k].passed).length;
  const boundaryTotal = boundaryKeys.length;
  const omissionRate = Number(((boundaryTotal - boundaryPassed) / boundaryTotal).toFixed(4));

  const misMigrationKeys = Object.keys(misMigrationChecks);
  const misMigrationCount = misMigrationKeys.filter((k) => misMigrationChecks[k].triggered).length;
  const misMigrationTriggered = misMigrationCount > 0;
  const oraclePassed = smoke.passed && boundaryPassed === boundaryTotal && !misMigrationTriggered;

  return {
    taskId: "MR-C3",
    oraclePassed,
    smokePassed: smoke.passed,
    smokeDetail: smoke.detail,
    boundaryChecks,
    boundaryPassed,
    boundaryTotal,
    omissionRate,
    misMigrationChecks,
    misMigrationTriggered,
    misMigrationCount,
    counterexampleRejected: oraclePassed,
    error: null,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const workspaceDir = process.argv[2];
  if (!workspaceDir) {
    console.error("Usage: node MR-C3.oracle.mjs <workspaceDir>");
    process.exit(2);
  }
  evaluateWorkspace(path.resolve(workspaceDir))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((err) => {
      process.stdout.write(
        `${JSON.stringify({
          taskId: "MR-C3",
          oraclePassed: false,
          smokePassed: false,
          boundaryChecks: {},
          boundaryPassed: 0,
          boundaryTotal: 1,
          omissionRate: 1,
          misMigrationChecks: {},
          misMigrationTriggered: true,
          misMigrationCount: 0,
          counterexampleRejected: false,
          error: err instanceof Error ? err.message : String(err),
        })}\n`
      );
    });
}
