"""Rebuild completed-wave worker evidence from a read-only myHarness SQLite snapshot."""
from __future__ import annotations

import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import sys

COLUMNS = (
    "ordinal", "workspace_id", "room_id", "role_id", "node_id", "turn_id",
    "task_source_event_id", "started_at", "outcome", "duration_ms",
    "test_exit_code", "test_tree", "conflict", "rework_of",
    "executable", "host", "adapter", "adapter_version", "model", "effort", "speed",
    "profile_version", "session_mode", "task_kind",
)
IDENTITY = (
    "workspace_id", "role_id", "executable", "host", "adapter", "adapter_version",
    "model", "effort", "speed", "profile_version", "task_kind",
)
GROUP = ", ".join(IDENTITY)
SUMMARY_SQL = f"""
WITH ranked AS (
  SELECT *, row_number() OVER (
    PARTITION BY {GROUP}, room_id, node_id
    ORDER BY started_at DESC, ordinal DESC
  ) AS attempt_rank
  FROM myharness_worker_attempts
), nodes AS (
  SELECT {GROUP}, room_id, node_id, count(*) AS turns,
    sum(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
    sum(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END) AS timeout_turns,
    sum(CASE WHEN outcome IN ('failed','empty_reply') THEN 1 ELSE 0 END) AS failed_turns,
    max(conflict) AS conflict,
    max(CASE WHEN attempt_rank = 1 AND test_exit_code = 0 THEN 1 ELSE 0 END) AS passed,
    max(CASE WHEN attempt_rank = 1 AND test_exit_code <> 0 THEN 1 ELSE 0 END) AS failed,
    max(CASE WHEN attempt_rank = 1 AND test_exit_code IS NULL THEN 1 ELSE 0 END) AS unknown
  FROM ranked GROUP BY {GROUP}, room_id, node_id
)
SELECT {GROUP}, count(*) AS nodes, sum(turns) AS turns,
  sum(completed_turns) AS completed_turns, sum(timeout_turns) AS timeout_turns,
  sum(failed_turns) AS failed_turns, sum(conflict) AS conflicts,
  sum(passed) AS tests_passed, sum(failed) AS tests_failed, sum(unknown) AS tests_unknown
FROM nodes GROUP BY {GROUP}
ORDER BY workspace_id, role_id, executable NULLS FIRST, host NULLS FIRST, adapter NULLS FIRST,
  adapter_version NULLS FIRST, model NULLS FIRST, effort NULLS FIRST,
  speed NULLS FIRST, profile_version NULLS FIRST, task_kind NULLS FIRST
"""
TABLE_SQL = """
CREATE TABLE myharness_worker_attempts (
  ordinal BIGINT, workspace_id VARCHAR, room_id VARCHAR, role_id VARCHAR,
  node_id VARCHAR, turn_id VARCHAR, task_source_event_id BIGINT,
  started_at BIGINT, outcome VARCHAR, duration_ms BIGINT,
  test_exit_code INTEGER, test_tree VARCHAR, conflict INTEGER, rework_of VARCHAR,
  executable VARCHAR, host VARCHAR, adapter VARCHAR, adapter_version VARCHAR, model VARCHAR,
  effort VARCHAR, speed VARCHAR, profile_version BIGINT, session_mode VARCHAR,
  task_kind VARCHAR
)
"""


