import assert from "node:assert/strict";
import type { TeamConfig, WorkContextSource } from "../../../packages/shared/src/index.js";

/** Discover the tools on the current turn, including after a restart or change of role. */
export async function turnTools(endpoint: string) {
  async function rpc(method: string, params: object) {
    const response = await fetch(endpoint, { method: "POST", headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    const body = await response.json() as { error?: unknown; result: {
      isError?: boolean; tools?: { name: string }[]; content?: { text: string }[];
    } };
    assert(!body.error && body.result, JSON.stringify(body));
    return body.result;
  }
  const tools = (await rpc("tools/list", {})).tools!.map(tool => tool.name);
  async function call(name: string, args: object) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert(!result.isError, JSON.stringify({ name, result }));
    return result;
  }
  return { tools, call };
}

export function taskRequest(prompt: string) {
  const packet = JSON.parse(prompt.split("\n").find(line => line.startsWith('{"version":1,"roomId":'))!) as {
    requestEventId: number; sources: WorkContextSource[];
  };
  const event = packet.sources.find(item => item.eventId === packet.requestEventId);
  assert(event && event.kind === "human_message");
  return event.text;
}

export function roster(prompt: string): TeamConfig {
  return JSON.parse(prompt.split("\n").find(line => line.startsWith("{") && line.includes('"workerSampleLimit":'))!);
}

export function auditResult(prompt: string, summary: string, revise = false) {
  const evidence = prompt.split("\n").find(line => line.startsWith('{"head":') && line.includes('"verification":'));
  assert(evidence, "The independent review must receive the candidate and regression evidence");
  assert.equal(JSON.parse(evidence).exitCode, 0, "A failed candidate cannot reach review");
  return {
    verdict: revise ? "revise" : "pass", summary, findings: revise ? [summary] : [],
    coverage: {
      functional: { status: "passed", detail: "Verified the regression result against the candidate" },
      quality: { status: revise ? "unverified" : "passed", detail: summary },
      performance: { status: "unverified", detail: "This fixture does not benchmark performance" },
    },
  };
}
