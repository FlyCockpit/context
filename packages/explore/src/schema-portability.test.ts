import * as runtime from "@cockpit-context/agent-runtime";
import { defineTool, type ModelApi } from "@cockpit-context/agent-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { runExploreAgent } from "./run-explore-agent";
import {
  blockedToolMessage,
  fullExploreOptions,
  fullToolNames,
  guardSchemaSmokeTurn,
  schemaSmokeMaxOutputTokens,
} from "./schema-portability-fixture";

type Schema = {
  type?: string | string[];
  nullable?: boolean;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  anyOf?: Schema[];
};

type FunctionTool = {
  name: string;
  strict?: boolean;
  parameters?: Schema;
};

type Tool = FunctionTool & { type: string; function?: FunctionTool; input_schema?: Schema };

const noArguments = defineTool({
  name: "no_arguments",
  description: "An empty tool used to exercise the provider's argument-less form.",
  inputSchema: z.object({}),
  execute: () => null,
});

const captureRequest = async (api: ModelApi, model: string, withEmptyTool = false) => {
  const requests: { url: string; tools: Tool[] }[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const { tools } = (await request.json()) as { tools: Tool[] };
    requests.push({ url: request.url, tools });
    return Response.json({ error: { code: 400, message: "captured" } }, { status: 400 });
  });
  await expect(
    runExploreAgent({
      ...fullExploreOptions(),
      api,
      model,
      apiKey: "test-key",
      ...(withEmptyTool ? { extraTools: [noArguments] } : {}),
    }),
  ).rejects.toThrow("captured");
  expect(requests).toHaveLength(1);
  return requests[0]!;
};

function visitSchema(node: Schema, visit: (node: Schema) => void) {
  visit(node);
  for (const child of Object.values(node.properties ?? {})) visitSchema(child, visit);
  if (node.items) visitSchema(node.items, visit);
  for (const variant of node.anyOf ?? []) visitSchema(variant, visit);
}

afterEach(() => vi.unstubAllGlobals());

it("keeps OpenRouter Chat Completions non-strict for OpenAI", async () => {
  const { url, tools } = await captureRequest("chat-completions", "openai/test");
  expect(new URL(url).pathname).toBe("/api/v1/chat/completions");
  expect(tools.map((tool) => tool.function?.name)).toEqual(fullToolNames);
  for (const tool of tools) {
    expect(tool).toMatchObject({ type: "function", function: { strict: false } });
  }
  const offset = tools.find((tool) => tool.function?.name === "read")?.function?.parameters
    ?.properties?.offset;
  expect(offset).toMatchObject({ type: "integer", maximum: 1_000_000_000 });
  expect(offset).not.toHaveProperty("nullable");
});

it("keeps the OpenAI Responses tools strict", async () => {
  const { url, tools } = await captureRequest("responses", "openai/test");
  expect(new URL(url).pathname).toBe("/api/v1/responses");
  expect(tools.map((tool) => tool.name)).toEqual(fullToolNames);
  for (const tool of tools) {
    expect(tool).toMatchObject({ type: "function", strict: true, parameters: { type: "object" } });
    expect(tool.parameters?.required).toEqual(Object.keys(tool.parameters?.properties ?? {}));
    expect(tool.parameters).toHaveProperty("additionalProperties", false);
  }
  const read = tools.find((tool) => tool.name === "read");
  expect(read?.parameters?.properties?.offset?.type).toEqual(["integer", "null"]);
});

it.each(["chat-completions", "responses"] as const)(
  "lowers the full Gemini tool list on %s",
  async (api) => {
    const { tools } = await captureRequest(api, "google/gemini-test", true);
    const schemaTools = tools.map((tool) => (api === "responses" ? tool : tool.function!));
    expect(schemaTools.map((tool) => tool.name)).toEqual([
      ...fullToolNames.slice(0, -2),
      noArguments.name,
      ...fullToolNames.slice(-2),
    ]);
    for (const tool of schemaTools) {
      if (api === "responses") expect(tool.strict).toBe(false);
      else expect(tool).not.toHaveProperty("strict");
      if (tool.name === noArguments.name) {
        if (api === "responses")
          expect(tool.parameters).toEqual({ type: "object", properties: {} });
        else expect(tool).not.toHaveProperty("parameters");
        continue;
      }
      expect(tool.parameters?.type).toBe("object");
      visitSchema(tool.parameters!, (node) => {
        expect(node).not.toHaveProperty("additionalProperties");
        expect(Array.isArray(node.type)).toBe(false);
        if (node.type === "object") expect(Object.keys(node.properties ?? {})).not.toHaveLength(0);
      });
    }
    const offset = schemaTools.find((tool) => tool.name === "read")?.parameters?.properties?.offset;
    expect(offset?.type).toBe("integer");
    if (api === "responses") expect(offset?.nullable).toBe(true);
    else expect(offset).not.toHaveProperty("nullable");
  },
);

it("keeps Anthropic Messages schemas even when the model id looks like Gemini", async () => {
  const { url, tools } = await captureRequest("messages", "google/gemini-test", true);
  expect(new URL(url).pathname).toBe("/api/v1/messages");
  expect(tools.map((tool) => tool.name)).toContain(noArguments.name);
  expect(tools.filter((tool) => tool.name !== noArguments.name).map((tool) => tool.name)).toEqual(
    fullToolNames,
  );
  for (const tool of tools) {
    expect(tool.input_schema?.type).toBe("object");
    expect(tool).not.toHaveProperty("parameters");
  }
  expect(tools.find((tool) => tool.name === noArguments.name)?.input_schema?.properties).toEqual(
    {},
  );
  const read = tools.find((tool) => tool.name === "read");
  expect(read?.input_schema?.required).toEqual(["path"]);
  expect(read?.input_schema?.properties?.offset?.type).toBe("integer");
});

it.each([
  ["no_arguments", "{}"],
  ["retrieve_tool_result", '{"id":"abc123"}'],
])("the live fixture blocks %s even if a provider sends a tool call", async (name, args) => {
  const realRunAgentLoop = runtime.runAgentLoop;
  const run = vi
    .spyOn(runtime, "runAgentLoop")
    .mockImplementation((options) => realRunAgentLoop(guardSchemaSmokeTurn(options)));
  const outputCeilings: unknown[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = (await new Request(input, init).json()) as Record<string, unknown>;
    outputCeilings.push(body.max_completion_tokens);
    const chunk = { id: "c1", object: "chat.completion.chunk", created: 1, model: "m" };
    const events = [
      {
        ...chunk,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name, arguments: args },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        ...chunk,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      },
    ];
    return new Response(
      `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const execute = vi.fn(() => null);
  const get = vi.fn(async () => null);
  try {
    await expect(
      runExploreAgent({
        ...fullExploreOptions(),
        apiKey: "test-key",
        model: "openai/test",
        extraTools: [{ ...noArguments, execute }],
        resultStore: { put: async () => {}, get },
      }),
    ).rejects.toThrow(blockedToolMessage);
    expect(outputCeilings).toEqual([schemaSmokeMaxOutputTokens]);
    expect(execute).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  } finally {
    run.mockRestore();
  }
});
