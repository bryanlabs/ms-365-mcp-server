// The MCP SDK converts each tool's zod 4 input schema with zod's own defaults, which differ
// from what zod 3 and zod-to-json-schema produced and what clients have been served so far:
// every reused Graph sub-schema is written out in full (create-sharepoint-list grows from
// 97 KB to 686 KB), nullable values become anyOf pairs, open objects say `{}`, and zod's own
// date-time regex is added next to Graph's. tools/list is answered from here instead, in
// the shape zod 3 gave: draft-07, a reused schema written once and referenced by pointer.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

type JsonSchema = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonSchema {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function without(node: JsonSchema, key: string): JsonSchema {
  return Object.fromEntries(Object.entries(node).filter(([name]) => name !== key));
}

// zod 4 leaves additionalProperties out for an object that strips unknown keys; zod 3
// said false for every such object that has properties
function closesUnknownKeys(schema: unknown): boolean {
  const def = (schema as { _zod?: { def?: { type?: string; catchall?: unknown; shape?: object } } })
    ._zod?.def;
  return (
    def?.type === 'object' && def.catchall === undefined && Object.keys(def.shape ?? {}).length > 0
  );
}

// zod 4 writes `.regex(graphPattern).datetime()` as an allOf of both patterns, and its own
// date-time pattern is a ~400 character leap-year regex. `format` already names the
// check, so keep only Graph's pattern, as zod 3 did. Validation still runs both. `.int()`
// also gains safe-integer bounds nobody needs to read.
function dropZodOnlyChecks(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) dropZodOnlyChecks(item);
    return;
  }
  if (!isPlainObject(node)) return;
  const allOf = node.allOf;
  if (
    typeof node.format === 'string' &&
    Array.isArray(allOf) &&
    allOf.length > 0 &&
    allOf.every(
      (item) =>
        isPlainObject(item) && Object.keys(item).every((key) => key === 'type' || key === 'pattern')
    )
  ) {
    node.pattern = (allOf[0] as JsonSchema).pattern;
    delete node.allOf;
  }
  if (node.type === 'integer') {
    if (node.maximum === Number.MAX_SAFE_INTEGER) delete node.maximum;
    if (node.minimum === Number.MIN_SAFE_INTEGER) delete node.minimum;
  }
  for (const value of Object.values(node)) dropZodOnlyChecks(value);
}

// What zod 4 says differently from zod 3, folded back to the zod 3 shape:
// - a described shared schema is `{description, allOf: [schema]}`; one schema, no wrapper
// - a nullable primitive is `anyOf: [{type}, {type: 'null'}]`, not `type: [type, 'null']`
// - an open object is `additionalProperties: {}`, a record also gets
//   `propertyNames: {type: 'string'}`, which every JSON key passes anyway
// A spot that a $ref points into keeps its zod 4 form, or the pointer would lead nowhere.
function tidy(node: unknown, pointers: string[], path = '#'): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => tidy(item, pointers, `${path}/${index}`));
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) tidy(value, pointers, `${path}/${key}`);
  const pointedInto = (key: string) =>
    pointers.some((pointer) => pointer.startsWith(`${path}/${key}/`));

  const allOf = node.allOf;
  if (Array.isArray(allOf) && allOf.length === 1 && isPlainObject(allOf[0])) {
    const only = allOf[0];
    const clashes = Object.keys(only).filter((key) => key !== 'description' && key in node);
    // Next to a $ref, draft-07 ignores the description, so it has to stay wrapped
    const keepsWrapper = '$ref' in only && Object.keys(node).length > 1;
    if (clashes.length === 0 && !keepsWrapper && !pointedInto('allOf')) {
      delete node.allOf;
      for (const [key, value] of Object.entries(only)) {
        if (!(key in node)) node[key] = value;
      }
    }
  }

  const anyOf = node.anyOf;
  if (Array.isArray(anyOf) && anyOf.length === 2 && !('type' in node)) {
    const [value, nullable] = anyOf;
    // zod 3 repeated the description of a nullable value on the nullable itself
    if (
      isPlainObject(value) &&
      isPlainObject(nullable) &&
      Object.keys(nullable).length === 1 &&
      nullable.type === 'null' &&
      typeof value.description === 'string' &&
      node.description === undefined
    ) {
      node.description = value.description;
    }
    if (
      !pointedInto('anyOf') &&
      isPlainObject(value) &&
      typeof value.type === 'string' &&
      Object.keys(value).every((key) => key === 'type' || key === 'description') &&
      isPlainObject(nullable) &&
      Object.keys(nullable).length === 1 &&
      nullable.type === 'null'
    ) {
      delete node.anyOf;
      node.type = [value.type, 'null'];
    }
  }

  const extra = node.additionalProperties;
  if (isPlainObject(extra) && Object.keys(extra).length === 0) node.additionalProperties = true;
  const names = node.propertyNames;
  if (isPlainObject(names) && Object.keys(names).length === 1 && names.type === 'string') {
    delete node.propertyNames;
  }
}

function pointersIn(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(pointersIn);
  if (!isPlainObject(node)) return [];
  const own = typeof node.$ref === 'string' ? [node.$ref] : [];
  return [...own, ...Object.values(node).flatMap(pointersIn)];
}

const DEFINITIONS = '#/definitions/';

