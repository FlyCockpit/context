import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { runAgentLoop } from "./loop";
import {
  assertPortableJsonToolSchema,
  assertPortableToolSchema,
  isGeminiTarget,
  lowerRequestToolsForGemini,
  lowerSchemaForGemini,
  withGeminiToolSchemas,
} from "./tool-schemas";
import { defineTool } from "./tools";
import type { AgentModel } from "./types";

const issuesOf = (name: string, schema: z.ZodType): string => {
  try {
    assertPortableToolSchema(name, schema);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

describe("assertPortableToolSchema — the canonical subset", () => {
  it("accepts the plain shapes every provider takes", () => {
    const schema = z.object({
      query: z.string().min(1).max(200).describe("What to search for"),
      kind: z.enum(["post", "page"]).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      tags: z.array(z.string()).max(10).optional(),
      when: z.iso.datetime().optional(),
      owner: z.object({ id: z.string() }).optional(),
      page: z.union([z.string(), z.array(z.string())]).optional(),
    });
    expect(issuesOf("search_posts", schema)).toBe("");
    // A large bound on a non-integer number is a real bound, not a bare .int().
    expect(issuesOf("measure", z.object({ magnitude: z.number().max(1e18) }))).toBe("");
    // Each wire handles an argument-less tool's empty root schema.
    expect(issuesOf("current_time", z.object({}))).toBe("");
  });

  it.each([
    ["a dotted name", "orders.find", z.object({}), "name: must match"],
    ["a leading digit", "2fa", z.object({}), "name: must match"],
    ["a 65-character name", `a${"b".repeat(64)}`, z.object({}), "name: must match"],
  ])("rejects %s", (_label, name, schema, expected) => {
    expect(issuesOf(name, schema)).toContain(expected);
  });

  it.each([
    ["z.literal (const)", z.object({ k: z.literal("a") }), "uses `const`"],
    [
      "z.discriminatedUnion (oneOf)",
      z.object({
        u: z.discriminatedUnion("t", [
          z.object({ t: z.enum(["a"]) }),
          z.object({ t: z.enum(["b"]) }),
        ]),
      }),
      "uses `oneOf`",
    ],
    ["a .nullable() type array", z.object({ n: z.string().nullable() }), "`type` is an array"],
    [
      "a z.union of scalars",
      z.object({ n: z.union([z.string(), z.number()]) }),
      "`type` is an array",
    ],
    ["z.record", z.object({ r: z.record(z.string(), z.string()) }), "uses `propertyNames`"],
    ["z.looseObject", z.looseObject({ a: z.string() }), "open object"],
    ["z.tuple", z.object({ t: z.tuple([z.string(), z.number()]) }), "z.tuple() is not portable"],
    ["z.any", z.object({ a: z.any() }), "has no type"],
    ["a numeric enum", z.object({ e: z.enum({ A: 1, B: 2 }) }), "non-string values"],
    ["a bare .int()", z.object({ i: z.number().int() }), "unbounded integer"],
    ["a z.null().optional() field", z.object({ v: z.null().optional() }), "z.null() field"],
    [
      "a constrained .nullable() (anyOf with null)",
      z.object({ n: z.string().min(1).nullable() }),
      "nullable field",
    ],
    ["a nullable enum", z.object({ n: z.enum(["a", "b"]).nullish() }), "nullable field"],
    ["a nested empty object", z.object({ options: z.object({}) }), "empty object"],
    ["a z.null() field", z.object({ nothing: z.null() }), "z.null() field"],
    ["a non-identifier property name", z.object({ "a-b": z.string() }), "property name must match"],
    [
      "a root union (Anthropic drops it)",
      z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]),
      "the root must be a plain z.object()",
    ],
  ])("rejects %s", (_label, schema, expected) => {
    expect(issuesOf("bad_tool", schema)).toContain(expected);
  });

  it("rejects recursion ($ref / definitions)", () => {
    const node: z.ZodType = z.lazy(() => z.object({ kids: z.array(node) }));
    const message = issuesOf("tree", z.object({ root: node }));
    expect(message).toContain("uses `$ref`");
    expect(message).toContain("uses `definitions`");
  });

  it("checks the JSON Schema emitted by another generator", () => {
    expect(() =>
      assertPortableJsonToolSchema("lookup", {
        type: "object",
        properties: { query: { type: "string", "x-custom": true, items: { type: "string" } } },
      }),
    ).toThrow(/input\.query: omit custom keyword[\s\S]*input\.query: only arrays/);
  });

  it("names the tool, lists every problem, and points at the doc", () => {
    const message = issuesOf("bad_tool", z.object({ a: z.literal("x"), b: z.number().int() }));
    expect(message).toMatch(/^Tool "bad_tool" is not portable/);
    expect(message).toContain("input.a: uses `const`");
    expect(message).toContain("input.b: unbounded integer");
    expect(message).toContain("docs/development.md#portable-tool-schemas");
  });

  it("is enforced by defineTool at definition time", () => {
    expect(() =>
      defineTool({
        name: "bad_tool",
        description: "x",
        inputSchema: z.object({ n: z.string().nullable() }),
        execute: () => null,
      }),
    ).toThrow(/not portable/);
  });
});