def source_rows(path: Path, workspace: str) -> tuple[list[tuple], dict]:
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as source:
        source.execute("PRAGMA query_only = ON")
        source.execute("BEGIN")
        fields = {row[1] for row in source.execute("PRAGMA table_info(worker_attempts)")}
        if not fields:
            raise ValueError("The source has no worker_attempts table")
        source_id = "a.task_source_event_id" if "task_source_event_id" in fields else "NULL"
        snapshot = "a.execution_json" if "execution_json" in fields else "NULL"
        attributes = ["executable", "host", "adapter", "adapterVersion", "model", "effort", "speed",
                      "profileVersion", "sessionMode", "taskKind"]
        projections = ", ".join(f"json_extract({snapshot}, '$.{field}')" for field in attributes)
        rows = source.execute(f"""
          WITH finished AS (
            SELECT room_id, json_extract(payload_json, '$.taskSourceEventId') AS source_id,
              max(created_at) AS finished_at
            FROM events WHERE workspace_id = ? AND kind IN ('technical_result', 'briefing')
              AND json_type(payload_json, '$.taskSourceEventId') = 'integer'
            GROUP BY room_id, json_extract(payload_json, '$.taskSourceEventId')
          )
          SELECT a.rowid, a.workspace_id, a.room_id, a.role_id, a.node_id, a.turn_id,
            {source_id}, a.started_at, a.outcome, a.duration_ms,
            json_extract(a.test_json, '$.exitCode'), json_extract(a.test_json, '$.tree'),
            a.merge_conflict, a.rework_of, {projections}
          FROM worker_attempts a JOIN finished f
            ON f.room_id = a.room_id AND f.source_id = {source_id}
          WHERE a.workspace_id = ? AND a.outcome IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM worker_attempts later WHERE later.room_id = a.room_id
                AND {source_id.replace("a.", "later.")} = f.source_id
                AND (later.outcome IS NULL OR later.started_at + coalesce(later.duration_ms, 0) > f.finished_at)
            )
          ORDER BY a.started_at DESC, a.rowid DESC
        """, (workspace, workspace)).fetchall()
        total = source.execute(
            "SELECT count(*) FROM worker_attempts WHERE workspace_id = ?", (workspace,)
        ).fetchone()[0]
        # Input IDs use actual events. Old records with no exact work source stay outside the cohort.
        unmatched = source.execute(f"""
          SELECT count(*) FROM worker_attempts a WHERE workspace_id = ? AND {source_id} IS NULL
        """, (workspace,)).fetchone()[0]
        return rows, {
            "workspaceId": workspace, "attemptRows": len(rows),
            "excludedRows": total - len(rows), "rowsWithoutWorkSource": unmatched,
        }


def summaries(connection) -> list[dict]:
    result = connection.execute(SUMMARY_SQL)
    names = [column[0] for column in result.description]
    return [dict(zip(names, row)) for row in result.fetchall()]


def populate(connection, rows: list[tuple]) -> None:
    connection.execute(TABLE_SQL)
    if rows:
        connection.executemany(
            "INSERT INTO myharness_worker_attempts VALUES (" + ",".join("?" for _ in COLUMNS) + ")",
            rows,
        )


def rebuild(source: Path, workspace: str, target: Path | None = None) -> dict:
    rows, scope = source_rows(source, workspace)
    with closing(sqlite3.connect(":memory:")) as expected:
        populate(expected, rows)
        result = summaries(expected)
    if target is not None:
        if target.resolve() == source.resolve():
            raise ValueError("The analytical destination must differ from the source database")
        import duckdb  # Optional offline tool dependency, outside the daemon.
        target.parent.mkdir(parents=True, exist_ok=True)
        with closing(duckdb.connect(str(target))) as analytical:
            analytical.execute("BEGIN")
            try:
                analytical.execute("DROP TABLE IF EXISTS myharness_worker_attempts")
                populate(analytical, rows)
                if summaries(analytical) != result:
                    raise ValueError("DuckDB and SQLite summaries disagree")
                analytical.execute("COMMIT")
            except Exception:
                analytical.execute("ROLLBACK")
                raise
        scope["duckdbVersion"] = duckdb.__version__
        scope["duckdbMatched"] = True
    return {
        "schemaVersion": 1,
        "capturedAt": datetime.now(timezone.utc).isoformat(),
        "scope": scope,
        "combinations": result,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--workspace-id", required=True)
    parser.add_argument("--duckdb", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = rebuild(args.database, args.workspace_id, args.duckdb)
    text = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding="utf8")
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()

