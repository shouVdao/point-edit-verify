import type { ContractCheckResult } from "@pev/protocol";
import {
  isJsonObject,
  stableJsonStringify,
  type JsonObject,
} from "./evidence-bundle.js";
import { normalizePosixRelative } from "./invariant-matcher.js";

const MAX_OPENAPI_SCHEMA_DEPTH = 4;

const HTTP_METHODS = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
] as const;

const UNSUPPORTED_COMPOSITION_KEYWORDS = [
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "discriminator",
] as const;

const UNSUPPORTED_CONSTRAINT_KEYWORDS = [
  "pattern",
  "format",
  "multipleOf",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "const",
  "prefixItems",
  "contains",
  "minContains",
  "maxContains",
  "dependentRequired",
  "dependentSchemas",
  "if",
  "then",
  "else",
  "readOnly",
  "writeOnly",
  "propertyNames",
  "patternProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contentEncoding",
  "contentMediaType",
] as const;

const PARAMETER_SERIALIZATION_KEYWORDS = [
  "style",
  "explode",
  "allowReserved",
  "allowEmptyValue",
] as const;

type OpenApiDirection = "request" | "response";

type RefResolutionResult =
  | { ok: true; value: JsonObject; visitedRefs: Set<string> }
  | { ok: false; reason: string };