const model = (overrides: Partial<AgentModel>): AgentModel => ({
  api: "chat-completions",
  model: "gpt-5.1",
  apiKey: "k",
  ...overrides,
});

describe("isGeminiTarget — provider plus gateway hint", () => {
  it.each([
    [model({ model: "google/gemini-3-flash" }), true],
    [model({ model: "google/gemma-4-27b-it" }), true],
    [model({ model: "openai/gpt-5.1" }), false],
    [model({ model: "anthropic/claude-sonnet-5.5" }), false],
    [model({ model: "gemini-3-pro" }), true],
    [model({ model: "vertex_ai/gemini-3-pro", baseUrl: "https://litellm.internal/v1" }), true],
    [
      model({ model: "fast", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/" }),
      true,
    ],
    [model({ model: "fast", baseUrl: "https://us-central1-aiplatform.googleapis.com/v1/x" }), true],
    [model({ model: "gpt-5.1" }), false],
    [model({ model: "llama-4", baseUrl: "not a url" }), false],
    [model({ api: "responses", model: "google/gemini-3-flash" }), true],
    // Anthropic's wire never reaches Gemini, whatever the model is called.
    [model({ api: "messages", model: "gemini-lookalike" }), false],
    [model({ model: "proxygemini" }), true],
    [model({ model: "fast", baseUrl: "https://aiplatform.googleapis.com/v1" }), true],
    [model({ model: "fast", baseUrl: "https://aiplatform.googleapis.com.example/v1" }), false],
  ])("%o → %s", (target, expected) => {
    expect(isGeminiTarget(target)).toBe(expected);
  });
});

describe("lowerSchemaForGemini", () => {
  it("re-spells TanStack's strict widening without changing the shape", () => {
    const strict = {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        offset: { type: ["integer", "null"], minimum: 0, maximum: 1_000_000_000 },
      },
      required: ["id", "offset"],
      additionalProperties: false,
    };
    expect(lowerSchemaForGemini(strict)).toEqual({
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        offset: { type: "integer", nullable: true, minimum: 0, maximum: 1_000_000_000 },
      },
      required: ["id", "offset"],
    });
    // Never mutates the adapter's copy.
    expect(strict.additionalProperties).toBe(false);
  });

  it("spells every JSON Schema null as nullable: true", () => {
    expect(
      lowerSchemaForGemini({
        type: "object",
        properties: {
          // TanStack's widening of an optional z.enum: null in BOTH type and enum.
          kind: { type: ["string", "null"], enum: ["a", "b", null] },
          // ...of an optional anyOf, and of a constrained .nullable().
          name: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }], description: "d" },
          pick: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
          // A third-party type array with null and two real types.
          both: { type: ["string", "number", "null"] },
          // Only null left: still a single type, never an empty anyOf.
          none: { type: ["null"] },
          noneOf: { anyOf: [{ type: "null" }] },
        },
      }),
    ).toEqual({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["a", "b"], nullable: true },
        name: { type: "string", minLength: 1, nullable: true, description: "d" },
        pick: {
          anyOf: [
            { type: "string", nullable: true },
            { type: "integer", nullable: true },
          ],
        },
        both: {
          anyOf: [
            { type: "string", nullable: true },
            { type: "number", nullable: true },
          ],
        },
        none: { type: "null", nullable: true },
        noneOf: { type: "null" },
      },
    });
  });

  it("keeps only Gemini's own Schema fields", () => {
    expect(
      lowerSchemaForGemini({
        type: "object",
        title: "Args",
        properties: {
          n: { type: "number", exclusiveMinimum: 0, multipleOf: 5, maximum: 100 },
          s: { type: "string", contentEncoding: "base64", maxLength: 10, examples: ["a"] },
        },
        required: ["n"],
        $comment: "x",
      }),
    ).toEqual({
      type: "object",
      title: "Args",
      properties: { n: { type: "number", maximum: 100 }, s: { type: "string", maxLength: 10 } },
      required: ["n"],
    });
  });

  it("lowers the shapes a third-party (MCP) schema may carry", () => {
    expect(
      lowerSchemaForGemini({
        type: "object",
        $schema: "https://json-schema.org/draft/2020-12/schema",
        properties: {
          mode: { type: "string", const: "fast" },
          either: { type: ["string", "number"], description: "x" },
          pick: { oneOf: [{ type: "string" }, { type: "integer" }], description: "y" },
          url: { type: "string", format: "uri" },
          at: { type: "string", format: "date-time" },
          map: { type: "object", additionalProperties: { type: "string" } },
          leaf: { type: "string", properties: {}, required: [] },
        },
        patternProperties: { "^x-": { type: "string" } },
      }),
    ).toEqual({
      type: "object",
      properties: {
        mode: { type: "string", enum: ["fast"] },
        either: { anyOf: [{ type: "string" }, { type: "number" }], description: "x" },
        pick: { anyOf: [{ type: "string" }, { type: "integer" }], description: "y" },
        url: { type: "string" },
        at: { type: "string", format: "date-time" },
        map: { type: "object" },
        leaf: { type: "string" },
      },
    });
  });
});

