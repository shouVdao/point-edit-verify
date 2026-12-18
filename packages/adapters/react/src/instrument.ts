import MagicString from "magic-string";
import type { PevLocPayload, SourceAnchor } from "@pev/protocol";
import { sha256 } from "@pev/core";
import {
  PEV_LOC_ATTR,
  encodePevLoc,
  pevLocToAnchor,
} from "@pev/core/loc";
import {
  collectNativeJsxElements,
  findJsxAttributes,
  normalizePosixPath,
  parseReactSource,
} from "./ast.js";

export interface InstrumentReactOptions {
  /** Normalized project-relative file path (e.g. "src/components/Card.tsx"). */
  file: string;
}

export interface InstrumentReactResult {
  code: string;
  map: ReturnType<MagicString["generateMap"]> | null;
  anchors: SourceAnchor[];
  instrumentedCount: number;
}

/**
 * Instruments native HTML lowercase JSX opening elements in a React TSX/JSX/JS/TS module
 * with development-only `data-pev-loc` attributes encoding exact UTF-16 AST anchors.
 *
 * - Targets ONLY native lowercase HTML tags (`/^[a-z][a-z0-9-]*$/`).
 * - Never instruments custom components, member expressions, or JSX Fragments.
 * - Traverses inside `createPortal(...)`, Fragments, `.map(...)`, conditionals, ternaries,
 *   and function/arrow/class components.
 * - Skips elements that already carry `data-pev-loc` (idempotent).
 * - Returns cleanly without throwing on syntax errors or non-JSX files.
 */
export function instrumentReactSource(
  code: string,
  options: InstrumentReactOptions
): InstrumentReactResult {
  const normalizedFile = normalizePosixPath(options.file);
  const parsed = parseReactSource(normalizedFile, code);
  if (!parsed.ok || !parsed.program) {
    return {
      code,
      map: null,
      anchors: [],
      instrumentedCount: 0,
    };
  }

  const nativeElements = collectNativeJsxElements(parsed.program);
  if (nativeElements.length === 0) {
    return {
      code,
      map: null,
      anchors: [],
      instrumentedCount: 0,
    };
  }

  const fileHash = sha256(code);
  const ms = new MagicString(code);
  const anchors: SourceAnchor[] = [];
  let instrumentedCount = 0;

  for (const entry of nativeElements) {
    const { element, fingerprint } = entry;
    const opening = element.openingElement;

    if (findJsxAttributes(opening, PEV_LOC_ATTR).length > 0) {
      continue;
    }

    const range = [element.start, element.end] as const;
    const sourceId = `react:${normalizedFile}:${range[0]}:${range[1]}`;
    const payload: PevLocPayload = {
      v: 1,
      id: sourceId,
      fw: "react",
      f: normalizedFile,
      h: fileHash,
      r: range,
      fp: fingerprint,
    };

    const encoded = encodePevLoc(payload);
    ms.appendRight(opening.name.end, ` ${PEV_LOC_ATTR}="${encoded}"`);
    anchors.push(pevLocToAnchor(payload));
    instrumentedCount += 1;
  }

  if (instrumentedCount === 0) {
    return {
      code,
      map: null,
      anchors: [],
      instrumentedCount: 0,
    };
  }

  return {
    code: ms.toString(),
    map: ms.generateMap({
      source: normalizedFile,
      hires: true,
      includeContent: true,
    }),
    anchors,
    instrumentedCount,
  };
}
