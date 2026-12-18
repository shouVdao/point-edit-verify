#!/usr/bin/env node
/**
 * Dependency-free structural validator for the five OpenAPI 3.x contracts.
 * Enforces: parseable docs, unique operationIds, path parameters, and that
 * every operation documents at least one 2xx and one 4xx response with a
 * resolvable JSON schema. Exits non-zero on any violation.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contractsDir = path.join(root, "contracts");
const EXPECTED = ["billing", "checkout", "inventory", "notifications", "refund"];
const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const errors = [];
const fail = (message) => errors.push(message);

function resolvePointer(doc, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`only local JSON pointers are supported, got ${JSON.stringify(ref)}`);
  }
  let current = doc;
  for (const rawPart of ref.slice(2).split("/")) {
    const part = rawPart.replaceAll("~1", "/").replaceAll("~0", "~");
    if (current === null || typeof current !== "object" || !(part in current)) {
      throw new Error(`unresolved $ref ${ref}`);
    }
    current = current[part];
  }
  return current;
}

function deref(doc, value) {
  let current = value;
  for (let hops = 0; current && typeof current === "object" && typeof current.$ref === "string"; hops += 1) {
    if (hops > 32) {
      throw new Error("$ref cycle detected");
    }
    current = resolvePointer(doc, current.$ref);
  }
  return current;
}

function checkSchema(doc, rawSchema, where) {
  const schema = deref(doc, rawSchema);
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    fail(`${where}: schema must be an object`);
    return;
  }
  const hasType = typeof schema.type === "string" || Array.isArray(schema.type);
  const hasComposition =
    Array.isArray(schema.allOf) || Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf);
  if (!hasType && !hasComposition) {
    fail(`${where}: schema must declare type or a composition keyword`);
  }
  const objectLike = schema.type === "object" || schema.properties !== undefined;
  if (objectLike) {
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || schema.required.length === 0) {
        fail(`${where}: required must be a non-empty array when present`);
      } else {
        for (const name of schema.required) {
          if (!schema.properties || !(name in schema.properties)) {
            fail(`${where}: required field "${name}" is missing from properties`);
          }
        }
      }
    }
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      checkSchema(doc, property, `${where}.properties.${name}`);
    }
  }
  if (schema.type === "array") {
    if (schema.items === undefined) {
      fail(`${where}: array schema needs items`);
    } else {
      checkSchema(doc, schema.items, `${where}.items`);
    }
  }
  for (const key of ["allOf", "oneOf", "anyOf"]) {
    if (schema[key] !== undefined) {
      if (!Array.isArray(schema[key]) || schema[key].length === 0) {
        fail(`${where}.${key}: must be a non-empty array`);
      } else {
        schema[key].forEach((member, index) =>
          checkSchema(doc, member, `${where}.${key}[${index}]`)
        );
      }
    }
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`${path.relative(root, file)}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

const actual = readdirSync(contractsDir)
  .filter((name) => name.endsWith(".openapi.json"))
  .map((name) => name.replace(/\.openapi\.json$/, ""))
  .sort();
if (JSON.stringify(actual) !== JSON.stringify(EXPECTED)) {
  fail(`contracts must be exactly ${EXPECTED.join(", ")}; found ${actual.join(", ") || "(none)"}`);
}

let totalOperations = 0;
const operationIds = new Set();

for (const name of EXPECTED) {
  const rel = `contracts/${name}.openapi.json`;
  const doc = readJson(path.join(root, rel));
  if (!doc) {
    continue;
  }
  if (typeof doc.openapi !== "string" || !/^3\.(0|1)\.\d+$/.test(doc.openapi)) {
    fail(`${rel}: openapi must be a 3.0.x or 3.1.x version string`);
  }
  if (!doc.info || typeof doc.info.title !== "string" || typeof doc.info.version !== "string") {
    fail(`${rel}: info.title and info.version are required strings`);
  }
  if (!Array.isArray(doc.servers) || doc.servers.length === 0) {
    fail(`${rel}: servers must declare at least one entry`);
  }
  if (!doc.paths || typeof doc.paths !== "object" || Array.isArray(doc.paths)) {
    fail(`${rel}: paths must be an object`);
    continue;
  }
  const pathEntries = Object.entries(doc.paths);
  if (pathEntries.length === 0) {
    fail(`${rel}: paths must not be empty`);
  }
  for (const [pathKey, rawPathItem] of pathEntries) {
    const pathItem = deref(doc, rawPathItem);
    if (!pathKey.startsWith("/api/")) {
      fail(`${rel}: path ${pathKey} must start with /api/`);
    }
    const templateParams = [...pathKey.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    const operations = Object.entries(pathItem ?? {}).filter(([key]) => METHODS.has(key));
    if (operations.length === 0) {
      fail(`${rel}: path ${pathKey} declares no operation`);
    }
    for (const [method, rawOperation] of operations) {
      const operation = deref(doc, rawOperation);
      const where = `${rel} ${method.toUpperCase()} ${pathKey}`;
      totalOperations += 1;
      if (typeof operation.operationId !== "string" || operation.operationId.trim().length === 0) {
        fail(`${where}: operationId is required`);
      } else if (operationIds.has(operation.operationId)) {
        fail(`${where}: duplicate operationId "${operation.operationId}"`);
      } else {
        operationIds.add(operation.operationId);
      }
      if (!operation.responses || typeof operation.responses !== "object") {
        fail(`${where}: responses object is required`);
        continue;
      }
      const codes = Object.keys(operation.responses);
      if (!codes.some((code) => /^2\d\d$/.test(code))) {
        fail(`${where}: needs at least one 2xx response`);
      }
      if (!codes.some((code) => /^4\d\d$/.test(code))) {
        fail(`${where}: needs at least one 4xx response`);
      }
      if (operation.requestBody !== undefined) {
        const requestBody = deref(doc, operation.requestBody);
        const schema = requestBody?.content?.["application/json"]?.schema;
        if (schema === undefined) {
          fail(`${where}: requestBody needs content["application/json"].schema`);
        } else {
          checkSchema(doc, schema, `${where} requestBody`);
        }
      }
      // Path parameters: declared on the operation and present in the path template.
      const parameters = Array.isArray(operation.parameters)
        ? operation.parameters.map((parameter) => deref(doc, parameter))
        : [];
      for (const requiredName of templateParams) {
        const declared = parameters.find(
          (parameter) => parameter?.in === "path" && parameter?.name === requiredName
        );
        if (!declared) {
          fail(`${where}: path parameter "${requiredName}" is not declared`);
        } else {
          if (declared.required !== true) {
            fail(`${where}: path parameter "${requiredName}" must set required: true`);
          }
          if (!declared.schema || deref(doc, declared.schema)?.type !== "string") {
            fail(`${where}: path parameter "${requiredName}" must have a string schema`);
          }
        }
      }
      for (const parameter of parameters) {
        if (parameter?.in === "path" && !templateParams.includes(parameter.name)) {
          fail(`${where}: declared path parameter "${parameter.name}" is not in the path template`);
        }
        if (parameter?.in === "query" && parameter.schema !== undefined) {
          checkSchema(doc, parameter.schema, `${where} query ${parameter.name}`);
        }
      }
      for (const [status, rawResponse] of Object.entries(operation.responses)) {
        const response = deref(doc, rawResponse);
        if (!response || typeof response.description !== "string") {
          fail(`${where} ${status}: response needs a description`);
        }
        const schema = response?.content?.["application/json"]?.schema;
        if (schema === undefined) {
          fail(`${where} ${status}: response needs content["application/json"].schema`);
        } else {
          checkSchema(doc, schema, `${where} ${status} response`);
        }
      }
    }
  }
  for (const [schemaName, schema] of Object.entries(doc.components?.schemas ?? {})) {
    checkSchema(doc, schema, `${rel} components.schemas.${schemaName}`);
  }
}

if (errors.length > 0) {
  console.error(`[validate-openapi] FAILED (${errors.length} issue(s))`);
  for (const message of errors) {
    console.error(`  - ${message}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `[validate-openapi] OK: ${EXPECTED.length} contract(s), ${totalOperations} operation(s) all document 2xx + 4xx JSON schemas`
  );
}
