import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { instrumentReactSource } from "@pev/adapter-react";
import { instrumentVueSfc } from "@pev/adapter-vue";
import { DaemonMcpHttpClient, discoverRunningDaemon } from "@pev/mcp";
import type {
  ApplyPlanResult,
  DaemonHealthResponse,
  PlanResult,
  RuntimeBaseline,
  RuntimeInstance,
  SelectionSnapshot,
  SessionBootstrapResponse,
  SourceAnchor,
  StaticImpactReport,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import {
  MCP_PROTOCOL_VERSION,
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
  ViteProcessSupervisor,
  ensureGitInfoExclude,
  getDaemonLockfilePath,
  parseCliArgs,
  parseViteListeningPort,
  readDaemonLockfile,
  runCli,
} from "../src/index.js";

const tempDirs: string[] = [];
const daemons: PevDaemon[] = [];
const supervisors: ViteProcessSupervisor[] = [];

async function makeReactFixtureProject(prefix: string): Promise<{
  projectRoot: string;
  cardOriginal: string;
  cardAnchor: SourceAnchor;
  vueAnchor: SourceAnchor;
}> {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(projectRoot);

  // Create fake .git/info directory so .git/info/exclude integration is verified.
  await mkdir(path.join(projectRoot, ".git", "info"), { recursive: true });
  await writeFile(
    path.join(projectRoot, ".git", "info", "exclude"),
    "# Existing local git exclude\n*.log\n",
    "utf8"
  );

  await mkdir(path.join(projectRoot, "src"), { recursive: true });

  await writeFile(
    path.join(projectRoot, "package.json"),
    JSON.stringify(
      {
        name: "fixture-react-app",
        version: "0.0.1",
        private: true,
        dependencies: { react: "^19.0.0" },
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  const cardOriginal = [
    "export function Card() {",
    '  return <button className="px-4 py-2 text-sm">Buy Now</button>;',
    "}",
    "",
  ].join("\n");

  const appCode = [
    'import { Card } from "./Card";',
    "export function App() {",
    "  return <div><Card /></div>;",
    "}",
    "",
  ].join("\n");

  const otherCode = [
    'import { Card } from "./Card.tsx";',
    "export function OtherPage() {",
    "  return <section><Card /></section>;",
    "}",
    "",
  ].join("\n");

  const cardTestCode = [
    'import { describe, it, expect } from "vitest";',
    'describe("Card", () => {',
    '  it("renders buy button", () => {',
    "    expect(true).toBe(true);",
    "  });",
    '  it("handles click", () => {',
    "    expect(1 + 1).toBe(2);",
    "  });",
    "});",
    "",
  ].join("\n");

  const vueOriginal = [
    "<template>",
    '  <div class="p-4">Hello Vue</div>',
    "</template>",
    '<script setup lang="ts">',
    'import { Card } from "./Card";',
    "void Card;",
    "</script>",
    "",
  ].join("\n");

  await writeFile(path.join(projectRoot, "src", "Card.tsx"), cardOriginal, "utf8");
  await writeFile(path.join(projectRoot, "src", "App.tsx"), appCode, "utf8");
  await writeFile(path.join(projectRoot, "src", "Other.tsx"), otherCode, "utf8");
  await writeFile(
    path.join(projectRoot, "src", "Card.test.tsx"),
    cardTestCode,
    "utf8"
  );
  await writeFile(
    path.join(projectRoot, "src", "Sample.vue"),
    vueOriginal,
    "utf8"
  );

  const reactInstrumented = instrumentReactSource(cardOriginal, {
    file: "src/Card.tsx",
  });
  const cardAnchor = reactInstrumented.anchors[0];
  if (!cardAnchor) {
    throw new Error("Failed to extract React anchor for Card.tsx");
  }

  const vueInstrumented = instrumentVueSfc(vueOriginal, {
    file: "src/Sample.vue",
  });
  const vueAnchor = vueInstrumented.anchors[0];
  if (!vueAnchor) {
    throw new Error("Failed to extract Vue anchor for Sample.vue");
  }

  return { projectRoot, cardOriginal, cardAnchor, vueAnchor };
}

function makeInstance(sourceId: string, tabId = "tab-1"): RuntimeInstance {
  return {
    instanceId: `inst-${tabId}-1`,
    sourceId,
    tabId,
    documentId: "doc-1",
    ownerChain: [{ component: "Card", file: "src/Card.tsx" }],
    propsShape: { label: "string", disabled: "boolean" },
    rect: {
      x: 10,
      y: 20,
      width: 120,
      height: 40,
      top: 20,
      right: 130,
      bottom: 60,
      left: 10,
    },
  };
}

function parseSetCookiePair(setCookieHeader: string): string {
  const [pair] = setCookieHeader.split(";");
  return (pair ?? "").trim();
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (supervisors.length > 0) {
    const sup = supervisors.pop();
    if (sup) {
      await sup.stop().catch(() => {});
    }
  }
  while (daemons.length > 0) {
    const daemon = daemons.pop();
    if (daemon) {
      await daemon.stop().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  }
});

describe("@pev/daemon lifecycle, E2E browser flow, MCP channel & Vite supervisor", () => {
  it("manages .pev/daemon.json lockfile, idempotent .git/info/exclude, /health, and /boot.js", async () => {
    const { projectRoot } = await makeReactFixtureProject(
      "pev-lifecycle-"
    );

    const daemon = new PevDaemon({
      projectRoot,
      vitePort: 5173,
      bootScriptLoader: async () => "/* pev-test-boot-script */",
    });
    daemons.push(daemon);

    const reg = await daemon.start();
    const lockfilePath = getDaemonLockfilePath(projectRoot);
    expect(await fileExists(lockfilePath)).toBe(true);

    const onDisk = await readDaemonLockfile(projectRoot);
    expect(onDisk).toEqual(reg);
    expect(reg.pid).toBe(process.pid);
    expect(reg.projectRoot).toBe(path.resolve(projectRoot));
    expect(reg.port).toBeGreaterThan(0);

    // .git/info/exclude contains `.pev/` exactly once even after repeated ensure calls
    const excludePath = path.join(projectRoot, ".git", "info", "exclude");
    const excludeAfterStart = await readFile(excludePath, "utf8");
    expect(excludeAfterStart).toContain(".pev/");
    expect(await ensureGitInfoExclude(projectRoot)).toBe(false);
    const excludeAfterRepeat = await readFile(excludePath, "utf8");
    const occurrences = excludeAfterRepeat
      .split(/\r?\n/)
      .filter((line) => line.trim() === ".pev/").length;
    expect(occurrences).toBe(1);

    // /health returns DaemonHealthResponse
    const healthRes = await fetch(`http://127.0.0.1:${reg.port}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as DaemonHealthResponse;
    expect(health).toEqual({
      ok: true,
      projectId: reg.projectId,
      projectRoot: reg.projectRoot,
      pid: reg.pid,
      nonce: reg.nonce,
      startedAt: reg.startedAt,
      vitePort: 5173,
      connectedTabs: 0,
      enabledModes: {
        headlessContext: false,
        contractAndTestEvidence: false,
        backendRuntimeObservability: false,
      },
    });

    // /boot.js returns JS with no-store cache policy and supports HEAD with exact Content-Length
    const bootRes = await fetch(`http://127.0.0.1:${reg.port}/boot.js`);
    expect(bootRes.status).toBe(200);
    expect(bootRes.headers.get("content-type")).toContain(
      "application/javascript"
    );
    expect(bootRes.headers.get("cache-control")).toBe("no-store");
    const expectedBootText = "/* pev-test-boot-script */";
    expect(Number(bootRes.headers.get("content-length"))).toBe(
      Buffer.byteLength(expectedBootText, "utf8")
    );
    expect(await bootRes.text()).toBe(expectedBootText);

    const bootHeadRes = await fetch(`http://127.0.0.1:${reg.port}/boot.js`, {
      method: "HEAD",
    });
    expect(bootHeadRes.status).toBe(200);
    expect(bootHeadRes.headers.get("content-type")).toBe(
      "application/javascript; charset=utf-8"
    );
    expect(bootHeadRes.headers.get("cache-control")).toBe("no-store");
    expect(Number(bootHeadRes.headers.get("content-length"))).toBe(
      Buffer.byteLength(expectedBootText, "utf8")
    );
    expect(await bootHeadRes.text()).toBe("");

    // stop() removes .pev/daemon.json because nonce matches
    await daemon.stop();
    expect(await fileExists(lockfilePath)).toBe(false);
  });

  it("runs complete browser-authenticated E2E edit/verify/undo flow and full MCP Streamable HTTP flow", async () => {
    const { projectRoot, cardOriginal, cardAnchor, vueAnchor } =
      await makeReactFixtureProject("pev-e2e-");
    const vitePort = 5173;
    const allowedOrigin = `http://localhost:${vitePort}`;

    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      requireProxySecret: true,
      hmrTimeoutMs: 5_000,
      bootScriptLoader: async () => "/* boot */",
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;

    // 1. Bootstrap browser session & inspect Set-Cookie security attributes
    const bootstrapRes = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
    });
    expect(bootstrapRes.status).toBe(200);
    const setCookie = bootstrapRes.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain("pev_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/__pev");

    const bootstrapJson = (await bootstrapRes.json()) as SessionBootstrapResponse;
    expect(bootstrapJson.ok).toBe(true);
    expect(bootstrapJson.projectId).toBe(reg.projectId);
    expect(bootstrapJson.viteOrigin).toBe(allowedOrigin);
    expect(bootstrapJson.csrfToken.length).toBeGreaterThan(20);

    const browserHeaders = {
      "Content-Type": "application/json",
      Origin: allowedOrigin,
      Cookie: parseSetCookiePair(setCookie!),
      [PEV_CSRF_HEADER]: bootstrapJson.csrfToken,
      [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
    };

    // 2. Tabs heartbeat + multi-tab detection + DELETE tab
    const hb1 = await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        url: `${allowedOrigin}/`,
      }),
    });
    expect(hb1.status).toBe(200);
    expect(await hb1.json()).toEqual({
      ok: true,
      connectedTabIds: ["tab-1"],
    });

    const hb2 = await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        tabId: "tab-2",
        documentId: "doc-2",
        pageGeneration: 1,
        url: `${allowedOrigin}/about`,
      }),
    });
    expect(hb2.status).toBe(200);
    expect(await hb2.json()).toEqual({
      ok: true,
      connectedTabIds: ["tab-1", "tab-2"],
    });

    // Unbound changeId with 2 tabs connected reports `multiple_tabs`
    const multiTabVerify = await fetch(`${baseUrl}/api/verify/chg_unbound`, {
      headers: browserHeaders,
    });
    const multiTabJson = (await multiTabVerify.json()) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(multiTabJson.evidence.status).toBe("multiple_tabs");
    expect(multiTabJson.evidence.availableTabs).toEqual(["tab-1", "tab-2"]);

    // Remove tab-2
    const delTab2 = await fetch(`${baseUrl}/api/tabs/tab-2`, {
      method: "DELETE",
      headers: browserHeaders,
    });
    expect(delTab2.status).toBe(200);
    expect(await delTab2.json()).toEqual({
      ok: true,
      removed: true,
      connectedTabIds: ["tab-1"],
    });

    // 3. Selection reports observedInstances & staticReferrers separately
    // Card.tsx is imported by App.tsx, Other.tsx, and Sample.vue -> 3 static referrers!
    const selRes = await fetch(`${baseUrl}/api/selection`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        anchor: cardAnchor,
        instance: makeInstance(cardAnchor.sourceId, "tab-1"),
        observedInstances: 3,
      }),
    });
    expect(selRes.status).toBe(200);
    const selJson = (await selRes.json()) as {
      ok: true;
      selection: SelectionSnapshot;
      impact: StaticImpactReport;
    };
    expect(selJson.selection.capability.canPlan).toBe(true);
    expect(selJson.selection.capability.scope).toBe("shared_source");
    expect(selJson.selection.capability.observedInstances).toBe(3);
    expect(selJson.selection.capability.staticReferrers).toBe(3);
    expect(selJson.impact.referrers).toEqual([
      "src/App.tsx",
      "src/Other.tsx",
      "src/Sample.vue",
    ]);

    const getSelRes = await fetch(`${baseUrl}/api/selection`, {
      headers: browserHeaders,
    });
    expect(getSelRes.status).toBe(200);
    const getSelJson = (await getSelRes.json()) as {
      ok: true;
      selection: SelectionSnapshot | null;
    };
    expect(getSelJson.selection?.anchor.sourceId).toBe(cardAnchor.sourceId);

    // 4. Plan: shared-source edit blocked until confirmSharedSource: true
    const blockedPlanRes = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: "chg_edit_1",
        anchor: cardAnchor,
        observedInstances: 3,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      }),
    });
    expect(blockedPlanRes.status).toBe(200);
    const blockedPlan = (await blockedPlanRes.json()) as PlanResult;
    expect(blockedPlan.ok).toBe(false);
    if (!blockedPlan.ok) {
      expect(blockedPlan.code).toBe("SHARED_SOURCE_CONFIRMATION_REQUIRED");
    }

    // Confirmed shared-source plan succeeds
    const confirmedPlanRes = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: "chg_edit_1",
        anchor: cardAnchor,
        observedInstances: 3,
        confirmSharedSource: true,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      }),
    });
    expect(confirmedPlanRes.status).toBe(200);
    const confirmedPlan = (await confirmedPlanRes.json()) as PlanResult;
    expect(confirmedPlan.ok).toBe(true);
    if (!confirmedPlan.ok) {
      throw new Error("Expected confirmed plan to succeed");
    }

    // 5. Apply edit #1 with baseline
    const baseline1: RuntimeBaseline = {
      changeId: "chg_edit_1",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: new Date().toISOString(),
      expectedFiles: ["src/Card.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: ["preexisting-warning-1"],
    };

    const apply1Res = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        plan: confirmedPlan.plan,
        baseline: baseline1,
      }),
    });
    expect(apply1Res.status).toBe(200);
    const apply1Json = (await apply1Res.json()) as {
      apply: ApplyPlanResult;
      verification: VerificationEvidence | null;
    };
    expect(apply1Json.apply.ok).toBe(true);
    expect(apply1Json.verification?.status).toBe("waiting_for_runtime");

    const diskAfterEdit1 = await readFile(
      path.join(projectRoot, "src", "Card.tsx"),
      "utf8"
    );
    expect(diskAfterEdit1).toContain('className="px-6 py-2 text-sm"');
    expect(diskAfterEdit1).toContain(">Buy Now</button>");

    // 6. Observe clean runtime update (pre-existing error fingerprint ignored) -> checks_passed
    const obs1Res = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: "chg_edit_1",
        observation: {
          tabId: "tab-1",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          crossedFullReload: false,
          events: [
            {
              kind: "console_error",
              fingerprint: "preexisting-warning-1",
              message: "Old pre-existing error",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      }),
    });
    expect(obs1Res.status).toBe(200);
    const obs1Json = (await obs1Res.json()) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(obs1Json.evidence.status).toBe("checks_passed");
    expect(obs1Json.evidence.newErrors).toEqual([]);
    expect(obs1Json.evidence.suspectedLayoutAnomalies).toEqual([]);

    // 7. Second edit (text replacement) using fresh post-HMR anchor triggering regression_detected
    const postEdit1Anchor = instrumentReactSource(diskAfterEdit1, {
      file: "src/Card.tsx",
    }).anchors[0];
    if (!postEdit1Anchor) {
      throw new Error("Failed to re-instrument Card.tsx after edit #1");
    }

    const plan2Res = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: "chg_edit_2",
        anchor: postEdit1Anchor,
        observedInstances: 1,
        payload: {
          operation: "replace_text",
          nextText: "Checkout Now",
        },
      }),
    });
    const plan2 = (await plan2Res.json()) as PlanResult;
    expect(plan2.ok).toBe(true);
    if (!plan2.ok) {
      throw new Error(`Expected plan2 to succeed, got ${plan2.code}: ${plan2.message}`);
    }

    // Capture baseline separately via POST /api/verify/baseline
    const baseline2Res = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: "chg_edit_2",
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        capturedAt: new Date().toISOString(),
        expectedFiles: ["src/Card.tsx"],
        viewport: { width: 1280, height: 800 },
        existingFingerprints: [],
      }),
    });
    expect(baseline2Res.status).toBe(200);

    const apply2Res = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ plan: plan2.plan }),
    });
    expect(apply2Res.status).toBe(200);
    const apply2Json = (await apply2Res.json()) as {
      apply: ApplyPlanResult;
      verification: VerificationEvidence | null;
    };
    expect(apply2Json.apply.ok).toBe(true);

    const obs2Res = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: "chg_edit_2",
        observation: {
          tabId: "tab-1",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          crossedFullReload: false,
          events: [
            {
              kind: "uncaught_exception",
              fingerprint: "new-runtime-crash-1",
              message: "TypeError: Cannot read properties of undefined",
              timestamp: new Date().toISOString(),
            },
            {
              kind: "suspected_layout_anomaly",
              fingerprint: "overflow-x-button-1",
              message: "Horizontal overflow detected on button",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      }),
    });
    expect(obs2Res.status).toBe(200);
    const obs2Json = (await obs2Res.json()) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(obs2Json.evidence.status).toBe("regression_detected");
    expect(obs2Json.evidence.newErrors).toHaveLength(1);
    expect(obs2Json.evidence.suspectedLayoutAnomalies).toHaveLength(1);

    // 8. MCP Streamable HTTP full flow (using real @pev/mcp discovery + HTTP client!)
    const discovered = await discoverRunningDaemon(projectRoot);
    expect(discovered.ok).toBe(true);
    if (!discovered.ok) {
      throw new Error(`Expected daemon discovery to succeed: ${discovered.message}`);
    }
    expect(discovered.registration.nonce).toBe(reg.nonce);

    const mcpClient = new DaemonMcpHttpClient({
      port: discovered.registration.port,
      mcpToken: discovered.registration.mcpToken,
    });

    const initRpc = await mcpClient.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION },
    });
    expect(initRpc.error).toBeUndefined();
    expect(
      (initRpc.result as { protocolVersion: string }).protocolVersion
    ).toBe(MCP_PROTOCOL_VERSION);

    const toolsListRpc = await mcpClient.listTools(2);
    const listedTools = (
      toolsListRpc.result as { tools: Array<{ name: string }> }
    ).tools;
    expect(listedTools.map((t) => t.name)).toEqual([
      "pev_get_selection",
      "pev_get_impact",
      "pev_get_verification",
      "pev_get_journal",
      "pev_audit_changes",
      "pev_get_feature_context",
      "pev_begin_external_verify",
      "pev_ingest_check_report",
    ]);

    const mcpSelectionRpc = await mcpClient.callTool(
      "pev_get_selection",
      {},
      3
    );
    const mcpSelectionText = (
      mcpSelectionRpc.result as { content: Array<{ text: string }> }
    ).content[0]!.text;
    const mcpSelection = JSON.parse(mcpSelectionText) as SelectionSnapshot;
    expect(mcpSelection.anchor.file).toBe("src/Card.tsx");
    expect(mcpSelection.instance.propsShape).toEqual({
      label: "string",
      disabled: "boolean",
    });

    const mcpImpactRpc = await mcpClient.callTool(
      "pev_get_impact",
      { file: "src/Card.tsx" },
      4
    );
    const mcpImpact = JSON.parse(
      (mcpImpactRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as StaticImpactReport;
    expect(mcpImpact.count).toBe(3);
    expect(mcpImpact.referrers).toEqual([
      "src/App.tsx",
      "src/Other.tsx",
      "src/Sample.vue",
    ]);

    const mcpVerifyRpc = await mcpClient.callTool(
      "pev_get_verification",
      { changeId: "chg_edit_2" },
      5
    );
    const mcpVerify = JSON.parse(
      (mcpVerifyRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as VerificationEvidence;
    expect(mcpVerify.status).toBe("regression_detected");
    expect(mcpVerify.newErrors).toHaveLength(1);
    expect(mcpVerify.suspectedLayoutAnomalies).toHaveLength(1);

    const mcpJournalRpc = await mcpClient.callTool(
      "pev_get_journal",
      { limit: 10 },
      6
    );
    const mcpJournal = JSON.parse(
      (mcpJournalRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as { entries: TransactionJournalEntry[] };
    expect(mcpJournal.entries).toHaveLength(2);
    expect(mcpJournal.entries.map((e) => e.changeId)).toEqual([
      "chg_edit_1",
      "chg_edit_2",
    ]);

    // Clean in-scope audit passes with explicit post-hoc write_audit label
    const cleanAuditRpc = await mcpClient.callTool(
      "pev_audit_changes",
      { allowedFiles: ["src/Card.tsx"] },
      7
    );
    const cleanAudit = JSON.parse(
      (cleanAuditRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as WriteAuditReport;
    expect(cleanAudit.permissionLayer).toBe("write_audit");
    expect(cleanAudit.disclaimer.toLowerCase()).toContain("post-hoc");
    expect(cleanAudit.passed).toBe(true);
    expect(cleanAudit.findings).toEqual([]);

    // Simulate risky external agent writes -> pev_audit_changes flags them post-hoc
    await writeFile(
      path.join(projectRoot, "package.json"),
      JSON.stringify({ name: "fixture-react-app", version: "9.9.9" }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(projectRoot, "src", "Other.tsx"),
      "// @ts-ignore\nexport const leaked: unknown = 1 as any;\n",
      "utf8"
    );
    await writeFile(
      path.join(projectRoot, "src", "Card.test.tsx"),
      'import { describe, it, expect } from "vitest";\ndescribe("Card", () => { it("renders buy button", () => { expect(true).toBe(true); }); });\n',
      "utf8"
    );

    const riskyAuditRpc = await mcpClient.callTool(
      "pev_audit_changes",
      { allowedFiles: ["src/Card.tsx"] },
      8
    );
    const riskyAudit = JSON.parse(
      (riskyAuditRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as WriteAuditReport;
    expect(riskyAudit.permissionLayer).toBe("write_audit");
    expect(riskyAudit.passed).toBe(false);
    const findingKinds = new Set(riskyAudit.findings.map((f) => f.kind));
    expect(findingKinds.has("out_of_scope_write")).toBe(true);
    expect(findingKinds.has("manifest_or_lockfile_modified")).toBe(true);
    expect(findingKinds.has("test_deleted")).toBe(true);
    expect(findingKinds.has("unsafe_type_escape")).toBe(true);

    // 9. Undo edit #2 then edit #1 -> exact original src/Card.tsx restored!
    const undo2Res = await fetch(`${baseUrl}/api/undo`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ changeId: "chg_edit_2" }),
    });
    expect(undo2Res.status).toBe(200);
    expect(((await undo2Res.json()) as UndoResult).ok).toBe(true);

    const undo1Res = await fetch(`${baseUrl}/api/undo`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ changeId: "chg_edit_1" }),
    });
    expect(undo1Res.status).toBe(200);
    expect(((await undo1Res.json()) as UndoResult).ok).toBe(true);

    const restoredCard = await readFile(
      path.join(projectRoot, "src", "Card.tsx"),
      "utf8"
    );
    expect(restoredCard).toBe(cardOriginal);

    // Journal API reflects reverted entries
    const journalRes = await fetch(`${baseUrl}/api/journal`, {
      headers: browserHeaders,
    });
    expect(journalRes.status).toBe(200);
    const journalJson = (await journalRes.json()) as {
      ok: true;
      entries: TransactionJournalEntry[];
    };
    expect(journalJson.entries.every((e) => e.status === "reverted")).toBe(true);

    // 10. Vue 3 v0.2 static fast-path E2E via /api/selection, /api/plan, /api/apply, and /api/undo
    const vueFilePath = path.join(projectRoot, vueAnchor.file);
    const vueOriginal = await readFile(vueFilePath, "utf8");
    const vueSelRes = await fetch(`${baseUrl}/api/selection`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        anchor: vueAnchor,
        instance: makeInstance(vueAnchor.sourceId, "tab-1"),
        observedInstances: 1,
      }),
    });
    expect(vueSelRes.status).toBe(200);
    const vueSelJson = (await vueSelRes.json()) as {
      ok: true;
      selection: SelectionSnapshot;
    };
    expect(vueSelJson.selection.capability.canPlan).toBe(true);
    expect(vueSelJson.selection.capability.operations).toContain("replace_text");

    const vuePlanRes = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: "chg_vue_1",
        anchor: vueAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_text",
          nextText: "Updated Vue",
        },
      }),
    });
    expect(vuePlanRes.status).toBe(200);
    const vuePlan = (await vuePlanRes.json()) as PlanResult;
    expect(vuePlan.ok).toBe(true);
    if (vuePlan.ok) {
      const vueApplyRes = await fetch(`${baseUrl}/api/apply`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({ plan: vuePlan.plan }),
      });
      expect(vueApplyRes.status).toBe(200);
      const vueApplyJson = (await vueApplyRes.json()) as {
        apply: { ok: boolean };
      };
      expect(vueApplyJson.apply.ok).toBe(true);
      const updatedVue = await readFile(vueFilePath, "utf8");
      expect(updatedVue).toContain("Updated Vue");

      const vueUndoRes = await fetch(`${baseUrl}/api/undo`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({ changeId: "chg_vue_1" }),
      });
      expect(vueUndoRes.status).toBe(200);
      expect(((await vueUndoRes.json()) as UndoResult).ok).toBe(true);
      expect(await readFile(vueFilePath, "utf8")).toBe(vueOriginal);
    }
  });

  it("records hmr_timeout when no runtime observation arrives before hmrTimeoutMs expires", async () => {
    const { projectRoot, cardAnchor } = await makeReactFixtureProject(
      "pev-timeout-"
    );
    const vitePort = 5174;
    const allowedOrigin = `http://127.0.0.1:${vitePort}`;

    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      hmrTimeoutMs: 75,
      requireProxySecret: false,
      bootScriptLoader: async () => "/* boot */",
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;

    const bootstrapRes = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: { Origin: allowedOrigin },
    });
    const setCookie = bootstrapRes.headers.get("set-cookie")!;
    const { csrfToken } = (await bootstrapRes.json()) as SessionBootstrapResponse;

    const headers = {
      "Content-Type": "application/json",
      Origin: allowedOrigin,
      Cookie: parseSetCookiePair(setCookie),
      [PEV_CSRF_HEADER]: csrfToken,
    };

    await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tabId: "tab-timeout",
        documentId: "doc-timeout",
        pageGeneration: 1,
        url: `${allowedOrigin}/`,
      }),
    });

    const planRes = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: "chg_timeout_1",
        anchor: cardAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_text",
          nextText: "Wait Timeout",
        },
      }),
    });
    const planJson = (await planRes.json()) as PlanResult;
    expect(planJson.ok).toBe(true);
    if (!planJson.ok) {
      throw new Error("Expected plan to succeed");
    }

    const applyRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        plan: planJson.plan,
        baseline: {
          changeId: "chg_timeout_1",
          tabId: "tab-timeout",
          documentId: "doc-timeout",
          pageGeneration: 1,
          capturedAt: new Date().toISOString(),
          expectedFiles: ["src/Card.tsx"],
          viewport: { width: 1280, height: 720 },
          existingFingerprints: [],
        },
      }),
    });
    const applyJson = (await applyRes.json()) as {
      apply: ApplyPlanResult;
      verification: VerificationEvidence;
    };
    expect(applyJson.apply.ok).toBe(true);
    expect(applyJson.verification.status).toBe("waiting_for_runtime");

    // Wait longer than hmrTimeoutMs without sending /api/verify/observe
    await new Promise((resolve) => setTimeout(resolve, 180));

    const verifyRes = await fetch(`${baseUrl}/api/verify/chg_timeout_1`, {
      headers,
    });
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(verifyJson.evidence.status).toBe("hmr_timeout");
  });

  it("supervises a sole Vite child process safely via env (never argv), parses ANSI port, and stops cleanly", async () => {
    const { projectRoot } = await makeReactFixtureProject(
      "pev-vite-sup-"
    );

    const mockViteScriptPath = path.join(projectRoot, "mock-vite.mjs");
    await writeFile(
      mockViteScriptPath,
      [
        "const payload = {",
        "  argv: process.argv.slice(2),",
        "  daemonPort: process.env.PEV_DAEMON_PORT,",
        "  proxySecret: process.env.PEV_DAEMON_PROXY_SECRET,",
        "  projectRoot: process.env.PEV_PROJECT_ROOT,",
        "  nonce: process.env.PEV_DAEMON_NONCE,",
        "  leakedMcpToken: process.env.PEV_MCP_TOKEN ?? null,",
        "};",
        'console.log("ENV_JSON:" + JSON.stringify(payload));',
        'console.log("  \\u001b[32m➜\\u001b[0m  \\u001b[1mLocal\\u001b[0m:   \\u001b[36mhttp://localhost:5199/\\u001b[0m");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8"
    );

    expect(
      parseViteListeningPort(
        "  \u001b[32m➜\u001b[0m  \u001b[1mLocal\u001b[0m:   \u001b[36mhttp://127.0.0.1:5188/\u001b[0m"
      )
    ).toBe(5188);

    const secret = "proxy-secret-never-in-argv-987654";
    const nonce = "daemon-nonce-never-in-argv-123456";
    let detectedPort: number | undefined;
    let capturedStdout = "";

    const portDetectedPromise = new Promise<number>((resolve) => {
      const sup = new ViteProcessSupervisor({
        projectRoot,
        vitePort: 5173,
        daemonPort: 43210,
        proxySecret: secret,
        nonce,
        viteBinPath: mockViteScriptPath,
        extraArgs: ["--strictPort"],
        onStdout(chunk) {
          capturedStdout += chunk;
        },
        onPortDetected(port) {
          detectedPort = port;
          resolve(port);
        },
      });
      supervisors.push(sup);

      expect(sup.status()).toBe("stopped");
      sup.start();
      expect(sup.status()).toBe("running");

      // Sole-process guard: refusing to spawn a second Vite child while running
      expect(() => sup.start()).toThrow(/already running/i);

      // Verify argv strictly contains zero secrets
      expect(sup.args.join(" ")).not.toContain(secret);
      expect(sup.args.join(" ")).not.toContain(nonce);
    });

    const port = await portDetectedPromise;
    expect(port).toBe(5199);
    expect(detectedPort).toBe(5199);

    const envLine = capturedStdout
      .split(/\r?\n/)
      .find((line) => line.startsWith("ENV_JSON:"));
    expect(envLine).toBeTruthy();
    const envJson = JSON.parse(envLine!.slice("ENV_JSON:".length)) as {
      argv: string[];
      daemonPort: string;
      proxySecret: string;
      projectRoot: string;
      nonce: string;
      leakedMcpToken: string | null;
    };

    expect(envJson.argv).toEqual(["--port", "5173", "--strictPort"]);
    expect(envJson.daemonPort).toBe("43210");
    expect(envJson.proxySecret).toBe(secret);
    expect(envJson.projectRoot).toBe(path.resolve(projectRoot));
    expect(envJson.nonce).toBe(nonce);
    expect(envJson.leakedMcpToken).toBeNull();

    const supervisor = supervisors[supervisors.length - 1]!;
    expect(supervisor.listeningPort).toBe(5199);
    await supervisor.stop();
    expect(supervisor.status()).toBe("stopped");
  });

  it("parses CLI arguments cleanly for dev, health, mcp, and rejects invalid flags", () => {
    const devCmd = parseCliArgs(
      ["dev", "--root", "./app", "--port", "5179", "--daemon-port=44111", "--host", "0.0.0.0"],
      "/workspace"
    );
    expect(devCmd).toEqual({
      command: "dev",
      root: path.resolve("/workspace", "./app"),
      vitePort: 5179,
      daemonPort: 44111,
      host: "0.0.0.0",
    });

    const healthCmd = parseCliArgs(["health", "--root", "./app"], "/workspace");
    expect(healthCmd.command).toBe("health");
    expect(healthCmd.root).toBe(path.resolve("/workspace", "./app"));

    const mcpCmd = parseCliArgs(["mcp"], "/workspace");
    expect(mcpCmd.command).toBe("mcp");

    expect(() => parseCliArgs(["unknown-cmd"])).toThrow(/Unknown command/);
    expect(() => parseCliArgs(["dev", "--port", "99999"])).toThrow(/Invalid value/);
  });

  it("handles bootScriptLoader errors (503), tab TTL expiry (no_browser_connected), applied_unverified, MCP notifications (202), and CLI health", async () => {
    const { projectRoot } = await makeReactFixtureProject(
      "pev-edge-cases-"
    );
    let currentTimeMs = 1_000_000;
    const allowedOrigin = "http://localhost:5175";

    const daemon = new PevDaemon({
      projectRoot,
      vitePort: 5175,
      tabTtlMs: 1_000,
      requireProxySecret: false,
      nowMs: () => currentTimeMs,
      bootScriptLoader: async () => {
        throw new Error("Overlay dist/boot.js not yet built");
      },
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;

    // /boot.js fails cleanly with 503 when boot script is unavailable (both GET and HEAD)
    const bootRes = await fetch(`${baseUrl}/boot.js`);
    expect(bootRes.status).toBe(503);
    const bootErr = (await bootRes.json()) as { ok: false; error: string };
    expect(bootErr.ok).toBe(false);
    expect(bootErr.error).toContain("dist/boot.js");

    const bootHeadErrRes = await fetch(`${baseUrl}/boot.js`, {
      method: "HEAD",
    });
    expect(bootHeadErrRes.status).toBe(503);
    expect(await bootHeadErrRes.text()).toBe("");

    // Bootstrap browser session
    const bootSessionRes = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: { Origin: allowedOrigin },
    });
    const setCookie = bootSessionRes.headers.get("set-cookie")!;
    const { csrfToken } =
      (await bootSessionRes.json()) as SessionBootstrapResponse;
    const headers = {
      "Content-Type": "application/json",
      Origin: allowedOrigin,
      Cookie: parseSetCookiePair(setCookie),
      [PEV_CSRF_HEADER]: csrfToken,
    };

    // Register a tab and observe an update with NO baseline -> applied_unverified
    await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tabId: "tab-ttl",
        documentId: "doc-ttl",
        pageGeneration: 1,
        url: `${allowedOrigin}/`,
      }),
    });

    const obsNoBaselineRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: "chg_unverified_1",
        observation: {
          tabId: "tab-ttl",
          documentId: "doc-ttl",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          crossedFullReload: false,
          events: [],
        },
      }),
    });
    expect(obsNoBaselineRes.status).toBe(200);
    const obsNoBaseline = (await obsNoBaselineRes.json()) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(obsNoBaseline.evidence.status).toBe("applied_unverified");

    // Advance virtual clock beyond tabTtlMs -> tab pruned -> no_browser_connected
    currentTimeMs += 2_000;
    const afterExpiryRes = await fetch(
      `${baseUrl}/api/verify/chg_unverified_1`,
      { headers }
    );
    expect(afterExpiryRes.status).toBe(200);
    const afterExpiry = (await afterExpiryRes.json()) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(afterExpiry.evidence.status).toBe("no_browser_connected");

    // MCP JSON-RPC notification (no `id`) returns 202 Accepted with empty body
    const mcpNotifRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${reg.mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect(mcpNotifRes.status).toBe(202);
    expect(await mcpNotifRes.text()).toBe("");

    // CLI health command succeeds against running daemon
    const exitCode = await runCli(["health", "--root", projectRoot]);
    expect(exitCode).toBe(0);
  });
});
