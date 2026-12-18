import { describe, expect, it } from "vitest";
import type {
  AstNodeLocatorPort,
  EditOperationPayload,
  LocatedNodeCandidate,
  SourceAnchor,
  SyntaxValidatorPort,
  Utf16Range,
} from "@pev/protocol";
import {
  createEditPlan,
  EditTransactionEngine,
  escapeJsxText,
  evaluateEditCapability,
  InMemoryFileSystemPort,
  InMemoryJournalStore,
  sha256,
} from "../src/index.js";

/**
 * Minimal deterministic test stub implementing AstNodeLocatorPort for JSX className/text tests.
 */
function createTestLocator(): AstNodeLocatorPort {
  return {
    async findCandidatesByFingerprint(_file, content, anchor) {
      // Fingerprint format in tests: `tag:<marker>` matching an element substring.
      const marker = anchor.fingerprint;
      const candidates: LocatedNodeCandidate[] = [];
      let searchFrom = 0;
      while (searchFrom < content.length) {
        const idx = content.indexOf(marker, searchFrom);
        if (idx === -1) break;
        candidates.push({
          range: [idx, idx + marker.length],
          fingerprint: marker,
        });
        searchFrom = idx + 1;
      }
      return candidates;
    },

    async resolveEditSubTarget(
      _file,
      content,
      anchorRange: Utf16Range,
      payload: EditOperationPayload
    ) {
      const [nodeStart, nodeEnd] = anchorRange;
      const nodeSlice = content.slice(nodeStart, nodeEnd);

      if (payload.operation === "replace_class_token") {
        if (payload.previousToken && payload.previousToken.includes(":")) {
          if (!payload.responsiveIntent) {
            return {
              ok: false,
              code: "RESPONSIVE_INTENT_REQUIRED",
              message:
                "Modifying a responsive class requires explicit responsiveIntent.",
            };
          }
        }
        const classMatch = /className="([^"]*)"/.exec(nodeSlice);
        if (!classMatch || classMatch.index === undefined) {
          return {
            ok: false,
            code: "DYNAMIC_EXPRESSION",
            message:
              "className is not a static string literal; hand off to Agent.",
          };
        }
        const fullLiteral = classMatch[1]!;
        const literalOffsetInNode = classMatch.index + 'className="'.length;
        const targetStart = nodeStart + literalOffsetInNode;
        const targetEnd = targetStart + fullLiteral.length;

        const tokens = fullLiteral.split(/\s+/).filter(Boolean);
        const nextTokens = payload.previousToken
          ? tokens.map((t) =>
              t === payload.previousToken ? payload.nextToken : t
            )
          : [...tokens, payload.nextToken];

        return {
          ok: true,
          targetRange: [targetStart, targetEnd],
          expectedText: fullLiteral,
          replacement: nextTokens.join(" "),
          description: `Replace class "${payload.previousToken ?? "(append)"}" with "${payload.nextToken}"`,
        };
      }

      if (payload.operation === "replace_text") {
        const textMatch = />([^<]+)</.exec(nodeSlice);
        if (!textMatch || textMatch.index === undefined) {
          return {
            ok: false,
            code: "UNSUPPORTED_OPERATION",
            message: "No static text child found in anchor.",
          };
        }
        const oldText = textMatch[1]!;
        const targetStart = nodeStart + textMatch.index + 1;
        const targetEnd = targetStart + oldText.length;
        const replacement = payload.escapeJsxText
          ? escapeJsxText(payload.nextText)
          : payload.nextText;
        return {
          ok: true,
          targetRange: [targetStart, targetEnd],
          expectedText: oldText,
          replacement,
          description: `Update text to "${payload.nextText}"`,
        };
      }

      return {
        ok: false,
        code: "UNSUPPORTED_OPERATION",
        message: `Operation "${payload.operation}" not handled in stub.`,
      };
    },
  };
}

const alwaysValidSyntax: SyntaxValidatorPort = {
  async validate() {
    return { valid: true };
  },
};

