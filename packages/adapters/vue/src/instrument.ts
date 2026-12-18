import { parse } from "@vue/compiler-sfc";
import {
  ElementTypes,
  NodeTypes,
  type ElementNode,
  type TemplateChildNode,
} from "@vue/compiler-dom";
import MagicString, { type SourceMap } from "magic-string";
import type {
  PevLocPayload,
  SourceAnchor,
  Utf16Range,
} from "@pev/protocol";
import { sha256 } from "@pev/core";
import { PEV_LOC_ATTR, encodePevLoc } from "@pev/core/loc";

export interface InstrumentVueOptions {
  /** Project-relative path to the `.vue` SFC file. */
  file: string;
}

export interface InstrumentVueResult {
  code: string;
  map: SourceMap | null;
  anchors: SourceAnchor[];
  instrumentedCount: number;
}

export interface VueNativeElementRecord {
  tag: string;
  range: Utf16Range;
  insertOffset: number;
  fingerprint: string;
  hasPevLoc: boolean;
}

export interface VueNativeElementAstRecord extends VueNativeElementRecord {
  node: ElementNode;
  templateStartOffset: number;
}

export type CollectVueElementsWithAstResult =
  | {
      ok: true;
      normalizedFile: string;
      templateStartOffset: number;
      elements: VueNativeElementAstRecord[];
    }
  | {
      ok: false;
      normalizedFile: string;
    };

export type CollectVueElementsResult =
  | {
      ok: true;
      normalizedFile: string;
      elements: VueNativeElementRecord[];
    }
  | {
      ok: false;
      normalizedFile: string;
    };

/**
 * Vue built-ins and structural wrappers that must never receive `data-pev-loc`
 * even if a template compiler version classifies any of them with `ElementTypes.ELEMENT`.
 */
const EXCLUDED_VUE_TAGS = new Set<string>([
  "template",
  "slot",
  "component",
  "transition",
  "transition-group",
  "transitiongroup",
  "keep-alive",
  "keepalive",
  "teleport",
  "suspense",
]);

const MAX_CLASS_FINGERPRINT_LEN = 48;

export function normalizeVueFilePath(file: string): string {
  const posix = file.replace(/\\/g, "/");
  return posix.startsWith("./") ? posix.slice(2) : posix;
}

function sanitizeFingerprintSegment(value: string): string {
  return value.trim().replace(/\s+/g, " ").replace(/\|/g, "_");
}

function isInstrumentableNativeElement(node: ElementNode): boolean {
  if (node.type !== NodeTypes.ELEMENT) {
    return false;
  }
  if (node.tagType !== ElementTypes.ELEMENT) {
    return false;
  }
  if (EXCLUDED_VUE_TAGS.has(node.tag.toLowerCase())) {
    return false;
  }
  return true;
}

function hasPevLocProp(node: ElementNode): boolean {
  for (const prop of node.props) {
    if (
      prop.type === NodeTypes.ATTRIBUTE &&
      prop.name.toLowerCase() === PEV_LOC_ATTR
    ) {
      return true;
    }
    if (
      prop.type === NodeTypes.DIRECTIVE &&
      prop.name === "bind" &&
      prop.arg &&
      prop.arg.type === NodeTypes.SIMPLE_EXPRESSION &&
      prop.arg.isStatic &&
      prop.arg.content.toLowerCase() === PEV_LOC_ATTR
    ) {
      return true;
    }
  }
  return false;
}

