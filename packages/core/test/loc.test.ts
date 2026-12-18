import { describe, expect, it } from "vitest";
import type { PevLocPayload, SourceAnchor } from "@pev/protocol";
import {
  PEV_LOC_ATTR,
  PEV_LOC_PREFIX,
  anchorToPevLoc,
  decodePevLoc,
  encodePevLoc,
  pevLocToAnchor,
} from "../src/loc.js";

describe("@pev/core/loc", () => {
  it("exposes standard attribute and version prefix constants", () => {
    expect(PEV_LOC_ATTR).toBe("data-pev-loc");
    expect(PEV_LOC_PREFIX).toBe("v1:");
  });

  it("round-trips ASCII, CJK, and Emoji payloads without padding or URL-unsafe characters", () => {
    const payloads: PevLocPayload[] = [
      {
        v: 1,
        id: "src/App.tsx::div#0",
        fw: "react",
        f: "src/App.tsx",
        h: "a".repeat(64),
        r: [42, 128],
        fp: "div.p-4#hero",
      },
      {
        v: 1,
        id: "src/组件/卡片🚀.vue::section#1",
        fw: "vue3",
        f: "src/组件/卡片🚀.vue",
        h: "b".repeat(64),
        r: [0, 0],
        fp: "section[title='你好🌍']",
      },
      {
        v: 1,
        id: "a",
        fw: "react",
        f: "x",
        h: "0",
        r: [1, 2],
        fp: "p",
      },
    ];

    for (const payload of payloads) {
      const encoded = encodePevLoc(payload);
      expect(encoded.startsWith("v1:")).toBe(true);
      const body = encoded.slice(3);
      expect(body).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodePevLoc(encoded)).toEqual(payload);
    }
  });

  it("converts seamlessly between PevLocPayload and SourceAnchor", () => {
    const anchor: SourceAnchor = {
      sourceId: "src/Card.tsx::button#2",
      framework: "react",
      file: "src/Card.tsx",
      fileHash: "deadbeef".repeat(8),
      range: [100, 215],
      fingerprint: "button:Save",
      confidence: "exact_ast",
    };

    const payload = anchorToPevLoc(anchor);
    expect(payload).toEqual({
      v: 1,
      id: anchor.sourceId,
      fw: anchor.framework,
      f: anchor.file,
      h: anchor.fileHash,
      r: [100, 215],
      fp: anchor.fingerprint,
    });

    const roundTripped = pevLocToAnchor(decodePevLoc(encodePevLoc(payload))!);
    expect(roundTripped).toEqual(anchor);
  });

  it("returns null for malformed prefixes, invalid base64url, bad JSON, or invalid schema", () => {
    expect(decodePevLoc("")).toBeNull();
    expect(decodePevLoc("v2:abc")).toBeNull();
    expect(decodePevLoc("v1:")).toBeNull();
    expect(decodePevLoc("v1:a")).toBeNull();
    expect(decodePevLoc("v1:not+valid/base64=")).toBeNull();

    // Non-canonical trailing padding bits
    expect(decodePevLoc("v1:AB")).toBeNull();

    // Invalid UTF-8 bytes (0xff, 0xfe)
    const invalidUtf8Base64Url = Buffer.from([0xff, 0xfe]).toString("base64url");
    expect(decodePevLoc(`v1:${invalidUtf8Base64Url}`)).toBeNull();

    // Valid base64url of invalid JSON
    const badJson = Buffer.from("{bad", "utf8").toString("base64url");
    expect(decodePevLoc(`v1:${badJson}`)).toBeNull();

    // Invalid version or fields
    const wrongVersion = Buffer.from(
      JSON.stringify({ v: 2, id: "a", fw: "react", f: "a.tsx", h: "1", r: [0, 1], fp: "div" }),
      "utf8"
    ).toString("base64url");
    expect(decodePevLoc(`v1:${wrongVersion}`)).toBeNull();

    // Invalid range (end < start, negative, non-integer)
    for (const badRange of [
      [-1, 5],
      [10, 5],
      [1.5, 5],
      [1],
      ["0", "1"],
    ]) {
      const encoded = Buffer.from(
        JSON.stringify({ v: 1, id: "a", fw: "react", f: "a.tsx", h: "1", r: badRange, fp: "div" }),
        "utf8"
      ).toString("base64url");
      expect(decodePevLoc(`v1:${encoded}`)).toBeNull();
    }
  });
});