describe("EditPlan + EditTransactionEngine (Week 1 Core Invariants)", () => {
  it("applies minimal UTF-16 MagicString patch preserving CJK, Emoji, comments, and CRLF verbatim, then undoes cleanly", async () => {
    const original = [
      "// 中文注释 🚀 — 保留 CRLF 和所有无关字节",
      "export function ProductCard() {",
      '  return <button className="px-4 py-2 text-sm">立即购买 🛒</button>;',
      "}",
      "",
    ].join("\r\n");

    const marker = '<button className="px-4 py-2 text-sm">立即购买 🛒</button>';
    const start = original.indexOf(marker);
    const end = start + marker.length;

    const fs = new InMemoryFileSystemPort("/repo", {
      "src/ProductCard.tsx": original,
    });
    const journal = new InMemoryJournalStore();
    const locator = createTestLocator();
    const engine = new EditTransactionEngine({
      fs,
      journal,
      syntaxValidator: alwaysValidSyntax,
    });

    const anchor: SourceAnchor = {
      sourceId: "src/ProductCard.tsx#btn",
      framework: "react",
      file: "src/ProductCard.tsx",
      fileHash: sha256(original),
      range: [start, end],
      fingerprint: marker,
      confidence: "exact_ast",
    };

    const planned = await createEditPlan(
      {
        changeId: "chg-001",
        anchor,
        observedInstances: 1,
        staticReferrers: 2,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      },
      { fs, locator }
    );

    expect(planned.ok).toBe(true);
    if (!planned.ok) return;

    const applied = await engine.apply(planned.plan);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const afterDisk = await fs.readFile("src/ProductCard.tsx");
    expect(afterDisk).toBe(original.replace("px-4", "px-6"));
    // Verify CRLF and CJK/Emoji comments were preserved bit-for-bit.
    expect(afterDisk.includes("// 中文注释 🚀 — 保留 CRLF 和所有无关字节\r\n")).toBe(
      true
    );

    const undone = await engine.undo("chg-001");
    expect(undone.ok).toBe(true);
    expect(await fs.readFile("src/ProductCard.tsx")).toBe(original);
  });

  it("relocates stale anchor uniquely after unrelated prefix insertion, and refuses ambiguous matches", async () => {
    const marker = '<span className="p-2">标签</span>';
    const original = `export const A = () => <div>${marker}</div>;\n`;
    const start = original.indexOf(marker);

    const anchor: SourceAnchor = {
      sourceId: "src/A.tsx#span",
      framework: "react",
      file: "src/A.tsx",
      fileHash: sha256(original),
      range: [start, start + marker.length],
      fingerprint: marker,
      confidence: "exact_ast",
    };

    // Case 1: unrelated import inserted at top -> unique relocation succeeds
    const withImport = `import React from "react";\n${original}`;
    const fs1 = new InMemoryFileSystemPort("/repo", { "src/A.tsx": withImport });
    const locator = createTestLocator();

    const relocatedPlan = await createEditPlan(
      {
        changeId: "chg-reloc",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "p-2",
          nextToken: "p-4",
        },
      },
      { fs: fs1, locator }
    );
    expect(relocatedPlan.ok).toBe(true);
    if (relocatedPlan.ok) {
      expect(relocatedPlan.relocatedAnchor?.fileHash).toBe(sha256(withImport));
    }

    // Case 2: duplicate sibling added -> ambiguous relocation MUST refuse
    const withDuplicate = `export const A = () => <div>${marker}${marker}</div>;\n`;
    const fs2 = new InMemoryFileSystemPort("/repo", {
      "src/A.tsx": withDuplicate,
    });
    const ambiguous = await createEditPlan(
      {
        changeId: "chg-ambig",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "p-2",
          nextToken: "p-4",
        },
      },
      { fs: fs2, locator }
    );
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe("AMBIGUOUS_RELOCATION");
      expect(ambiguous.handoffToAgentRecommended).toBe(true);
    }
  });

  it("blocks shared-source edits until explicitly confirmed, and rejects low-confidence anchors", async () => {
    const marker = '<button className="px-4">Item</button>';
    const content = `export const List = () => items.map(() => ${marker});\n`;
    const fs = new InMemoryFileSystemPort("/repo", { "src/List.tsx": content });
    const locator = createTestLocator();

    const exactAnchor: SourceAnchor = {
      sourceId: "src/List.tsx#btn",
      framework: "react",
      file: "src/List.tsx",
      fileHash: sha256(content),
      range: [content.indexOf(marker), content.indexOf(marker) + marker.length],
      fingerprint: marker,
      confidence: "exact_ast",
    };

    const cap = evaluateEditCapability({
      anchor: exactAnchor,
      observedInstances: 5,
      staticReferrers: 3,
      supportedOperations: ["replace_class_token"],
    });
    expect(cap.scope).toBe("shared_source");
    expect(cap.observedInstances).toBe(5);
    expect(cap.staticReferrers).toBe(3);

    // Without confirmation -> refused
    const blocked = await createEditPlan(
      {
        changeId: "chg-shared-1",
        anchor: exactAnchor,
        observedInstances: 5,
        staticReferrers: 3,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      },
      { fs, locator }
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("SHARED_SOURCE_CONFIRMATION_REQUIRED");
    }

    // With explicit confirmation -> allowed
    const allowed = await createEditPlan(
      {
        changeId: "chg-shared-2",
        anchor: exactAnchor,
        observedInstances: 5,
        staticReferrers: 3,
        confirmSharedSource: true,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      },
      { fs, locator }
    );
    expect(allowed.ok).toBe(true);

    // Low confidence anchor -> refused and recommends Agent handoff
    const lowConfidence = await createEditPlan(
      {
        changeId: "chg-low",
        anchor: { ...exactAnchor, confidence: "sourcemap_line" },
        observedInstances: 1,
        staticReferrers: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      },
      { fs, locator }
    );
    expect(lowConfidence.ok).toBe(false);
    if (!lowConfidence.ok) {
      expect(lowConfidence.code).toBe("LOW_CONFIDENCE_ANCHOR");
      expect(lowConfidence.handoffToAgentRecommended).toBe(true);
    }
  });

  it("aborts before touching disk when post-edit syntax validation fails", async () => {
    const marker = "<div>Hello</div>";
    const original = `export const X = () => ${marker};\n`;
    const fs = new InMemoryFileSystemPort("/repo", { "src/X.tsx": original });
    const journal = new InMemoryJournalStore();
    const locator = createTestLocator();
    const rejectingValidator: SyntaxValidatorPort = {
      async validate() {
        return { valid: false, error: "Unexpected token" };
      },
    };
    const engine = new EditTransactionEngine({
      fs,
      journal,
      syntaxValidator: rejectingValidator,
    });

    const anchor: SourceAnchor = {
      sourceId: "src/X.tsx#div",
      framework: "react",
      file: "src/X.tsx",
      fileHash: sha256(original),
      range: [original.indexOf(marker), original.indexOf(marker) + marker.length],
      fingerprint: marker,
      confidence: "exact_ast",
    };

    const plan = await createEditPlan(
      {
        changeId: "chg-syntax",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: { operation: "replace_text", nextText: "World" },
      },
      { fs, locator }
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const applied = await engine.apply(plan.plan);
    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.code).toBe("INVALID_SYNTAX_AFTER_EDIT");
    }
    expect(await fs.readFile("src/X.tsx")).toBe(original);
    expect(await journal.get("chg-syntax")).toBeUndefined();
  });

  it("detects concurrent disk modification during undo and preserves user edits; marks uncertain writes as unknown", async () => {
    const marker = '<p className="text-sm">Hi</p>';
    const original = `export const P = () => ${marker};\n`;
    const fs = new InMemoryFileSystemPort("/repo", { "src/P.tsx": original });
    const journal = new InMemoryJournalStore();
    const locator = createTestLocator();
    const engine = new EditTransactionEngine({
      fs,
      journal,
      syntaxValidator: alwaysValidSyntax,
    });

    const anchor: SourceAnchor = {
      sourceId: "src/P.tsx#p",
      framework: "react",
      file: "src/P.tsx",
      fileHash: sha256(original),
      range: [original.indexOf(marker), original.indexOf(marker) + marker.length],
      fingerprint: marker,
      confidence: "exact_ast",
    };

    const plan = await createEditPlan(
      {
        changeId: "chg-conflict",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "text-sm",
          nextToken: "text-base",
        },
      },
      { fs, locator }
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const applied = await engine.apply(plan.plan);
    expect(applied.ok).toBe(true);

    // Simulate user editing the same file in their IDE concurrently
    const userEdit = `${await fs.readFile("src/P.tsx")}// user edit in IDE\n`;
    fs.setFileDirectly("src/P.tsx", userEdit);

    const undone = await engine.undo("chg-conflict");
    expect(undone.ok).toBe(false);
    if (!undone.ok) {
      expect(undone.code).toBe("CONCURRENT_MODIFICATION_CONFLICT");
    }
    // User's edit MUST remain untouched on disk!
    expect(await fs.readFile("src/P.tsx")).toBe(userEdit);

    // Also test uncertain write -> status "unknown" refuses auto-undo
    const plan2 = await createEditPlan(
      {
        changeId: "chg-uncertain",
        anchor: {
          ...anchor,
          fileHash: sha256(userEdit),
          range: [
            userEdit.indexOf('<p className="text-base">Hi</p>'),
            userEdit.indexOf('<p className="text-base">Hi</p>') +
              '<p className="text-base">Hi</p>'.length,
          ],
          fingerprint: '<p className="text-base">Hi</p>',
        },
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "text-base",
          nextToken: "text-lg",
        },
      },
      { fs, locator }
    );
    expect(plan2.ok).toBe(true);
    if (!plan2.ok) return;

    fs.injectNextWriteFailure();
    const uncertainApply = await engine.apply(plan2.plan);
    expect(uncertainApply.ok).toBe(false);
    if (!uncertainApply.ok) {
      expect(uncertainApply.code).toBe("DISK_WRITE_UNCERTAIN");
      expect(uncertainApply.entry?.status).toBe("unknown");
    }

    const undoUncertain = await engine.undo("chg-uncertain");
    expect(undoUncertain.ok).toBe(false);
    if (!undoUncertain.ok) {
      expect(undoUncertain.code).toBe("INVALID_STATE");
    }
  });

  it("marks transaction unknown and returns DISK_WRITE_UNCERTAIN if saving the committed journal entry throws after disk write", async () => {
    const marker = '<button className="p-2">Go</button>';
    const original = `export const B = () => ${marker};\n`;
    const fs = new InMemoryFileSystemPort("/repo", { "src/B.tsx": original });
    const locator = createTestLocator();
    const backing = new InMemoryJournalStore();

    // Case 1: saving "committed" fails, fallback save of "unknown" succeeds
    const flakyJournal1 = {
      async save(entry: Parameters<InMemoryJournalStore["save"]>[0]) {
        if (entry.status === "committed") {
          throw new Error("Simulated journal disk full on commit");
        }
        return backing.save(entry);
      },
      get: (id: string) => backing.get(id),
      list: () => backing.list(),
    };

    const engine1 = new EditTransactionEngine({
      fs,
      journal: flakyJournal1,
      syntaxValidator: alwaysValidSyntax,
    });

    const anchor: SourceAnchor = {
      sourceId: "src/B.tsx#btn",
      framework: "react",
      file: "src/B.tsx",
      fileHash: sha256(original),
      range: [original.indexOf(marker), original.indexOf(marker) + marker.length],
      fingerprint: marker,
      confidence: "exact_ast",
    };

    const planned1 = await createEditPlan(
      {
        changeId: "chg-commit-fail-1",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "p-2",
          nextToken: "p-4",
        },
      },
      { fs, locator }
    );
    expect(planned1.ok).toBe(true);
    if (!planned1.ok) return;

    const applied1 = await engine1.apply(planned1.plan);
    expect(applied1.ok).toBe(false);
    if (!applied1.ok) {
      expect(applied1.code).toBe("DISK_WRITE_UNCERTAIN");
      expect(applied1.entry?.status).toBe("unknown");
      expect(applied1.entry?.error).toContain("Simulated journal disk full");
    }
    // Persisted journal record was updated from "pending" to "unknown"
    const stored1 = await backing.get("chg-commit-fail-1");
    expect(stored1?.status).toBe("unknown");
    // Auto-undo refuses "unknown" entries
    const undo1 = await engine1.undo("chg-commit-fail-1");
    expect(undo1.ok).toBe(false);
    if (!undo1.ok) {
      expect(undo1.code).toBe("INVALID_STATE");
    }

    // Case 2: BOTH "committed" save AND fallback "unknown" save throw -> still returns DISK_WRITE_UNCERTAIN (no unhandled rejection)
    const afterFirst = await fs.readFile("src/B.tsx");
    const marker2 = '<button className="p-4">Go</button>';
    const flakyJournal2 = {
      async save(entry: Parameters<InMemoryJournalStore["save"]>[0]) {
        if (entry.status === "committed" || entry.status === "unknown") {
          throw new Error("Persistent journal failure");
        }
        return backing.save(entry);
      },
      get: (id: string) => backing.get(id),
      list: () => backing.list(),
    };
    const engine2 = new EditTransactionEngine({
      fs,
      journal: flakyJournal2,
      syntaxValidator: alwaysValidSyntax,
    });
    const planned2 = await createEditPlan(
      {
        changeId: "chg-commit-fail-2",
        anchor: {
          ...anchor,
          fileHash: sha256(afterFirst),
          range: [
            afterFirst.indexOf(marker2),
            afterFirst.indexOf(marker2) + marker2.length,
          ],
          fingerprint: marker2,
        },
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "p-4",
          nextToken: "p-8",
        },
      },
      { fs, locator }
    );
    expect(planned2.ok).toBe(true);
    if (!planned2.ok) return;

    const applied2 = await engine2.apply(planned2.plan);
    expect(applied2.ok).toBe(false);
    if (!applied2.ok) {
      expect(applied2.code).toBe("DISK_WRITE_UNCERTAIN");
      expect(applied2.entry?.status).toBe("unknown");
    }
  });

  it("covers capability edge cases, planner error codes, pre-image journal failure, and undo error codes", async () => {
    const marker = '<div className="md:p-4">Hi</div>';
    const original = `export const C = () => ${marker};\n`;
    const fs = new InMemoryFileSystemPort("/repo", { "src/C.tsx": original });
    const journal = new InMemoryJournalStore();
    const locator = createTestLocator();
    const anchor: SourceAnchor = {
      sourceId: "src/C.tsx#div",
      framework: "react",
      file: "src/C.tsx",
      fileHash: sha256(original),
      range: [original.indexOf(marker), original.indexOf(marker) + marker.length],
      fingerprint: marker,
      confidence: "exact_ast",
    };

    // evaluateEditCapability branches
    expect(
      evaluateEditCapability({
        anchor: { ...anchor, confidence: "owner_stack" },
        observedInstances: 0,
        staticReferrers: null,
        supportedOperations: ["replace_text"],
      })
    ).toMatchObject({ canPlan: false, scope: "unknown", operations: [] });

    expect(
      evaluateEditCapability({
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        supportedOperations: ["replace_class_token"],
        hasDynamicBinding: true,
      })
    ).toMatchObject({ canPlan: false, scope: "instance" });

    expect(
      evaluateEditCapability({
        anchor,
        observedInstances: 1,
        staticReferrers: 1,
        supportedOperations: ["replace_class_token"],
        externalClassNamePassed: true,
      })
    ).toMatchObject({ canPlan: false });

    expect(
      evaluateEditCapability({
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        supportedOperations: [],
      })
    ).toMatchObject({ canPlan: false });

    const ops = ["replace_text" as const];
    const singleCap = evaluateEditCapability({
      anchor,
      observedInstances: 1,
      staticReferrers: null,
      supportedOperations: ops,
    });
    expect(singleCap.canPlan).toBe(true);
    expect(singleCap.reason).toBeUndefined();
    expect(singleCap.operations).not.toBe(ops);

    // createEditPlan error branches
    const outOfRoot = await createEditPlan(
      {
        changeId: "chg-oof",
        anchor: { ...anchor, file: "../outside.tsx" },
        observedInstances: 1,
        staticReferrers: 0,
        payload: { operation: "replace_text", nextText: "x" },
      },
      { fs, locator }
    );
    expect(outOfRoot.ok).toBe(false);
    if (!outOfRoot.ok) expect(outOfRoot.code).toBe("PATH_OUT_OF_ROOT");

    const missingFile = await createEditPlan(
      {
        changeId: "chg-missing",
        anchor: { ...anchor, file: "src/Missing.tsx" },
        observedInstances: 1,
        staticReferrers: 0,
        payload: { operation: "replace_text", nextText: "x" },
      },
      { fs, locator }
    );
    expect(missingFile.ok).toBe(false);
    if (!missingFile.ok) expect(missingFile.code).toBe("FILE_NOT_FOUND");

    const invalidRange = await createEditPlan(
      {
        changeId: "chg-bad-range",
        anchor: { ...anchor, range: [0, original.length + 10] },
        observedInstances: 1,
        staticReferrers: 0,
        payload: { operation: "replace_text", nextText: "x" },
      },
      { fs, locator }
    );
    expect(invalidRange.ok).toBe(false);
    if (!invalidRange.ok) expect(invalidRange.code).toBe("INVALID_RANGE");

    const staleZeroCandidates = await createEditPlan(
      {
        changeId: "chg-stale-0",
        anchor: {
          ...anchor,
          fileHash: "0".repeat(64),
          fingerprint: "nonexistent-marker",
        },
        observedInstances: 1,
        staticReferrers: 0,
        payload: { operation: "replace_text", nextText: "x" },
      },
      { fs, locator }
    );
    expect(staleZeroCandidates.ok).toBe(false);
    if (!staleZeroCandidates.ok) expect(staleZeroCandidates.code).toBe("STALE_ANCHOR");

    const responsiveRequired = await createEditPlan(
      {
        changeId: "chg-resp",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "md:p-4",
          nextToken: "md:p-6",
        },
      },
      { fs, locator }
    );
    expect(responsiveRequired.ok).toBe(false);
    if (!responsiveRequired.ok) {
      expect(responsiveRequired.code).toBe("RESPONSIVE_INTENT_REQUIRED");
      expect(responsiveRequired.handoffToAgentRecommended).toBe(false);
    }

    const unsupportedOp = await createEditPlan(
      {
        changeId: "chg-unsup",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_style_property",
          property: "color",
          nextValue: "red",
        },
      },
      { fs, locator }
    );
    expect(unsupportedOp.ok).toBe(false);
    if (!unsupportedOp.ok) {
      expect(unsupportedOp.code).toBe("UNSUPPORTED_OPERATION");
      expect(unsupportedOp.handoffToAgentRecommended).toBe(true);
    }

    // replace_text with escapeJsxText
    const textPlan = await createEditPlan(
      {
        changeId: "chg-text-esc",
        anchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_text",
          nextText: "A < B & {C}",
          escapeJsxText: true,
        },
      },
      { fs, locator }
    );
    expect(textPlan.ok).toBe(true);
    if (!textPlan.ok) return;
    expect(textPlan.plan.replacement).toBe("A &lt; B &amp; &#123;C&#125;");

    // Pre-image journal write failure -> aborts before touching disk
    const failingJournal = {
      async save() {
        throw new Error("Permission denied");
      },
      async get() {
        return undefined;
      },
      async list() {
        return [];
      },
    };
    const failingEngine = new EditTransactionEngine({
      fs,
      journal: failingJournal,
      syntaxValidator: alwaysValidSyntax,
    });
    const jFail = await failingEngine.apply(textPlan.plan);
    expect(jFail.ok).toBe(false);
    if (!jFail.ok) expect(jFail.code).toBe("JOURNAL_WRITE_FAILED");
    expect(await fs.readFile("src/C.tsx")).toBe(original);

    // EditTransactionEngine apply error branches: PATH_OUT_OF_ROOT, IO_ERROR, FILE_HASH_MISMATCH, EXPECTED_TEXT_MISMATCH
    const engine = new EditTransactionEngine({
      fs,
      journal,
      syntaxValidator: alwaysValidSyntax,
    });
    const applyEscape = await engine.apply({
      ...textPlan.plan,
      file: "../evil.tsx",
    });
    expect(applyEscape.ok).toBe(false);
    if (!applyEscape.ok) expect(applyEscape.code).toBe("PATH_OUT_OF_ROOT");

    const applyMissing = await engine.apply({
      ...textPlan.plan,
      file: "src/NoSuch.tsx",
    });
    expect(applyMissing.ok).toBe(false);
    if (!applyMissing.ok) expect(applyMissing.code).toBe("IO_ERROR");

    const applyHashMismatch = await engine.apply({
      ...textPlan.plan,
      baseFileHash: "f".repeat(64),
    });
    expect(applyHashMismatch.ok).toBe(false);
    if (!applyHashMismatch.ok) expect(applyHashMismatch.code).toBe("FILE_HASH_MISMATCH");

    const applySliceMismatch = await engine.apply({
      ...textPlan.plan,
      expectedText: "WRONG",
    });
    expect(applySliceMismatch.ok).toBe(false);
    if (!applySliceMismatch.ok) expect(applySliceMismatch.code).toBe("EXPECTED_TEXT_MISMATCH");

    // Zero-length insertion (start === end) + successful apply + undo + double undo
    const insertPos = original.indexOf("Hi");
    const insertApplied = await engine.apply({
      ...textPlan.plan,
      changeId: "chg-insert",
      targetRange: [insertPos, insertPos],
      expectedText: "",
      replacement: "Say ",
    });
    expect(insertApplied.ok).toBe(true);
    expect(await fs.readFile("src/C.tsx")).toContain(">Say Hi<");

    expect((await engine.undo("non-existent-id")).ok).toBe(false);
    const firstUndo = await engine.undo("chg-insert");
    expect(firstUndo.ok).toBe(true);
    expect(await fs.readFile("src/C.tsx")).toBe(original);

    const secondUndo = await engine.undo("chg-insert");
    expect(secondUndo.ok).toBe(false);
    if (!secondUndo.ok) expect(secondUndo.code).toBe("INVALID_STATE");
  });
});