function decodeJsonPointerSegment(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

function resolveOpenApiObjectRef(
  rootSpec: JsonObject,
  node: unknown,
  inheritedVisited?: ReadonlySet<string>
): RefResolutionResult {
  if (!isJsonObject(node)) {
    return { ok: false, reason: "schema node is not a JSON object" };
  }
  const visited = new Set<string>(inheritedVisited);
  let current: unknown = node;

  while (isJsonObject(current) && typeof current.$ref === "string") {
    const ref = current.$ref;
    if (!ref.startsWith("#/")) {
      return {
        ok: false,
        reason: `external or unsupported $ref "${ref}"`,
      };
    }
    if (visited.has(ref)) {
      return {
        ok: false,
        reason: `cyclic $ref "${ref}"`,
      };
    }
    visited.add(ref);
    const segments = ref.slice(2).split("/").map(decodeJsonPointerSegment);
    let target: unknown = rootSpec;
    for (const seg of segments) {
      if (!isJsonObject(target) || !(seg in target)) {
        return {
          ok: false,
          reason: `unresolvable $ref "${ref}"`,
        };
      }
      target = target[seg];
    }
    current = target;
  }

  if (!isJsonObject(current)) {
    return { ok: false, reason: "resolved $ref target is not a JSON object" };
  }
  return { ok: true, value: current, visitedRefs: visited };
}

/**
 * Deeply compares two OpenAPI values across `beforeRoot` and `afterRoot`, resolving
 * internal `$ref` targets with cycle detection so unchanged `$ref`-bearing subtrees
 * (such as an untouched `oneOf` elsewhere in the spec) never emit false-positive
 * `uncheckedAreas`, while edits inside `components.schemas` ARE detected.
 */
function areOpenApiSubtreesEqual(
  beforeRoot: JsonObject,
  beforeVal: unknown,
  afterRoot: JsonObject,
  afterVal: unknown,
  seenPairs = new Set<string>(),
  depth = 0
): boolean {
  if (depth > 32) {
    return false;
  }
  if (beforeVal === afterVal) {
    return true;
  }
  if (beforeVal === null || afterVal === null) {
    return beforeVal === afterVal;
  }
  if (typeof beforeVal !== typeof afterVal) {
    return false;
  }
  if (typeof beforeVal !== "object") {
    return beforeVal === afterVal;
  }
  if (Array.isArray(beforeVal) || Array.isArray(afterVal)) {
    if (!Array.isArray(beforeVal) || !Array.isArray(afterVal)) {
      return false;
    }
    if (beforeVal.length !== afterVal.length) {
      return false;
    }
    for (let i = 0; i < beforeVal.length; i += 1) {
      if (
        !areOpenApiSubtreesEqual(
          beforeRoot,
          beforeVal[i],
          afterRoot,
          afterVal[i],
          seenPairs,
          depth + 1
        )
      ) {
        return false;
      }
    }
    return true;
  }

  const bObj = beforeVal as JsonObject;
  const aObj = afterVal as JsonObject;
  const bRef = typeof bObj.$ref === "string" ? bObj.$ref : undefined;
  const aRef = typeof aObj.$ref === "string" ? aObj.$ref : undefined;

  if (bRef !== undefined || aRef !== undefined) {
    const pairKey = `${bRef ?? "<inline>"}|${aRef ?? "<inline>"}`;
    if (bRef !== undefined && aRef !== undefined && seenPairs.has(pairKey)) {
      return true;
    }
    const bRes = resolveOpenApiObjectRef(beforeRoot, bObj);
    const aRes = resolveOpenApiObjectRef(afterRoot, aObj);
    if (!bRes.ok || !aRes.ok) {
      return stableJsonStringify(bObj) === stableJsonStringify(aObj);
    }
    const nextPairs = new Set(seenPairs);
    if (bRef !== undefined && aRef !== undefined) {
      nextPairs.add(pairKey);
    }
    return areOpenApiSubtreesEqual(
      beforeRoot,
      bRes.value,
      afterRoot,
      aRes.value,
      nextPairs,
      depth + 1
    );
  }

  const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
  const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
  if (bKeys.length !== aKeys.length) {
    return false;
  }
  for (const key of bKeys) {
    if (!(key in aObj)) {
      return false;
    }
    if (
      !areOpenApiSubtreesEqual(
        beforeRoot,
        bObj[key],
        afterRoot,
        aObj[key],
        seenPairs,
        depth + 1
      )
    ) {
      return false;
    }
  }
  return true;
}

function extractSchemaTypesAndNullability(schema: JsonObject): {
  types: Set<string>;
  nullable: boolean;
  hasExplicitType: boolean;
} {
  const types = new Set<string>();
  let nullable = schema.nullable === true;
  let hasExplicitType = false;
  if (typeof schema.type === "string") {
    hasExplicitType = true;
    if (schema.type === "null") {
      nullable = true;
    } else {
      types.add(schema.type);
    }
  } else if (Array.isArray(schema.type) && schema.type.length > 0) {
    hasExplicitType = true;
    for (const item of schema.type) {
      if (item === "null") {
        nullable = true;
      } else if (typeof item === "string") {
        types.add(item);
      }
    }
  }
  return { types, nullable, hasExplicitType };
}

/**
 * Returns true iff every value accepted by `narrow` is also accepted by `wide`
 * (respecting OpenAPI / JSON Schema numeric subtyping: `integer` is a subset of `number`).
 */
function isTypeSetSubset(
  narrow: ReadonlySet<string>,
  wide: ReadonlySet<string>
): boolean {
  for (const t of narrow) {
    if (wide.has(t)) {
      continue;
    }
    if (t === "integer" && wide.has("number")) {
      continue;
    }
    return false;
  }
  return true;
}

function formatTypeSet(types: ReadonlySet<string>): string {
  const sorted = Array.from(types).sort();
  return sorted.length === 1 ? sorted[0]! : `[${sorted.join(", ")}]`;
}

function compareOpenApiSchemas(params: {
  beforeRoot: JsonObject;
  rawBefore: unknown;
  afterRoot: JsonObject;
  rawAfter: unknown;
  direction: OpenApiDirection;
  context: string;
  pathLabel: string;
  depth: number;
  breaking: string[];
  unchecked: string[];
  visitedBefore?: ReadonlySet<string>;
  visitedAfter?: ReadonlySet<string>;
}): void {
  const {
    beforeRoot,
    rawBefore,
    afterRoot,
    rawAfter,
    direction,
    context,
    pathLabel,
    depth,
    breaking,
    unchecked,
    visitedBefore,
    visitedAfter,
  } = params;

  // Fast path: identical subtrees (including identical $ref targets) have zero drift
  if (areOpenApiSubtreesEqual(beforeRoot, rawBefore, afterRoot, rawAfter)) {
    return;
  }

  const bRes = resolveOpenApiObjectRef(beforeRoot, rawBefore, visitedBefore);
  const aRes = resolveOpenApiObjectRef(afterRoot, rawAfter, visitedAfter);
  if (!bRes.ok || !aRes.ok) {
    const reason = !bRes.ok ? bRes.reason : !aRes.ok ? aRes.reason : "unknown";
    unchecked.push(
      `${context}: unable to fully evaluate changed schema at "${pathLabel}" (${reason}).`
    );
    return;
  }

  if (depth > MAX_OPENAPI_SCHEMA_DEPTH) {
    unchecked.push(
      `${context}: schema change at "${pathLabel}" exceeds supported recursion depth (${MAX_OPENAPI_SCHEMA_DEPTH}).`
    );
    return;
  }

  const bSchema = bRes.value;
  const aSchema = aRes.value;

  // 1. Detect changes touching unsupported composition / polymorphism constructs
  for (const kw of UNSUPPORTED_COMPOSITION_KEYWORDS) {
    if (bSchema[kw] !== undefined || aSchema[kw] !== undefined) {
      if (
        !areOpenApiSubtreesEqual(
          beforeRoot,
          bSchema[kw],
          afterRoot,
          aSchema[kw]
        )
      ) {
        unchecked.push(
          `${context}: changed unsupported schema construct "${kw}" at "${pathLabel}".`
        );
      }
    }
  }

  // 2. Direction-sensitive type & nullability checks (contravariant request / covariant response)
  const bTypeInfo = extractSchemaTypesAndNullability(bSchema);
  const aTypeInfo = extractSchemaTypesAndNullability(aSchema);
  const bHasComposition = UNSUPPORTED_COMPOSITION_KEYWORDS.some(
    (kw) => bSchema[kw] !== undefined
  );

  if (bTypeInfo.hasExplicitType && aTypeInfo.hasExplicitType) {
    if (bTypeInfo.types.size > 0 && aTypeInfo.types.size > 0) {
      if (direction === "request") {
        if (!isTypeSetSubset(bTypeInfo.types, aTypeInfo.types)) {
          breaking.push(
            `${context}: request field "${pathLabel}" changed type from "${formatTypeSet(bTypeInfo.types)}" to "${formatTypeSet(aTypeInfo.types)}".`
          );
        }
      } else {
        if (!isTypeSetSubset(aTypeInfo.types, bTypeInfo.types)) {
          breaking.push(
            `${context}: response property "${pathLabel}" changed type from "${formatTypeSet(bTypeInfo.types)}" to "${formatTypeSet(aTypeInfo.types)}".`
          );
        }
      }
    } else if (bTypeInfo.types.size > 0 && aTypeInfo.types.size === 0) {
      // `aSchema` is explicitly `type: "null"`
      if (direction === "request") {
        breaking.push(
          `${context}: request field "${pathLabel}" narrowed type from "${formatTypeSet(bTypeInfo.types)}" to "null".`
        );
      }
    } else if (bTypeInfo.types.size === 0 && aTypeInfo.types.size > 0) {
      // `bSchema` is explicitly `type: "null"`
      if (direction === "response") {
        breaking.push(
          `${context}: response property "${pathLabel}" widened type from "null" to "${formatTypeSet(aTypeInfo.types)}".`
        );
      }
    }

    if (direction === "request" && bTypeInfo.nullable && !aTypeInfo.nullable) {
      breaking.push(
        `${context}: request field "${pathLabel}" is no longer nullable.`
      );
    } else if (
      direction === "response" &&
      !bTypeInfo.nullable &&
      aTypeInfo.nullable
    ) {
      breaking.push(
        `${context}: response property "${pathLabel}" became nullable.`
      );
    }
  } else if (!bTypeInfo.hasExplicitType && aTypeInfo.hasExplicitType) {
    if (direction === "request" && !bHasComposition) {
      const targetLabel =
        aTypeInfo.types.size > 0 ? formatTypeSet(aTypeInfo.types) : "null";
      breaking.push(
        `${context}: request field "${pathLabel}" restricted untyped schema to "${targetLabel}".`
      );
    } else if (
      direction === "response" &&
      bSchema.nullable === false &&
      aTypeInfo.nullable
    ) {
      breaking.push(
        `${context}: response property "${pathLabel}" became nullable.`
      );
    }
  } else if (bTypeInfo.hasExplicitType && !aTypeInfo.hasExplicitType) {
    if (direction === "response") {
      const prevLabel =
        bTypeInfo.types.size > 0 ? formatTypeSet(bTypeInfo.types) : "null";
      breaking.push(
        `${context}: response property "${pathLabel}" removed type guarantee "${prevLabel}".`
      );
    } else if (bTypeInfo.nullable && aSchema.nullable === false) {
      breaking.push(
        `${context}: request field "${pathLabel}" is no longer nullable.`
      );
    }
  } else {
    if (direction === "request" && bTypeInfo.nullable && !aTypeInfo.nullable) {
      breaking.push(
        `${context}: request field "${pathLabel}" is no longer nullable.`
      );
    } else if (
      direction === "response" &&
      !bTypeInfo.nullable &&
      aTypeInfo.nullable
    ) {
      breaking.push(
        `${context}: response property "${pathLabel}" became nullable.`
      );
    }
  }

  // 3. Direction-sensitive enum compatibility
  const bHasEnum = Array.isArray(bSchema.enum);
  const aHasEnum = Array.isArray(aSchema.enum);
  if (bHasEnum || aHasEnum) {
    if (direction === "request") {
      if (!bHasEnum && aHasEnum) {
        breaking.push(
          `${context}: added enum restriction to request field "${pathLabel}".`
        );
      } else if (bHasEnum && aHasEnum) {
        const aEnumSet = new Set(
          (aSchema.enum as unknown[]).map((v) => stableJsonStringify(v))
        );
        const removedValues = (bSchema.enum as unknown[]).filter(
          (v) => !aEnumSet.has(stableJsonStringify(v))
        );
        if (removedValues.length > 0) {
          breaking.push(
            `${context}: removed allowed request enum value(s) at "${pathLabel}": ${removedValues.map((v) => JSON.stringify(v)).join(", ")}.`
          );
        }
      }
    } else {
      if (bHasEnum && !aHasEnum) {
        breaking.push(
          `${context}: removed enum restriction from response property "${pathLabel}".`
        );
      } else if (bHasEnum && aHasEnum) {
        const bEnumSet = new Set(
          (bSchema.enum as unknown[]).map((v) => stableJsonStringify(v))
        );
        const addedValues = (aSchema.enum as unknown[]).filter(
          (v) => !bEnumSet.has(stableJsonStringify(v))
        );
        if (addedValues.length > 0) {
          breaking.push(
            `${context}: added new response enum value(s) at "${pathLabel}": ${addedValues.map((v) => JSON.stringify(v)).join(", ")}.`
          );
        }
      }
    }
  }

  // 4. Direction-sensitive numeric / length / item-count range bounds
  const lowerBoundKeywords = ["minimum", "minLength", "minItems"] as const;
  for (const kw of lowerBoundKeywords) {
    const bNum = typeof bSchema[kw] === "number" ? bSchema[kw] : undefined;
    const aNum = typeof aSchema[kw] === "number" ? aSchema[kw] : undefined;
    if (bNum === aNum) {
      continue;
    }
    if (direction === "request") {
      if (aNum !== undefined && (bNum === undefined || aNum > bNum)) {
        breaking.push(
          `${context}: narrowed request "${pathLabel}" constraint "${kw}" (${String(bNum ?? "unbounded")} -> ${aNum}).`
        );
      }
    } else {
      if (bNum !== undefined && (aNum === undefined || aNum < bNum)) {
        breaking.push(
          `${context}: widened response "${pathLabel}" constraint "${kw}" (${bNum} -> ${String(aNum ?? "unbounded")}).`
        );
      }
    }
  }

  const upperBoundKeywords = ["maximum", "maxLength", "maxItems"] as const;
  for (const kw of upperBoundKeywords) {
    const bNum = typeof bSchema[kw] === "number" ? bSchema[kw] : undefined;
    const aNum = typeof aSchema[kw] === "number" ? aSchema[kw] : undefined;
    if (bNum === aNum) {
      continue;
    }
    if (direction === "request") {
      if (aNum !== undefined && (bNum === undefined || aNum < bNum)) {
        breaking.push(
          `${context}: narrowed request "${pathLabel}" constraint "${kw}" (${String(bNum ?? "unbounded")} -> ${aNum}).`
        );
      }
    } else {
      if (bNum !== undefined && (aNum === undefined || aNum > bNum)) {
        breaking.push(
          `${context}: widened response "${pathLabel}" constraint "${kw}" (${bNum} -> ${String(aNum ?? "unbounded")}).`
        );
      }
    }
  }

  // 5. Unsupported validation keywords (honestly flagged when changed)
  for (const kw of UNSUPPORTED_CONSTRAINT_KEYWORDS) {
    if (bSchema[kw] !== undefined || aSchema[kw] !== undefined) {
      if (
        !areOpenApiSubtreesEqual(
          beforeRoot,
          bSchema[kw],
          afterRoot,
          aSchema[kw]
        )
      ) {
        unchecked.push(
          `${context}: changed unsupported schema constraint "${kw}" at "${pathLabel}".`
        );
      }
    }
  }

  // 6. additionalProperties changes
  if (
    bSchema.additionalProperties !== undefined ||
    aSchema.additionalProperties !== undefined
  ) {
    if (
      !areOpenApiSubtreesEqual(
        beforeRoot,
        bSchema.additionalProperties,
        afterRoot,
        aSchema.additionalProperties
      )
    ) {
      if (
        direction === "request" &&
        bSchema.additionalProperties !== false &&
        aSchema.additionalProperties === false
      ) {
        breaking.push(
          `${context}: request "${pathLabel}" disallowed additionalProperties.`
        );
      } else if (
        direction === "request" &&
        bSchema.additionalProperties === false &&
        (aSchema.additionalProperties === true ||
          aSchema.additionalProperties === undefined)
      ) {
        // Strictly relaxing request additionalProperties: false -> true/omitted is compatible
      } else {
        unchecked.push(
          `${context}: changed "additionalProperties" policy at "${pathLabel}".`
        );
      }
    }
  }

  // 7. Direction-sensitive object properties & required checks
  const bProps = isJsonObject(bSchema.properties) ? bSchema.properties : {};
  const aProps = isJsonObject(aSchema.properties) ? aSchema.properties : {};
  const bRequired = new Set(
    Array.isArray(bSchema.required)
      ? bSchema.required.filter((s): s is string => typeof s === "string")
      : []
  );
  const aRequired = new Set(
    Array.isArray(aSchema.required)
      ? aSchema.required.filter((s): s is string => typeof s === "string")
      : []
  );

  const joinPropPath = (prop: string): string =>
    pathLabel === "$" ? prop : `${pathLabel}.${prop}`;

  if (direction === "request") {
    // Request is contravariant: newly required fields (added or optional->required) are breaking;
    // relaxing required->optional is compatible.
    for (const reqField of aRequired) {
      if (!bRequired.has(reqField)) {
        const propPath = joinPropPath(reqField);
        if (reqField in bProps) {
          breaking.push(
            `${context}: optional requestBody field "${propPath}" became required.`
          );
        } else {
          breaking.push(
            `${context}: added new required requestBody field "${propPath}".`
          );
        }
      }
    }
    for (const [prop, bPropSchema] of Object.entries(bProps)) {
      const aPropSchema = aProps[prop];
      const propPath = joinPropPath(prop);
      if (aPropSchema !== undefined) {
        compareOpenApiSchemas({
          beforeRoot,
          rawBefore: bPropSchema,
          afterRoot,
          rawAfter: aPropSchema,
          direction: "request",
          context,
          pathLabel: propPath,
          depth: depth + 1,
          breaking,
          unchecked,
          visitedBefore: bRes.visitedRefs,
          visitedAfter: aRes.visitedRefs,
        });
      } else if (aSchema.additionalProperties === false) {
        breaking.push(
          `${context}: removed requestBody field "${propPath}" while additionalProperties is false.`
        );
      } else if (isJsonObject(aSchema.additionalProperties)) {
        unchecked.push(
          `${context}: removed requestBody field "${propPath}" while schema-typed additionalProperties constrains extra keys.`
        );
      }
    }
  } else {
    // Response is covariant: removing any property OR relaxing a required property to optional
    // (removing from `required`) is breaking; adding properties or making optional->required is compatible.
    for (const [prop, bPropSchema] of Object.entries(bProps)) {
      const aPropSchema = aProps[prop];
      const propPath = joinPropPath(prop);
      if (aPropSchema === undefined) {
        if (bRequired.has(prop)) {
          breaking.push(
            `${context}: removed required response property "${propPath}".`
          );
        } else {
          breaking.push(
            `${context}: removed response property "${propPath}".`
          );
        }
        continue;
      }

      if (bRequired.has(prop) && !aRequired.has(prop)) {
        breaking.push(
          `${context}: required response property "${propPath}" became optional (removed from required).`
        );
      }

      compareOpenApiSchemas({
        beforeRoot,
        rawBefore: bPropSchema,
        afterRoot,
        rawAfter: aPropSchema,
        direction: "response",
        context,
        pathLabel: propPath,
        depth: depth + 1,
        breaking,
        unchecked,
        visitedBefore: bRes.visitedRefs,
        visitedAfter: aRes.visitedRefs,
      });
    }

    // Also guard required fields declared in `before.required` without an entry in `before.properties`
    for (const reqField of bRequired) {
      if (reqField in bProps) {
        continue;
      }
      const propPath = joinPropPath(reqField);
      if (!(reqField in aProps) && !aRequired.has(reqField)) {
        breaking.push(
          `${context}: removed required response property "${propPath}".`
        );
      } else if (!aRequired.has(reqField)) {
        breaking.push(
          `${context}: required response property "${propPath}" became optional (removed from required).`
        );
      }
    }
  }

  // 8. Array items checks (recursive for object schemas, honest unchecked for tuple/asymmetric changes)
  if (bSchema.items !== undefined || aSchema.items !== undefined) {
    if (
      !areOpenApiSubtreesEqual(
        beforeRoot,
        bSchema.items,
        afterRoot,
        aSchema.items
      )
    ) {
      if (Array.isArray(bSchema.items) || Array.isArray(aSchema.items)) {
        unchecked.push(
          `${context}: changed tuple array "items" schema at "${pathLabel}".`
        );
      } else if (
        typeof bSchema.items === "boolean" ||
        typeof aSchema.items === "boolean"
      ) {
        unchecked.push(
          `${context}: changed boolean array "items" schema at "${pathLabel}".`
        );
      } else if (isJsonObject(bSchema.items) && isJsonObject(aSchema.items)) {
        const itemPath = pathLabel === "$" ? "$[]" : `${pathLabel}[]`;
        compareOpenApiSchemas({
          beforeRoot,
          rawBefore: bSchema.items,
          afterRoot,
          rawAfter: aSchema.items,
          direction,
          context,
          pathLabel: itemPath,
          depth: depth + 1,
          breaking,
          unchecked,
          visitedBefore: bRes.visitedRefs,
          visitedAfter: aRes.visitedRefs,
        });
      } else if (
        direction === "request" &&
        bSchema.items === undefined &&
        aSchema.items !== undefined
      ) {
        breaking.push(
          `${context}: added array "items" constraint to request field "${pathLabel}".`
        );
      } else if (
        direction === "response" &&
        bSchema.items !== undefined &&
        aSchema.items === undefined
      ) {
        breaking.push(
          `${context}: removed array "items" schema guarantee from response property "${pathLabel}".`
        );
      } else {
        unchecked.push(
          `${context}: added or removed array "items" schema at "${pathLabel}".`
        );
      }
    }
  }
}

function collectResolvedParameters(
  rootSpec: JsonObject,
  pathItem: JsonObject,
  operation: JsonObject,
  context: string,
  unchecked: string[]
): Map<string, JsonObject> {
  const paramMap = new Map<string, JsonObject>();
  const rawSources = [
    ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : []),
  ];
  for (const rawParam of rawSources) {
    const resolved = resolveOpenApiObjectRef(rootSpec, rawParam);
    if (!resolved.ok) {
      unchecked.push(
        `${context}: could not resolve parameter definition (${resolved.reason}).`
      );
      continue;
    }
    const p = resolved.value;
    if (typeof p.name === "string" && p.name.length > 0) {
      const key = `${String(p.in ?? "")}:${p.name}`;
      paramMap.set(key, p);
    }
  }
  return paramMap;
}