function computeVueElementFingerprint(
  node: ElementNode,
  ancestorTags: readonly string[]
): string {
  let staticId: string | undefined;
  let staticTestId: string | undefined;
  let staticClassPrefix: string | undefined;
  let hasVFor = false;

  for (const prop of node.props) {
    if (prop.type === NodeTypes.ATTRIBUTE) {
      const name = prop.name.toLowerCase();
      const rawValue = prop.value?.content;
      if (!rawValue || rawValue.trim().length === 0) {
        continue;
      }
      if (name === "id") {
        staticId = sanitizeFingerprintSegment(rawValue);
      } else if (name === "data-testid") {
        staticTestId = sanitizeFingerprintSegment(rawValue);
      } else if (name === "class") {
        staticClassPrefix = sanitizeFingerprintSegment(rawValue).slice(
          0,
          MAX_CLASS_FINGERPRINT_LEN
        );
      }
    } else if (prop.type === NodeTypes.DIRECTIVE && prop.name === "for") {
      hasVFor = true;
    }
  }

  const path =
    ancestorTags.length > 0
      ? `${ancestorTags.join(">")}>${node.tag}`
      : node.tag;

  const segments: string[] = ["vue3", `tag=${node.tag}`, `path=${path}`];
  if (staticId) {
    segments.push(`id=${staticId}`);
  }
  if (staticTestId) {
    segments.push(`testid=${staticTestId}`);
  }
  if (staticClassPrefix) {
    segments.push(`class=${staticClassPrefix}`);
  }
  if (hasVFor) {
    segments.push("vfor=1");
  }
  return segments.join("|");
}

/**
 * Verifies full-SFC UTF-16 code unit offsets for a template AST element node.
 * `@vue/compiler-sfc` reports `node.loc` offsets relative to the full `.vue` SFC string;
 * we validate exact slice alignment against `code` (with a verified template-base fallback)
 * so CJK, Emoji surrogate pairs, CRLF/LF, and preceding `<script>` blocks never drift.
 */
export function resolveSfcLocRange(
  code: string,
  templateStartOffset: number,
  loc: { start: { offset: number }; end: { offset: number }; source: string }
): Utf16Range | null {
  const rawStart = loc.start.offset;
  const rawEnd = loc.end.offset;

  if (
    rawStart >= 0 &&
    rawEnd <= code.length &&
    rawStart <= rawEnd &&
    code.slice(rawStart, rawEnd) === loc.source
  ) {
    return [rawStart, rawEnd] as const;
  }

  const shiftedStart = templateStartOffset + rawStart;
  const shiftedEnd = templateStartOffset + rawEnd;
  if (
    shiftedStart >= 0 &&
    shiftedEnd <= code.length &&
    shiftedStart <= shiftedEnd &&
    code.slice(shiftedStart, shiftedEnd) === loc.source
  ) {
    return [shiftedStart, shiftedEnd] as const;
  }

  return null;
}

function resolveFullSfcRange(
  code: string,
  templateStartOffset: number,
  node: ElementNode
): Utf16Range | null {
  const expectedOpen = `<${node.tag}`;
  const range = resolveSfcLocRange(code, templateStartOffset, node.loc);
  if (!range) {
    return null;
  }
  if (code.slice(range[0], range[0] + expectedOpen.length) !== expectedOpen) {
    return null;
  }
  return range;
}

/**
 * Parses a Vue 3 `.vue` SFC and collects all native HTML/SVG/MathML elements inside
 * `<template>` along with their AST `ElementNode` references and verified full-SFC
 * UTF-16 ranges.
 */
