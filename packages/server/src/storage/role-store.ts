import { suggestedTeam, type AcpConfigOptionView, type RoleProfile, type TeamConfig } from "@myharness/shared";
import type { StoreDatabase } from "./store-database.js";

const roleColumns = `id, handle, display_name AS displayName, avatar, acp_command AS acpCommand, acp_args_json AS acpArgsJson,
  model, effort, speed_tier AS speedTier, role_prompt AS rolePrompt, profile_version AS profileVersion,
  default_access AS defaultAccess, isolate_host_plugins AS isolateHostPlugins, routing_json AS routingJson`;
type RoleRow = Omit<RoleProfile, "avatar" | "isolateHostPlugins" | "acpArgs" | "model" | "effort" | "speedTier"> & {
  routingJson: string | null;
  avatar: string | null;
  isolateHostPlugins: number | null;
  acpArgsJson: string;
  model: string | null;
  effort: NonNullable<RoleProfile["effort"]> | null;
  speedTier: NonNullable<RoleProfile["speedTier"]> | null;
};

function decodeRole({ avatar, isolateHostPlugins, acpArgsJson, model, effort, speedTier, routingJson, ...fields }: RoleRow): RoleProfile {
  return {
    ...fields,
    ...(avatar !== null && { avatar }),
    ...(isolateHostPlugins !== null && { isolateHostPlugins: isolateHostPlugins === 1 }),
    acpArgs: JSON.parse(acpArgsJson) as string[],
    ...(model !== null && { model }),
    ...(effort !== null && { effort }),
    ...(speedTier !== null && { speedTier }),
    ...(routingJson !== null && { routing: JSON.parse(routingJson) as RoleProfile["routing"] }),
  };
}

export class RoleStore {
  constructor(private readonly database: StoreDatabase) { }

  listRoles(): RoleProfile[] {
    return this.database.all<RoleRow>(`SELECT ${roleColumns} FROM roles ORDER BY handle`).map(decodeRole);
  }

  /** At most one indexed lookup per registered role. Only picker options can leave the original room. */
  recentRoleOptions(command: string, args: string[]) {
    const rows = this.database.all<{ roleId: string; profileVersion: number; options: string | null }>(`
      SELECT r.id AS roleId, r.profile_version AS profileVersion, json_extract(e.payload_json,'$.configOptions') AS options
      FROM roles r JOIN events e ON e.id=(
        SELECT id FROM events WHERE actor_id=r.id AND kind='agent_message' ORDER BY id DESC LIMIT 1
      ) WHERE r.acp_command=? AND r.acp_args_json=?
        AND coalesce(json_extract(e.payload_json,'$.profileVersion'),1)=r.profile_version`, command, JSON.stringify(args));
    return rows.flatMap(({roleId, profileVersion, options}) => {
      if (!options) return [];
      const configOptions = (JSON.parse(options) as AcpConfigOptionView[])
        .filter(({key}) => key === "model" || key === "effort" || key === "speed");
      return configOptions.length ? [{ roleId, profileVersion, configOptions }] : [];
    });
  }

  defaultTeam(): TeamConfig | undefined {
    const team = suggestedTeam(this.listRoles());
    if (team.astraRoleId) return team;
  }

  getRole(id: string): RoleProfile | undefined {
    const row = this.database.get<RoleRow>(`SELECT ${roleColumns} FROM roles WHERE id = ?`, id);
    return row && decodeRole(row);
  }

  putRole(role: RoleProfile): void {
    this.database.statement(`INSERT INTO roles (id, handle, display_name, avatar, acp_command, acp_args_json, model, effort, speed_tier,
      role_prompt, profile_version, default_access, isolate_host_plugins, routing_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET handle = excluded.handle, display_name = excluded.display_name,
        avatar = excluded.avatar, acp_command = excluded.acp_command, acp_args_json = excluded.acp_args_json, model = excluded.model,
        effort = excluded.effort, speed_tier = excluded.speed_tier, role_prompt = excluded.role_prompt,
        profile_version = excluded.profile_version, default_access = excluded.default_access,
        isolate_host_plugins = excluded.isolate_host_plugins, routing_json = excluded.routing_json, updated_at = excluded.updated_at`)
      .run(role.id, role.handle, role.displayName, role.avatar ?? null, role.acpCommand, JSON.stringify(role.acpArgs), role.model ?? null,
        role.effort ?? null, role.speedTier ?? null, role.rolePrompt, role.profileVersion, role.defaultAccess,
        role.isolateHostPlugins === undefined ? null : Number(role.isolateHostPlugins), JSON.stringify(role.routing) ?? null, Date.now());
  }

  deleteRole(roleId: string): void {
    this.database.transaction(() => {
      this.database.statement("DELETE FROM room_role_sessions WHERE role_id = ?").run(roleId);
      this.database.statement("DELETE FROM roles WHERE id = ?").run(roleId);
    });
  }
}