/**
 * Deterministic direction-sensitive OpenAPI 3.x JSON backward-compatibility evaluator:
 * - Request (contravariant): adding/promoting required parameters/fields, disallowing
 *   additionalProperties, removing allowed enum values, narrowing ranges, or dropping
 *   nullability is breaking; relaxing required->optional is compatible.
 * - Response (covariant): removing 2xx status codes/properties, relaxing required->optional,
 *   making fields nullable, adding unknown enum values, or widening ranges is breaking;
 *   adding optional/new properties or promoting optional->required is compatible.
 * - Unchecked boundary honesty: changes touching unsupported schema constructs
 *   (`oneOf`/`anyOf`/`allOf`/`discriminator`, depth > 4, unsupported constraints, non-JSON
 *   media changes) are explicitly recorded in `uncheckedAreas` and return `"inconclusive"`
 *   (or `"failed"` if explicit breaking changes were also found) — NEVER `"passed"`.
 */
export function evaluateOpenApiContractDiff(
  beforeSpecRaw: string | undefined,
  afterSpecRaw: string | undefined,
  contractFile: string
): ContractCheckResult {
  const normalizedFile = normalizePosixRelative(contractFile);

  if (beforeSpecRaw === undefined || afterSpecRaw === undefined) {
    return {
      contractFile: normalizedFile,
      status: "unavailable",
      summary: `OpenAPI contract "${normalizedFile}" baseline or current content is unavailable.`,
    };
  }

  let beforeSpec: unknown;
  let afterSpec: unknown;
  try {
    beforeSpec = JSON.parse(beforeSpecRaw);
    afterSpec = JSON.parse(afterSpecRaw);
  } catch (err) {
    return {
      contractFile: normalizedFile,
      status: "failed",
      breakingChanges: [
        `Malformed OpenAPI JSON in "${normalizedFile}": ${err instanceof Error ? err.message : String(err)}`,
      ],
      summary: `OpenAPI contract "${normalizedFile}" failed JSON parsing.`,
    };
  }

  if (
    !isJsonObject(beforeSpec) ||
    !isJsonObject(afterSpec) ||
    !isJsonObject(beforeSpec.paths) ||
    !isJsonObject(afterSpec.paths)
  ) {
    return {
      contractFile: normalizedFile,
      status: "failed",
      breakingChanges: [
        `OpenAPI contract "${normalizedFile}" must be an object with a 'paths' map.`,
      ],
      summary: `OpenAPI contract "${normalizedFile}" has invalid top-level structure.`,
    };
  }

  const breaking: string[] = [];
  const unchecked: string[] = [];

  if (
    (beforeSpec.security !== undefined || afterSpec.security !== undefined) &&
    !areOpenApiSubtreesEqual(
      beforeSpec,
      beforeSpec.security,
      afterSpec,
      afterSpec.security
    )
  ) {
    unchecked.push(
      'Top-level "security" requirements changed (authentication compatibility not statically verified).'
    );
  }

  for (const [routePath, rawBeforePathItem] of Object.entries(beforeSpec.paths)) {
    if (!isJsonObject(rawBeforePathItem)) {
      continue;
    }
    const rawAfterPathItem = afterSpec.paths[routePath];
    if (!isJsonObject(rawAfterPathItem)) {
      breaking.push(`Removed API path "${routePath}".`);
      continue;
    }

    const beforePathRes = resolveOpenApiObjectRef(beforeSpec, rawBeforePathItem);
    const afterPathRes = resolveOpenApiObjectRef(afterSpec, rawAfterPathItem);
    if (!beforePathRes.ok || !afterPathRes.ok) {
      if (
        !areOpenApiSubtreesEqual(
          beforeSpec,
          rawBeforePathItem,
          afterSpec,
          rawAfterPathItem
        )
      ) {
        unchecked.push(
          `Path "${routePath}": unable to resolve changed path item $ref.`
        );
      }
      continue;
    }
    const beforePathItem = beforePathRes.value;
    const afterPathItem = afterPathRes.value;

    for (const method of HTTP_METHODS) {
      const beforeOp = beforePathItem[method];
      if (!isJsonObject(beforeOp)) {
        continue;
      }
      const afterOp = afterPathItem[method];
      const opLabel = `${method.toUpperCase()} ${routePath}`;
      if (!isJsonObject(afterOp)) {
        breaking.push(`Removed API operation ${opLabel}.`);
        continue;
      }

      if (
        (beforeOp.security !== undefined || afterOp.security !== undefined) &&
        !areOpenApiSubtreesEqual(
          beforeSpec,
          beforeOp.security,
          afterSpec,
          afterOp.security
        )
      ) {
        unchecked.push(
          `${opLabel}: operation "security" requirements changed (authentication compatibility not statically verified).`
        );
      }

      // 1. Direction-sensitive request parameters (contravariant)
      const beforeParams = collectResolvedParameters(
        beforeSpec,
        beforePathItem,
        beforeOp,
        opLabel,
        unchecked
      );
      const afterParams = collectResolvedParameters(
        afterSpec,
        afterPathItem,
        afterOp,
        opLabel,
        unchecked
      );

      for (const [key, afterParam] of afterParams.entries()) {
        const beforeParam = beforeParams.get(key);
        const paramName = String(afterParam.name ?? key);
        if (afterParam.required === true && beforeParam?.required !== true) {
          breaking.push(
            beforeParam
              ? `${opLabel}: optional parameter "${paramName}" became required.`
              : `${opLabel}: added new required parameter "${paramName}".`
          );
        }
        if (beforeParam) {
          if (beforeParam.schema !== undefined && afterParam.schema !== undefined) {
            compareOpenApiSchemas({
              beforeRoot: beforeSpec,
              rawBefore: beforeParam.schema,
              afterRoot: afterSpec,
              rawAfter: afterParam.schema,
              direction: "request",
              context: `${opLabel} (param ${paramName})`,
              pathLabel: paramName,
              depth: 0,
              breaking,
              unchecked,
            });
          } else if (
            !areOpenApiSubtreesEqual(
              beforeSpec,
              beforeParam.schema,
              afterSpec,
              afterParam.schema
            )
          ) {
            unchecked.push(
              `${opLabel}: added or removed schema on parameter "${paramName}".`
            );
          }

          if (
            (beforeParam.content !== undefined ||
              afterParam.content !== undefined) &&
            !areOpenApiSubtreesEqual(
              beforeSpec,
              beforeParam.content,
              afterSpec,
              afterParam.content
            )
          ) {
            unchecked.push(
              `${opLabel}: changed "content" schema on parameter "${paramName}".`
            );
          }

          for (const serKw of PARAMETER_SERIALIZATION_KEYWORDS) {
            if (beforeParam[serKw] !== afterParam[serKw]) {
              unchecked.push(
                `${opLabel}: changed parameter "${paramName}" serialization option "${serKw}".`
              );
            }
          }
        }
      }

      for (const [key, beforeParam] of beforeParams.entries()) {
        if (!afterParams.has(key)) {
          if (beforeParam.in === "path") {
            breaking.push(
              `${opLabel}: removed path parameter "${String(beforeParam.name ?? key)}".`
            );
          } else {
            unchecked.push(
              `${opLabel}: removed ${String(beforeParam.in ?? "request")} parameter "${String(beforeParam.name ?? key)}" (caller compatibility not statically verified).`
            );
          }
        }
      }

      // 2. Direction-sensitive requestBody checks (contravariant)
      const hasBeforeReqBody = beforeOp.requestBody !== undefined;
      const hasAfterReqBody = afterOp.requestBody !== undefined;
      if (hasBeforeReqBody || hasAfterReqBody) {
        const bReqBodyRes = hasBeforeReqBody
          ? resolveOpenApiObjectRef(beforeSpec, beforeOp.requestBody)
          : null;
        const aReqBodyRes = hasAfterReqBody
          ? resolveOpenApiObjectRef(afterSpec, afterOp.requestBody)
          : null;

        if ((bReqBodyRes && !bReqBodyRes.ok) || (aReqBodyRes && !aReqBodyRes.ok)) {
          if (
            !areOpenApiSubtreesEqual(
              beforeSpec,
              beforeOp.requestBody,
              afterSpec,
              afterOp.requestBody
            )
          ) {
            unchecked.push(
              `${opLabel}: unable to resolve changed requestBody $ref.`
            );
          }
        } else {
          const bReqBody = bReqBodyRes?.ok ? bReqBodyRes.value : undefined;
          const aReqBody = aReqBodyRes?.ok ? aReqBodyRes.value : undefined;

          if (bReqBody?.required !== true && aReqBody?.required === true) {
            breaking.push(`${opLabel}: requestBody became required.`);
          }

          const bContent = isJsonObject(bReqBody?.content)
            ? bReqBody.content
            : undefined;
          const aContent = isJsonObject(aReqBody?.content)
            ? aReqBody.content
            : undefined;

          if (bContent) {
            for (const [mediaType, bMedia] of Object.entries(bContent)) {
              const aMedia = aContent?.[mediaType];
              if (!isJsonObject(aMedia)) {
                breaking.push(
                  `${opLabel}: removed requestBody media type "${mediaType}".`
                );
                continue;
              }
              if (mediaType === "application/json") {
                const bJsonSchema = isJsonObject(bMedia)
                  ? bMedia.schema
                  : undefined;
                const aJsonSchema = aMedia.schema;
                if (bJsonSchema !== undefined && aJsonSchema !== undefined) {
                  compareOpenApiSchemas({
                    beforeRoot: beforeSpec,
                    rawBefore: bJsonSchema,
                    afterRoot: afterSpec,
                    rawAfter: aJsonSchema,
                    direction: "request",
                    context: opLabel,
                    pathLabel: "$",
                    depth: 0,
                    breaking,
                    unchecked,
                  });
                } else if (bJsonSchema !== undefined && aJsonSchema === undefined) {
                  // Removing schema constraint on requestBody relaxes accepted input
                } else if (bJsonSchema === undefined && aJsonSchema !== undefined) {
                  unchecked.push(
                    `${opLabel}: added new application/json requestBody schema where none existed before.`
                  );
                }
              } else if (
                !areOpenApiSubtreesEqual(beforeSpec, bMedia, afterSpec, aMedia)
              ) {
                unchecked.push(
                  `${opLabel}: changed non-JSON requestBody media type "${mediaType}".`
                );
              }
            }
          }
        }
      }

      // 3. Direction-sensitive 2xx response checks (covariant)
      if (isJsonObject(beforeOp.responses)) {
        const afterResponses = isJsonObject(afterOp.responses)
          ? afterOp.responses
          : {};
        for (const [statusCode, rawBeforeResp] of Object.entries(
          beforeOp.responses
        )) {
          if (!statusCode.startsWith("2")) {
            continue;
          }
          const rawAfterResp = afterResponses[statusCode];
          if (!isJsonObject(rawAfterResp)) {
            breaking.push(`${opLabel}: removed ${statusCode} response.`);
            continue;
          }

          const bRespRes = resolveOpenApiObjectRef(beforeSpec, rawBeforeResp);
          const aRespRes = resolveOpenApiObjectRef(afterSpec, rawAfterResp);
          if (!bRespRes.ok || !aRespRes.ok) {
            if (
              !areOpenApiSubtreesEqual(
                beforeSpec,
                rawBeforeResp,
                afterSpec,
                rawAfterResp
              )
            ) {
              unchecked.push(
                `${opLabel} (${statusCode}): unable to resolve changed response $ref.`
              );
            }
            continue;
          }

          const beforeResp = bRespRes.value;
          const afterResp = aRespRes.value;

          if (
            (beforeResp.headers !== undefined ||
              afterResp.headers !== undefined) &&
            !areOpenApiSubtreesEqual(
              beforeSpec,
              beforeResp.headers,
              afterSpec,
              afterResp.headers
            )
          ) {
            unchecked.push(
              `${opLabel} (${statusCode}): changed response headers (not statically verified).`
            );
          }

          const bContent = isJsonObject(beforeResp.content)
            ? beforeResp.content
            : undefined;
          const aContent = isJsonObject(afterResp.content)
            ? afterResp.content
            : undefined;

          if (bContent) {
            for (const [mediaType, bMedia] of Object.entries(bContent)) {
              const aMedia = aContent?.[mediaType];
              if (!isJsonObject(aMedia)) {
                breaking.push(
                  `${opLabel}: removed ${mediaType} schema for ${statusCode} response.`
                );
                continue;
              }
              if (mediaType === "application/json") {
                const bJsonSchema = isJsonObject(bMedia)
                  ? bMedia.schema
                  : undefined;
                const aJsonSchema = aMedia.schema;
                if (bJsonSchema !== undefined && aJsonSchema === undefined) {
                  breaking.push(
                    `${opLabel}: removed application/json schema for ${statusCode} response.`
                  );
                } else if (
                  bJsonSchema !== undefined &&
                  aJsonSchema !== undefined
                ) {
                  compareOpenApiSchemas({
                    beforeRoot: beforeSpec,
                    rawBefore: bJsonSchema,
                    afterRoot: afterSpec,
                    rawAfter: aJsonSchema,
                    direction: "response",
                    context: `${opLabel} (${statusCode})`,
                    pathLabel: "$",
                    depth: 0,
                    breaking,
                    unchecked,
                  });
                }
              } else if (
                !areOpenApiSubtreesEqual(beforeSpec, bMedia, afterSpec, aMedia)
              ) {
                unchecked.push(
                  `${opLabel} (${statusCode}): changed non-JSON response media type "${mediaType}".`
                );
              }
            }
          }
        }
      }
    }
  }

  const dedupBreaking = Array.from(new Set(breaking));
  const dedupUnchecked = Array.from(new Set(unchecked));
  const coverageStatus: "full" | "partial" =
    dedupUnchecked.length > 0 ? "partial" : "full";

  if (dedupBreaking.length > 0) {
    return {
      contractFile: normalizedFile,
      status: "failed",
      breakingChanges: dedupBreaking,
      ...(dedupUnchecked.length > 0 ? { uncheckedAreas: dedupUnchecked } : {}),
      coverageStatus,
      summary:
        dedupUnchecked.length > 0
          ? `OpenAPI contract "${normalizedFile}" has ${dedupBreaking.length} breaking change(s) and ${dedupUnchecked.length} unchecked schema area(s).`
          : `OpenAPI contract "${normalizedFile}" has ${dedupBreaking.length} breaking change(s).`,
    };
  }

  if (dedupUnchecked.length > 0) {
    return {
      contractFile: normalizedFile,
      status: "inconclusive",
      breakingChanges: [],
      uncheckedAreas: dedupUnchecked,
      coverageStatus: "partial",
      summary: `OpenAPI contract "${normalizedFile}" cannot be declared compatible: changes touched ${dedupUnchecked.length} unchecked schema area(s).`,
    };
  }

  return {
    contractFile: normalizedFile,
    status: "passed",
    breakingChanges: [],
    coverageStatus: "full",
    summary: `OpenAPI contract "${normalizedFile}" passed backward-compatibility checks.`,
  };
}