export function collectVueNativeElementsWithAst(
  code: string,
  file: string
): CollectVueElementsWithAstResult {
  const normalizedFile = normalizeVueFilePath(file);

  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(code, { filename: normalizedFile });
  } catch {
    return { ok: false, normalizedFile };
  }

  if (parsed.errors.length > 0) {
    return { ok: false, normalizedFile };
  }

  const template = parsed.descriptor.template;
  if (!template || !template.ast) {
    return { ok: false, normalizedFile };
  }

  if (template.lang && template.lang.toLowerCase() !== "html") {
    return { ok: false, normalizedFile };
  }

  const templateStartOffset = template.loc.start.offset;
  const elements: VueNativeElementAstRecord[] = [];
  const ancestorTags: string[] = [];

  const visitChildren = (children: readonly TemplateChildNode[]): void => {
    for (const child of children) {
      if (child.type === NodeTypes.ELEMENT) {
        if (isInstrumentableNativeElement(child)) {
          const range = resolveFullSfcRange(code, templateStartOffset, child);
          if (range) {
            elements.push({
              tag: child.tag,
              range,
              insertOffset: range[0] + 1 + child.tag.length,
              fingerprint: computeVueElementFingerprint(child, ancestorTags),
              hasPevLoc: hasPevLocProp(child),
              node: child,
              templateStartOffset,
            });
          }
        }

        if (child.children.length > 0) {
          ancestorTags.push(child.tag);
          visitChildren(child.children);
          ancestorTags.pop();
        }
      } else if (child.type === NodeTypes.IF) {
        for (const branch of child.branches) {
          visitChildren(branch.children);
        }
      } else if (child.type === NodeTypes.FOR) {
        visitChildren(child.children);
      }
    }
  };

  visitChildren(template.ast.children);

  return {
    ok: true,
    normalizedFile,
    templateStartOffset,
    elements,
  };
}

/**
 * Parses a Vue 3 `.vue` SFC and collects all native HTML/SVG/MathML elements inside
 * `<template>` with exact full-SFC UTF-16 ranges and structural fingerprints.
 * Shared by both compile-time instrumentation and `VueAstLocator` relocation.
 */
export function collectVueNativeElements(
  code: string,
  file: string
): CollectVueElementsResult {
  const result = collectVueNativeElementsWithAst(code, file);
  if (!result.ok) {
    return { ok: false, normalizedFile: result.normalizedFile };
  }
  return {
    ok: true,
    normalizedFile: result.normalizedFile,
    elements: result.elements.map(
      ({ tag, range, insertOffset, fingerprint, hasPevLoc }) => ({
        tag,
        range,
        insertOffset,
        fingerprint,
        hasPevLoc,
      })
    ),
  };
}

/**
 * Instruments native HTML elements inside a Vue 3 SFC `<template>` block with
 * `data-pev-loc="v1:<base64url-json>"`.
 *
 * Strictly skips custom components, `<slot>`, `<template>`, `<Transition>`,
 * `<KeepAlive>`, `<Teleport>`, `<Suspense>`, `<component>`, and elements already
 * carrying `data-pev-loc` (static or v-bind), preventing Vue attribute-inheritance
 * warnings on multi-root and `inheritAttrs: false` components.
 */
export function instrumentVueSfc(
  code: string,
  options: InstrumentVueOptions
): InstrumentVueResult {
  const collected = collectVueNativeElements(code, options.file);
  if (!collected.ok) {
    return {
      code,
      map: null,
      anchors: [],
      instrumentedCount: 0,
    };
  }

  const targets = collected.elements.filter((el) => !el.hasPevLoc);
  if (targets.length === 0) {
    return {
      code,
      map: null,
      anchors: [],
      instrumentedCount: 0,
    };
  }

  const fileHash = sha256(code);
  const magic = new MagicString(code);
  const anchors: SourceAnchor[] = [];

  for (const el of targets) {
    const [start, end] = el.range;
    const sourceId = `vue3:${collected.normalizedFile}:${start}:${end}`;

    const payload: PevLocPayload = {
      v: 1,
      id: sourceId,
      fw: "vue3",
      f: collected.normalizedFile,
      h: fileHash,
      r: [start, end] as const,
      fp: el.fingerprint,
    };

    const encoded = encodePevLoc(payload);
    magic.appendLeft(el.insertOffset, ` ${PEV_LOC_ATTR}="${encoded}"`);

    anchors.push({
      sourceId,
      framework: "vue3",
      file: collected.normalizedFile,
      fileHash,
      range: [start, end] as const,
      fingerprint: el.fingerprint,
      confidence: "exact_ast",
    });
  }

  return {
    code: magic.toString(),
    map: magic.generateMap({
      source: collected.normalizedFile,
      includeContent: true,
      hires: true,
    }),
    anchors,
    instrumentedCount: anchors.length,
  };
}
