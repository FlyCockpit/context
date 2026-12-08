import { defineTool } from "@cockpit-context/agent-runtime";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { runExploreAgent } from "./run-explore-agent";
import {
  fullExploreOptions,
  fullToolNames,
  guardSchemaSmokeTurn,
  schemaSmokeMaxOutputTokens,
} from "./schema-portability-fixture";

vi.mock("@cockpit-context/agent-runtime", async (importOriginal) => {
  const runtime = await importOriginal<typeof import("@cockpit-context/agent-runtime")>();
  return {
    ...runtime,
    runAgentLoop: (options: Parameters<typeof runtime.runAgentLoop>[0]) =>
      runtime.runAgentLoop(guardSchemaSmokeTurn(options)),
  };
});

const apiKey = process.env.MODEL_API_KEY;
const openRouterOrigin = "https://openrouter.ai";
const maxSpendUsd = 1;
const noArguments = defineTool({
  name: "no_arguments",
  description: "An empty tool used to exercise the provider's argument-less form.",
  inputSchema: z.object({}),
  execute: () => null,
});

const cases = [
  {
    api: "responses",
    model: "openai/gpt-5-mini",
    path: "/api/v1/responses",
    outputField: "max_output_tokens",
  },
  {
    api: "messages",
    model: "anthropic/claude-haiku-4.5",
    path: "/api/v1/messages",
    outputField: "max_tokens",
  },
  {
    api: "chat-completions",
    model: "google/gemini-3-flash-preview",
    path: "/api/v1/chat/completions",
    outputField: "max_completion_tokens",
  },
  {
    api: "responses",
    model: "google/gemini-3-flash-preview",
    path: "/api/v1/responses",
    outputField: "max_output_tokens",
  },
] as const;

let reservedUsd = 0;

describe.skipIf(!apiKey)("live full-tool declarations through OpenRouter", () => {
  it.each(cases)(
    "$api $model",
    async ({ api, model, path, outputField }) => {
      const withEmptyTool = model.startsWith("google/");
      // Check the actual outgoing request and bound the number of paid attempts.
      const networkFetch = globalThis.fetch;
      let attempts = 0;
      let status: number | undefined;
      vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        attempts += 1;
        if (attempts !== 1) throw new Error("Live test permits one request per case");
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin !== openRouterOrigin || url.pathname !== path || request.method !== "POST") {
          throw new Error("Unexpected live test endpoint");
        }
        const serialized = await request.clone().text();
        const body = JSON.parse(serialized) as {
          [key: string]: unknown;
          tools: Array<{ name?: string; function?: { name: string } }>;
        };
        const functions = body.tools.map((tool) => tool.function ?? tool);
        expect(functions.map((tool) => tool.name)).toEqual(
          withEmptyTool
            ? [...fullToolNames.slice(0, -2), noArguments.name, ...fullToolNames.slice(-2)]
            : fullToolNames,
        );
        if (withEmptyTool) {
          const tool = functions.find((fn) => fn.name === noArguments.name);
          if (api === "responses") {
            expect(tool).toHaveProperty("strict", false);
            expect(tool).toHaveProperty("parameters", { type: "object", properties: {} });
          } else {
            expect(tool).not.toHaveProperty("strict");
            expect(tool).not.toHaveProperty("parameters");
          }
        }
        expect(body[outputField]).toBe(schemaSmokeMaxOutputTokens);
        // Reserve $5/M input and $30/M output, above the selected models' rates.
        // UTF-8 bytes overestimate the text input tokens, with extra room for framing.
        reservedUsd +=
          ((Buffer.byteLength(serialized) + 1_024) * 5 + schemaSmokeMaxOutputTokens * 30) / 1e6;
        if (reservedUsd > maxSpendUsd) throw new Error("Live test exceeded its $1 spend cap");

        const response = await networkFetch(new Request(request, { redirect: "error" }));
        status = response.status;
        if (response.ok) return response;
        // Only report the status. Upstream error bodies belong outside test logs.
        await response.body?.cancel();
        const message = `OpenRouter HTTP ${status}`;
        return Response.json(
          api === "messages"
            ? { type: "error", error: { type: "api_error", message } }
            : { error: { code: status, message } },
          { status },
        );
      });
      try {
        if (!apiKey) throw new Error("MODEL_API_KEY is unset");
        const result = await runExploreAgent({
          ...fullExploreOptions(),
          api,
          model,
          apiKey,
          ...(withEmptyTool ? { extraTools: [noArguments] } : {}),
          timeoutMs: 45_000,
        });
        expect(status).toBe(200);
        expect(attempts).toBe(1);
        expect(["completed", "output-truncated"]).toContain(result.stopReason);
        expect(
          result.messages.flatMap((message) => message.parts).map((part) => part.type),
        ).not.toContain("tool-call");
        expect(result.usage.inputTokens).toBeGreaterThan(0);
      } catch (error) {
        if (status !== undefined && status >= 400) throw new Error(`OpenRouter HTTP ${status}`);
        throw error;
      } finally {
        vi.unstubAllGlobals();
      }
    },
    50_000,
  );
});