describe("lowerRequestToolsForGemini — both wire shapes", () => {
  it("lowers Chat Completions tools and drops an argument-less tool's parameters", () => {
    const body = {
      tools: [
        {
          type: "function",
          function: {
            name: "current_time",
            parameters: {
              type: "object",
              properties: {},
              required: [],
              additionalProperties: false,
            },
            strict: true,
          },
        },
        {
          type: "function",
          function: {
            name: "pick",
            parameters: {
              type: "object",
              properties: { n: { type: ["integer", "null"], minimum: 0, maximum: 9 } },
              required: ["n"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      ],
    };
    expect(lowerRequestToolsForGemini(body)).toBe(true);
    expect(body.tools[0]?.function).toEqual({ name: "current_time" });
    expect(body.tools[1]?.function).toEqual({
      name: "pick",
      parameters: {
        type: "object",
        properties: { n: { type: "integer", nullable: true, minimum: 0, maximum: 9 } },
        required: ["n"],
      },
    });
  });

  it.each([
    [
      "empty",
      { parameters: { type: "object", properties: {}, required: [], additionalProperties: false } },
    ],
    ["null", { parameters: null }],
    ["omitted", {}],
  ])("sends an explicit empty schema on Responses when parameters are %s", (_label, input) => {
    const tool = { type: "function", name: "current_time", strict: true, ...input };
    lowerRequestToolsForGemini({ tools: [tool] });
    expect(tool).toEqual({
      type: "function",
      name: "current_time",
      strict: false,
      parameters: { type: "object", properties: {} },
    });
  });

  it("leaves a body without tools alone", () => {
    expect(lowerRequestToolsForGemini({ messages: [] })).toBe(false);
    expect(lowerRequestToolsForGemini("nope")).toBe(false);
  });
});

describe("withGeminiToolSchemas", () => {
  it("only replaces SDK requests that carry function tools", async () => {
    const inner = vi.fn<(request: Request) => Promise<Response>>(async () => new Response("{}"));
    const wrapped = withGeminiToolSchemas(inner);
    const url = "https://gw/v1/chat/completions";
    const request = new Request(url, {
      method: "POST",
      headers: { "x-fixture": "keep", "content-length": "120" },
      body: JSON.stringify({
        tools: [{ type: "function", function: { name: "t", parameters: {}, strict: true } }],
      }),
    });
    await wrapped(request);
    const sent = inner.mock.calls[0]?.[0];
    expect(sent?.url).toBe(url);
    expect(sent?.method).toBe("POST");
    expect(sent?.headers.get("x-fixture")).toBe("keep");
    expect(sent?.headers.has("content-length")).toBe(false);
    expect(await sent?.json()).toEqual({
      tools: [{ type: "function", function: { name: "t", parameters: {} } }],
    });

    for (const body of [JSON.stringify({ messages: [] }), "not json", null]) {
      const untouched = new Request(url, { method: "POST", body });
      await wrapped(untouched);
      expect(inner).toHaveBeenLastCalledWith(untouched);
      expect(untouched.bodyUsed).toBe(false);
    }
  });
});

describe("every portable shape reaches Gemini in Gemini's dialect", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Everything the lint accepts, in the forms TanStack's strict widening then rewrites.
  const broadTool = defineTool({
    name: "broad_tool",
    description: "x",
    inputSchema: z.object({
      query: z.string().min(1).max(200).describe("q"),
      kind: z.enum(["post", "page"]).optional(),
      score: z.number().positive().multipleOf(5).max(100).optional(),
      limit: z.number().int().min(1).max(50).default(20),
      link: z.url().optional(),
      tags: z.array(z.string().max(20)).max(10).optional(),
      owner: z.object({ id: z.string(), role: z.enum(["a", "b"]).optional() }).optional(),
      page: z.union([z.string(), z.array(z.string())]).optional(),
      at: z.iso.datetime().optional(),
    }),
    execute: () => null,
  });

  it.each([
    ["chat-completions", "google/gemini-3-flash"],
    ["responses", "google/gemini-3-flash"],
  ] as const)("%s %s", async (api, id) => {
    type Function = { parameters?: unknown };
    let body: { tools?: Array<Function & { function?: Function }> } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        body = JSON.parse(await new Request(input, init).text());
        return Response.json({ error: { code: 400, message: "captured" } }, { status: 400 });
      }),
    );
    await expect(
      runAgentLoop({
        model: { api, model: id, apiKey: "k" },
        systemPrompt: "s",
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", content: "hi" }] }],
        tools: [broadTool],
        maxIterations: 1,
      }),
    ).rejects.toThrow("captured");

    const tool = body?.tools?.[0];
    const parameters = (tool?.function ?? tool)?.parameters;
    expect(parameters).toBeDefined();
    const allowed = new Set([
      "type",
      "format",
      "title",
      "description",
      "nullable",
      "enum",
      "maxItems",
      "minItems",
      "properties",
      "required",
      "minProperties",
      "maxProperties",
      "minLength",
      "maxLength",
      "pattern",
      "example",
      "anyOf",
      "propertyOrdering",
      "default",
      "items",
      "minimum",
      "maximum",
    ]);
    const visit = (node: unknown, path: string): void => {
      if (typeof node !== "object" || node === null) return;
      const schema = node as Record<string, unknown>;
      for (const key of Object.keys(schema)) {
        expect(allowed.has(key), `${path}.${key}`).toBe(true);
      }
      expect(Array.isArray(schema.type), `${path}.type`).toBe(false);
      expect(schema.type, `${path}.type`).not.toBe("null");
      if (Array.isArray(schema.enum)) expect(schema.enum, path).not.toContain(null);
      for (const [name, child] of Object.entries((schema.properties ?? {}) as object)) {
        visit(child, `${path}.${name}`);
      }
      if (schema.items) visit(schema.items, `${path}[]`);
      if (Array.isArray(schema.anyOf)) {
        schema.anyOf.forEach((variant, index) => {
          visit(variant, `${path}.anyOf[${index}]`);
        });
      }
    };
    visit(parameters, "parameters");
  });
});
