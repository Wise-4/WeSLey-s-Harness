import type { IncomingMessage, ServerResponse } from "node:http";
import type { RoomRuntime } from "../runtime/room-runtime.js";
import { roleInput } from "../runtime/inputs.js";
import { readJsonBody, respond } from "./http-common.js";
import { rolePresetOptions, rolePresets } from "./role-presets.js";

export async function handleRoleRoutes(
  runtime: RoomRuntime, request: IncomingMessage, response: ServerResponse, url: URL, parts: string[],
): Promise<boolean> {
  const [, resource, id, action, key] = parts;
  if (resource !== "roles") return false;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (parts.length === 2) {
    if (get) {
      return respond(response, 200, runtime.store.roles.listRoles());
    }
    if (post) {
      const input = roleInput(await readJsonBody(request));
      const created = await runtime.putRole(input);
      return respond(response, 201, created);
    }
  }
  if (get && id === "presets" && parts.length === 3) {
    return respond(response, 200, rolePresets().map(preset => ({
      ...preset, recent: runtime.store.roles.recentRoleOptions(preset.acpCommand, preset.acpArgs),
    })));
  }
  if (get && id === "presets" && action && key === "options" && parts.length === 5) {
    return respond(response, 200, await rolePresetOptions(action, url.searchParams.get("model"), url.searchParams.get("refresh") === "1"));
  }
  if (request.method === "PUT" && id && parts.length === 3) {
    const input = roleInput(await readJsonBody(request));
    const updated = await runtime.putRole(input, id);
    return respond(response, 200, updated);
  }
  if (request.method === "DELETE" && id && parts.length === 3) {
    const deleted = await runtime.deleteRole(id);
    return respond(response, 200, deleted);
  }
  return false;
}
