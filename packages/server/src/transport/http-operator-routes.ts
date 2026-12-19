import type { IncomingMessage, ServerResponse } from "node:http";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { operatorStateInput } from "../runtime/inputs.js";
import { readJsonBody, respond } from "./http-common.js";

export async function handleOperatorRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, parts: string[],
): Promise<boolean> {
  if (parts.length !== 2 || parts[1] !== "operator-state") return false;
  if (request.method === "GET") {
    return respond(response, 200, runtime.operatorState.snapshot());
  }
  if (request.method === "PATCH") {
    const input = operatorStateInput(await readJsonBody(request));
    return respond(response, 200, runtime.operatorState.update(input));
  }
  return false;
}
