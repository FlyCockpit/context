import path from "node:path";

import { type AgentLoopOptions, FatalToolError } from "@cockpit-context/agent-runtime";

import { LspManager } from "./lsp/manager";
import { testSandbox } from "./lsp/test-support/fake-lsp";
import type { ExploreAgentOptions } from "./run-explore-agent";

export const fullToolNames = [
  "glob",
  "grep",
  "read",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_workspace_symbols",
  "lsp_document_symbols",
  "delegate_explore",
  "retrieve_tool_result",
];

export const fullExploreOptions = (): Omit<ExploreAgentOptions, "apiKey" | "api" | "model"> => ({
  root: path.resolve(import.meta.dirname, "../fixtures/sample-pkg"),
  question: "Reply with the single word OK. Do not call any tools.",
  lsp: { manager: new LspManager({ sandbox: testSandbox() }), checkoutId: "schema" },
  resultStore: { put: async () => {}, get: async () => null },
  maxIterations: 1,
  forceFinalAnswer: false,
  repoMap: false,
});

export const schemaSmokeMaxOutputTokens = 512;
export const blockedToolMessage = "The schema smoke test cannot execute tools";

export function guardSchemaSmokeTurn(options: AgentLoopOptions): AgentLoopOptions {
  const blocked = () => {
    throw new FatalToolError(blockedToolMessage);
  };
  return {
    ...options,
    maxOutputTokens: schemaSmokeMaxOutputTokens,
    tools: options.tools.map((tool) => ({ ...tool, execute: blocked })),
    // The runtime registers retrieve_tool_result itself. Block its store access.
    resultStore: options.resultStore && { put: blocked, get: blocked },
  };
}
