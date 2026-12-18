import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  RuntimeInstance,
} from "@pev/protocol";
import {
  PevDaemon,
  clearContextRouterCaches,
} from "../../src/index.js";

export interface ContextRouterTestHarness {
  activeDaemons: PevDaemon[];
  makeTempDir: (prefix: string) => Promise<string>;
  cleanup: () => Promise<void>;
}

export function createContextRouterTestHarness(): ContextRouterTestHarness {
  const tempDirs: string[] = [];
  const activeDaemons: PevDaemon[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function cleanup(): Promise<void> {
    clearContextRouterCaches();
    while (activeDaemons.length > 0) {
      const d = activeDaemons.pop()!;
      await d.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  }

  return { activeDaemons, makeTempDir, cleanup };
}

export function runGit(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function makeInstance(sourceId: string, tabId: string, component = "PayButton"): RuntimeInstance {
  return {
    instanceId: `inst_${sourceId}`,
    sourceId,
    tabId,
    documentId: "doc-1",
    ownerChain: [
      { component, file: "src/features/checkout/PayButton.tsx" },
    ],
    propsShape: { amount: "number" },
    rect: {
      x: 0,
      y: 0,
      width: 120,
      height: 36,
      top: 0,
      right: 120,
      bottom: 36,
      left: 0,
    },
  };
}