// zod 4 collects each reused schema under `definitions`. zod 3 wrote it in full where it
// first appeared and pointed every later use at that spot (`#/properties/body/...`), which
// is what this does, so a schema shared by many properties is sent once.
function refsToFirstUse(root: JsonSchema): JsonSchema {
  const definitions = isPlainObject(root.definitions) ? root.definitions : {};
  const firstUse = new Map<string, string>();

  const visit = (node: unknown, path: string[]): unknown => {
    if (Array.isArray(node)) return node.map((item, index) => visit(item, [...path, `${index}`]));
    if (!isPlainObject(node)) return node;

    // A described use of a shared schema arrives as `{description, allOf: [{$ref}]}`
    const wrapped = node.allOf;
    if (
      Array.isArray(wrapped) &&
      wrapped.length === 1 &&
      isPlainObject(wrapped[0]) &&
      Object.keys(wrapped[0]).length === 1 &&
      typeof wrapped[0].$ref === 'string'
    ) {
      return visit({ ...without(node, 'allOf'), $ref: wrapped[0].$ref }, path);
    }

    const { $ref, ...rest } = node;
    const out: JsonSchema = {};
    const name =
      typeof $ref === 'string' && $ref.startsWith(DEFINITIONS)
        ? $ref.slice(DEFINITIONS.length)
        : '';
    const known = name !== '' && Object.prototype.hasOwnProperty.call(definitions, name);

    if (known && firstUse.has(name)) {
      // zod 3 pointed at the first use and said nothing more about this one
      out.$ref = firstUse.get(name);
      return out;
    }
    if (known) {
      firstUse.set(name, `#${path.map((token) => `/${token}`).join('')}`);
      Object.assign(out, visit(definitions[name], path) as JsonSchema);
    } else if ($ref !== undefined) {
      out.$ref = $ref;
    }
    for (const [key, value] of Object.entries(rest)) out[key] = visit(value, [...path, key]);
    return out;
  };

  return visit(without(root, 'definitions'), []) as JsonSchema;
}

function convert(schema: z.core.$ZodType, reused: 'ref' | 'inline'): JsonSchema {
  return z.toJSONSchema(schema, {
    target: 'draft-07',
    io: 'input',
    unrepresentable: 'any',
    reused,
    override: ({ zodSchema, jsonSchema }) => {
      if (closesUnknownKeys(zodSchema)) jsonSchema.additionalProperties = false;
    },
  }) as JsonSchema;
}

/**
 * JSON Schema for a tool's zod input object, shaped like zod-to-json-schema's draft-07
 * output for the same zod 3 schema.
 */
export function toolInputJsonSchema(schema: z.core.$ZodType): JsonSchema {
  const folded = refsToFirstUse(convert(schema, 'ref'));
  dropZodOnlyChecks(folded);
  tidy(folded, pointersIn(folded));
  return folded;
}

// A schema that refers to itself is written out in place down to the point where it comes
// round to a schema still being written, which is cut off with `{}`
function expandRecursion(node: unknown, definitions: JsonSchema, active: string[]): unknown {
  if (Array.isArray(node)) return node.map((item) => expandRecursion(item, definitions, active));
  if (!isPlainObject(node)) return node;
  if (typeof node.$ref === 'string') {
    const name = node.$ref.startsWith(DEFINITIONS) ? node.$ref.slice(DEFINITIONS.length) : '';
    if (!Object.prototype.hasOwnProperty.call(definitions, name) || active.includes(name))
      return {};
    return {
      ...(expandRecursion(definitions[name], definitions, [...active, name]) as JsonSchema),
      ...(expandRecursion(without(node, '$ref'), definitions, active) as JsonSchema),
    };
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, expandRecursion(value, definitions, active)])
  );
}

/**
 * JSON Schema for one parameter with every reused schema written out in place, the form
 * get-tool-schema describes a parameter in.
 */
export function inlineJsonSchema(schema: z.core.$ZodType): JsonSchema {
  const { definitions, ...body } = convert(schema, 'inline');
  const folded = expandRecursion(
    body,
    isPlainObject(definitions) ? definitions : {},
    []
  ) as JsonSchema;
  dropZodOnlyChecks(folded);
  tidy(folded, pointersIn(folded));
  return folded;
}

type RegisteredTool = {
  enabled: boolean;
  title?: string;
  description?: string;
  inputSchema?: z.core.$ZodType;
  annotations?: unknown;
  execution?: unknown;
  _meta?: unknown;
};

const EMPTY_OBJECT_JSON_SCHEMA = { type: 'object', properties: {} };

/**
 * Answers tools/list with each tool's input schema in the zod 3 shape. The rest of the
 * list is what McpServer would have sent.
 */
export function serveZod3ToolSchemas(server: McpServer): void {
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  // McpServer installs its tools handlers with the first tool
  if (Object.keys(registered).length === 0) return;
  server.server.removeRequestHandler('tools/list');
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(registered)
      .filter(([, tool]) => tool.enabled)
      .map(([name, tool]) => ({
        name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema
          ? toolInputJsonSchema(tool.inputSchema)
          : EMPTY_OBJECT_JSON_SCHEMA,
        annotations: tool.annotations,
        execution: tool.execution,
        _meta: tool._meta,
      })),
  }));
}
