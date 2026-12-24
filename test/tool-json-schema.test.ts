import { describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { serveZod3ToolSchemas, toolInputJsonSchema } from '../src/lib/tool-json-schema.js';
// @ts-expect-error the generator is plain JavaScript
import { toZod4 } from '../bin/modules/generate-mcp-tools.mjs';

describe('toolInputJsonSchema', () => {
  it('writes nullable primitives as a type list and closes objects', () => {
    const schema = toolInputJsonSchema(
      z.object({ name: z.string().nullable(), note: z.string().optional() })
    );
    expect(schema).toMatchObject({
      type: 'object',
      properties: { name: { type: ['string', 'null'] }, note: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    });
  });

  it('keeps open objects open and drops the record key constraint', () => {
    const schema = toolInputJsonSchema(
      z.object({ open: z.object({ a: z.string() }).loose(), map: z.record(z.string(), z.any()) })
    ) as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties.open.additionalProperties).toBe(true);
    expect(schema.properties.map.propertyNames).toBeUndefined();
  });

  it('points a reused schema at its first use instead of repeating it', () => {
    const user = z.object({ id: z.string() }).loose();
    const schema = toolInputJsonSchema(z.object({ owner: user, editor: user })) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.owner.type).toBe('object');
    expect(schema.properties.editor).toEqual({ $ref: '#/properties/owner' });
  });

  it('leaves a description beside a nullable date-time and drops the zod pattern', () => {
    const schema = toolInputJsonSchema(
      z.object({ at: z.string().regex(/^\d+$/).datetime().describe('When').nullable() })
    ) as { properties: { at: Record<string, unknown> } };
    expect(schema.properties.at.description).toBe('When');
    const [value] = schema.properties.at.anyOf as Record<string, unknown>[];
    expect(value.pattern).toBe('^\\d+$');
    expect(value.allOf).toBeUndefined();
  });

  it('keeps the branch of a nullable value that another field points at', () => {
    const shared = z.string();
    const schema = toolInputJsonSchema(z.object({ first: shared.nullable(), second: shared })) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.second).toEqual({ $ref: '#/properties/first/anyOf/0' });
    expect(schema.properties.first.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
  });
});

describe('serveZod3ToolSchemas', () => {
  it('answers tools/list with the reshaped schemas', async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    server.tool(
      'one',
      'First tool',
      { name: z.string().nullable(), count: z.number().int().optional() },
      async () => ({ content: [] })
    );
    serveZod3ToolSchemas(server);

    const client = new Client({ name: 'client', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].description).toBe('First tool');
    expect(tools[0].inputSchema).toMatchObject({
      properties: { name: { type: ['string', 'null'] }, count: { type: 'integer' } },
      required: ['name'],
      additionalProperties: false,
    });
  });
});

describe('toZod4', () => {
  it('rewrites the zod 3 calls the generated client uses', () => {
    const out = toZod4(
      'a.strict(); b.passthrough(); z.record(z.any()); z.string().uuid(); z.boolean().default(false);'
    );
    expect(out).toContain('.loose()');
    expect(out).not.toContain('.passthrough()');
    expect(out).toContain('z.record(z.string(), z.any())');
    expect(out).toContain('.guid()');
    expect(out).toContain('.meta({ default: false })');
    expect(out).not.toContain('.default(');
  });
});
