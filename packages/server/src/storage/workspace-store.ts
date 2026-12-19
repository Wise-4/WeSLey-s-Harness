import type { OperatorInstructions, WorkspaceProject, WorkspaceRecord, WorkspaceSettings } from "@myharness/shared";
import { globalMemoryWorkspace } from "./knowledge.js";
import type { StoreDatabase } from "./store-database.js";

const workspaceColumns = "id, name, repo_root AS repoRoot, default_branch AS defaultBranch, created_at AS createdAt, settings_json AS settingsJson, deleted_at AS deletedAt";
type WorkspaceRow = Omit<WorkspaceRecord, "settings" | "projects"> & { settingsJson: string | null };
type WorkspaceProjectRow = Omit<WorkspaceProject, "settings"> & { settingsJson: string | null };

const decodeProject = ({ settingsJson, ...project }: WorkspaceProjectRow): WorkspaceProject =>
  ({ ...project, settings: settingsJson === null ? undefined : JSON.parse(settingsJson) as WorkspaceSettings });

const decodeWorkspace = (row: WorkspaceRow, projects: WorkspaceProject[]): WorkspaceRecord => {
  const { settingsJson, ...workspace } = row;
  const primary = projects[0];
  return { ...workspace, repoRoot: primary?.repoRoot ?? workspace.repoRoot,
    defaultBranch: primary?.defaultBranch ?? workspace.defaultBranch,
    settings: primary?.settings ?? (settingsJson === null ? undefined : JSON.parse(settingsJson) as WorkspaceSettings),
    projects };
};

export class WorkspaceStore {
  constructor(private readonly database: StoreDatabase) { }

  operatorInstructions(): OperatorInstructions {
    return this.database.get<OperatorInstructions>("SELECT text, scope, revision FROM operator_instructions WHERE id = 1")!;
  }

  saveOperatorInstructions(text: string, scope: OperatorInstructions["scope"], expectedRevision: number): OperatorInstructions | undefined {
    return this.database.get<OperatorInstructions>(`UPDATE operator_instructions
      SET revision = revision + (text <> ? OR scope <> ?), text = ?, scope = ?
      WHERE id = 1 AND revision = ? RETURNING text, scope, revision`, text, scope, text, scope, expectedRevision);
  }

  workspaceProjects(workspaceId: string): WorkspaceProject[] {
    return this.database.all<WorkspaceProjectRow>(`SELECT repo_root AS repoRoot, name, default_branch AS defaultBranch,
      settings_json AS settingsJson, position, created_at AS createdAt FROM workspace_projects
      WHERE workspace_id = ? ORDER BY position, repo_root`, workspaceId).map(decodeProject);
  }

  listWorkspaces(includeDeleted = false): WorkspaceRecord[] {
    const rows = this.database.all<WorkspaceRow>(`SELECT ${workspaceColumns} FROM workspaces WHERE id <> ?${includeDeleted ? "" : " AND deleted_at IS NULL"}
      ORDER BY created_at, id`, globalMemoryWorkspace);
    const projects = new Map<string, WorkspaceProject[]>();
    for (const row of this.database.all<WorkspaceProjectRow & { workspaceId: string }>(`SELECT workspace_id AS workspaceId,
      repo_root AS repoRoot, name, default_branch AS defaultBranch, settings_json AS settingsJson, position, created_at AS createdAt
      FROM workspace_projects ORDER BY workspace_id, position, repo_root`)) {
      const { workspaceId, ...project } = row;
      const entries = projects.get(workspaceId) ?? [];
      entries.push(decodeProject(project));
      projects.set(workspaceId, entries);
    }
    return rows.map(row => decodeWorkspace(row, projects.get(row.id) ?? []));
  }

  getWorkspace(id: string, includeDeleted = false): WorkspaceRecord | undefined {
    if (id === globalMemoryWorkspace) return;
    const workspace = this.database.get<WorkspaceRow>(`SELECT ${workspaceColumns} FROM workspaces WHERE id = ?${includeDeleted ? "" : " AND deleted_at IS NULL"}`, id);
    return workspace && decodeWorkspace(workspace, this.workspaceProjects(id));
  }

  putWorkspace(workspace: WorkspaceRecord, storageRoot?: string): void {
    const { id, name, repoRoot, defaultBranch, createdAt, settings } = workspace;
    const projects = workspace.projects ?? [{ repoRoot, name, defaultBranch, createdAt, position: 0, settings }];
    if (id === globalMemoryWorkspace) throw new Error("Reserved workspace ID");
    const primary = projects[0];
    const stored = this.database.get<{ repoRoot: string }>("SELECT repo_root AS repoRoot FROM workspaces WHERE id = ?", id)?.repoRoot;
    const preferred = projects.length === 1 ? primary?.repoRoot : undefined;
    const occupied = preferred
      ? this.database.get<{ id: string }>("SELECT id FROM workspaces WHERE repo_root = ? AND id <> ?", preferred, id)
      : undefined;
    const key = storageRoot ?? (projects.length === 1
      ? preferred && !occupied ? preferred : "__workspace__:" + id
      : stored?.startsWith("__workspace__:") ? stored : "__workspace__:" + id);
    this.database.transaction(() => {
      this.database.statement(`INSERT INTO workspaces (id, name, repo_root, default_branch, created_at, settings_json, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, repo_root = excluded.repo_root, default_branch = excluded.default_branch,
          settings_json = excluded.settings_json`)
        .run(id, name, key, primary?.defaultBranch ?? defaultBranch, createdAt,
          (primary?.settings ?? settings) ? JSON.stringify(primary?.settings ?? settings) : null, workspace.deletedAt ?? null);
      this.replaceWorkspaceProjects(id, projects);
    });
  }

  replaceWorkspaceProjects(workspaceId: string, projects: readonly WorkspaceProject[]): void {
    this.database.statement("DELETE FROM workspace_projects WHERE workspace_id = ?").run(workspaceId);
    const insert = this.database.statement(`INSERT INTO workspace_projects (workspace_id, repo_root, name, default_branch, settings_json, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const [position, project] of projects.entries()) {
      insert.run(workspaceId, project.repoRoot, project.name, project.defaultBranch,
        project.settings ? JSON.stringify(project.settings) : null, position, project.createdAt);
    }
  }

  setWorkspaceDeleted(id: string, deletedAt: number | null): void {
    this.database.statement("UPDATE workspaces SET deleted_at = ? WHERE id = ?").run(deletedAt, id);
  }
}
