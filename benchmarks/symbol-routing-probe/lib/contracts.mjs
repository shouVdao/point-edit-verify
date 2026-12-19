/**
 * OpenAPI 3.x contract projection: operations + schema field summaries.
 * The full contract JSON stays the file-level baseline; this is the compact
 * symbol-level projection.
 */

function refName(schema) {
  if (!schema || typeof schema !== "object") return null;
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/components/schemas/")) {
    return schema.$ref.slice("#/components/schemas/".length);
  }
  return null;
}

function collectRefs(schema, out = new Set()) {
  if (!schema || typeof schema !== "object") return out;
  if (Array.isArray(schema)) {
    for (const item of schema) collectRefs(item, out);
    return out;
  }
  const direct = refName(schema);
  if (direct) {
    out.add(direct);
    return out;
  }
  for (const key of ["properties", "items", "additionalProperties", "allOf", "oneOf", "anyOf"]) {
    if (schema[key]) collectRefs(schema[key], out);
  }
  return out;
}

function typeSummary(schema) {
  if (!schema || typeof schema !== "object") return "any";
  const ref = refName(schema);
  if (ref) return ref;
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join("|");
  if (schema.oneOf) return "oneOf<" + schema.oneOf.map(typeSummary).join("|") + ">";
  if (schema.anyOf) return "anyOf<" + schema.anyOf.map(typeSummary).join("|") + ">";
  if (schema.allOf) return "allOf<" + schema.allOf.map(typeSummary).join("&") + ">";
  let base = schema.type ?? (schema.properties ? "object" : "any");
  if (base === "array") return `array<${typeSummary(schema.items)}>`;
  if (base === "object" && schema.additionalProperties && typeof schema.additionalProperties === "object") {
    return `object<string, ${typeSummary(schema.additionalProperties)}>`;
  }
  const extras = [];
  if (schema.format) extras.push(schema.format);
  if (Array.isArray(schema.enum) && base !== "string") extras.push(schema.enum.map((v) => JSON.stringify(v)).join("|"));
  if (typeof schema.minimum === "number") extras.push(`min ${schema.minimum}`);
  if (typeof schema.maxLength === "number") extras.push(`maxLen ${schema.maxLength}`);
  if (typeof schema.minLength === "number") extras.push(`minLen ${schema.minLength}`);
  if (schema.nullable === true) extras.push("nullable");
  return extras.length ? `${base}(${extras.join(", ")})` : String(base);
}

function extractSchema(name, schema) {
  const required = Array.isArray(schema?.required) ? [...schema.required] : [];
  const fields = [];
  for (const [fieldName, fieldSchema] of Object.entries(schema?.properties ?? {})) {
    const refs = Array.from(collectRefs(fieldSchema)).sort();
    fields.push({
      name: fieldName,
      type: typeSummary(fieldSchema),
      required: required.includes(fieldName),
      refs,
    });
  }
  return {
    name,
    description: typeof schema?.description === "string" ? schema.description : null,
    required,
    fields,
  };
}

/** Extract the raw response schemas / request schemas referenced by an operation. */
function operationSchemaNames(operation) {
  const request = new Set();
  if (operation?.requestBody?.content) {
    for (const content of Object.values(operation.requestBody.content)) {
      collectRefs(content?.schema, request);
    }
  }
  const responses = [];
  for (const [status, response] of Object.entries(operation?.responses ?? {})) {
    if (!status.startsWith("2")) continue;
    const names = new Set();
    if (response?.content) {
      for (const content of Object.values(response.content)) collectRefs(content?.schema, names);
    }
    responses.push({ status, schemas: Array.from(names).sort() });
  }
  return { request, responses };
}

export function extractContract(file, text) {
  const json = JSON.parse(text);
  const definitions = json.components?.schemas ?? {};
  const schemas = Object.keys(definitions).sort().map((name) => extractSchema(name, definitions[name]));
  const operations = [];
  for (const [routePath, pathItem] of Object.entries(json.paths ?? {})) {
    for (const method of ["get", "post", "put", "patch", "delete", "options", "head"]) {
      const operation = pathItem?.[method];
      if (!operation) continue;
      const { request, responses } = operationSchemaNames(operation);
      operations.push({
        method: method.toUpperCase(),
        path: routePath,
        operationId: operation.operationId ?? null,
        summary: operation.summary ?? null,
        description: operation.description ?? null,
        tags: Array.isArray(operation.tags) ? operation.tags : [],
        parameters: (operation.parameters ?? []).map((p) => p.name).filter(Boolean),
        requestSchemas: Array.from(request).sort(),
        responseSchemas: responses,
      });
    }
  }
  operations.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return {
    file,
    title: json.info?.title ?? null,
    openapiVersion: json.openapi ?? null,
    operations,
    schemas,
    schemaMap: Object.fromEntries(schemas.map((s) => [s.name, s])),
  };
}

/**
 * Schemas reachable from the given root schema names (refs followed through
 * properties, arrays and composition), excluding ErrorResponse unless asked.
 */
export function schemaClosure(contract, rootNames) {
  const out = new Set();
  const queue = [...rootNames];
  while (queue.length) {
    const name = queue.shift();
    if (!name || out.has(name) || !contract.schemaMap[name]) continue;
    out.add(name);
    const schema = contract.schemaMap[name];
    for (const field of schema.fields) {
      for (const ref of field.refs ?? []) {
        if (!out.has(ref)) queue.push(ref);
      }
    }
  }
  return out;
}

export { typeSummary, collectRefs };
