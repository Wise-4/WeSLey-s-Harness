"""Exercise the optional offline projection against real SQLite and DuckDB files."""
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("worker_feedback", Path(__file__).with_name("worker-feedback.py"))
feedback = importlib.util.module_from_spec(spec)
spec.loader.exec_module(feedback)


class WorkerFeedbackProjection(unittest.TestCase):
    def test_completed_waves_rebuild_late_verification_and_delete(self):
        import duckdb
        with TemporaryDirectory(prefix="myharness-worker-analytics-") as root:
            source = Path(root) / "source.sqlite"
            target = Path(root) / "analysis.duckdb"
            connection = sqlite3.connect(source)
            self.addCleanup(connection.close)
            connection.executescript("""
                CREATE TABLE events (id INTEGER PRIMARY KEY, workspace_id TEXT,
                  room_id TEXT, kind TEXT, created_at INTEGER, payload_json TEXT);
                CREATE TABLE worker_attempts (
                  workspace_id TEXT, room_id TEXT, role_id TEXT, node_id TEXT,
                  turn_id TEXT PRIMARY KEY, started_at INTEGER, outcome TEXT, duration_ms INTEGER,
                  test_json TEXT, merge_conflict INTEGER, rework_of TEXT,
                  execution_json TEXT, task_source_event_id INTEGER);
            """)
            configuration = {
                "executable": "node", "host": "codex", "adapter": "@agentclientprotocol/codex-acp",
                "adapterVersion": "2.13.0", "model": "m1", "effort": "xhigh",
                "profileVersion": 2, "speed": False, "sessionMode": "load", "taskKind": "implementation",
            }
            other = {**configuration, "host": "claude-code", "adapter": "@agentclientprotocol/claude-agent-acp", "model": "m2"}
            passed = json.dumps({"exitCode": 0, "tree": "verified-original"})
            for values in [
                ("n1", "a1", 10, "timeout", 2, None, 0, configuration, 1),
                ("n1", "a2", 20, "completed", 2, passed, 1, configuration, 1),
                ("n2", "b1", 25, "completed", 2, None, 0, other, 1),
                ("n3", "old", 29, "completed", 2, None, 0, None, None),
                ("n4", "active", 35, None, None, None, 0, configuration, 2),
            ]:
                node, turn, start, outcome, duration, test, conflict, execution, work = values
                connection.execute("INSERT INTO worker_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                                   ("w", "r", "role", node, turn, start, outcome, duration, test,
                                    conflict, None, json.dumps(execution) if execution else None, work))
            connection.executemany("INSERT INTO events VALUES (?,?,?,?,?,?)", [
                (1, "w", "r", "human_message", 1, "{}"),
                (2, "w", "r", "human_message", 2, "{}"),
                (3, "w", "r", "technical_result", 40, '{"taskSourceEventId":1}'),
                (4, "w", "r", "briefing", 41, '{"taskSourceEventId":1}'),
            ])
            connection.commit()
            first = feedback.rebuild(source, "w", target)
            self.assertEqual(first["scope"]["attemptRows"], 3)
            self.assertEqual(first["scope"]["excludedRows"], 2)
            self.assertEqual(first["scope"]["rowsWithoutWorkSource"], 1)
            self.assertTrue(first["scope"]["duckdbMatched"])
            m1 = next(x for x in first["combinations"] if x["model"] == "m1")
            self.assertEqual((m1["nodes"], m1["turns"], m1["timeout_turns"], m1["tests_passed"], m1["conflicts"]), (1, 2, 1, 1, 1))
            m2 = next(x for x in first["combinations"] if x["model"] == "m2")
            self.assertEqual(m2["tests_unknown"], 1)

            # A later verification changes the exact old attempt. Rebuild must see it.
            connection.execute("UPDATE worker_attempts SET test_json=? WHERE turn_id='b1'",
                               (json.dumps({"exitCode": 0, "tree": "late-evidence"}),))
            connection.commit()
            late = feedback.rebuild(source, "w", target)
            self.assertEqual(next(x for x in late["combinations"] if x["model"] == "m2")["tests_passed"], 1)

            # A reopened source is excluded until a new terminal event closes it.
            connection.execute("INSERT INTO worker_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                               ("w", "r", "role", "n1", "new-attempt", 60, None, None, None, 0, None,
                                json.dumps(configuration), 1))
            connection.commit()
            self.assertEqual(feedback.rebuild(source, "w", target)["scope"]["attemptRows"], 0)
            connection.execute("UPDATE worker_attempts SET outcome='completed',duration_ms=2 WHERE turn_id='new-attempt'")
            connection.execute("INSERT INTO events VALUES (5,'w','r','technical_result',80,'{\"taskSourceEventId\":1}')")
            connection.commit()
            latest = feedback.rebuild(source, "w", target)
            self.assertEqual(latest["scope"]["attemptRows"], 4)
            latest_m1 = next(x for x in latest["combinations"] if x["model"] == "m1")
            self.assertEqual(latest_m1["tests_unknown"], 1)
            self.assertEqual(latest_m1["tests_passed"], 0)

            connection.execute("DELETE FROM events WHERE kind IN ('technical_result','briefing')")
            connection.commit()
            empty = feedback.rebuild(source, "w", target)
            self.assertEqual(empty["combinations"], [])
            with duckdb.connect(str(target)) as rebuilt:
                self.assertEqual(rebuilt.execute("SELECT count(*) FROM myharness_worker_attempts").fetchone()[0], 0)
            self.assertEqual(feedback.rebuild(source, "other")["scope"]["attemptRows"], 0)
            with self.assertRaisesRegex(ValueError, "differ"):
                feedback.rebuild(source, "w", source)

    def test_legacy_source_reports_unknown_without_inventing_configuration(self):
        with TemporaryDirectory(prefix="myharness-legacy-analytics-") as root:
            source = Path(root) / "source.sqlite"
            with sqlite3.connect(source) as connection:
                connection.executescript("""
                    CREATE TABLE events (id INTEGER PRIMARY KEY,workspace_id TEXT,room_id TEXT,
                      kind TEXT,created_at INTEGER,payload_json TEXT);
                    CREATE TABLE worker_attempts (workspace_id TEXT,room_id TEXT,role_id TEXT,node_id TEXT,
                      turn_id TEXT,started_at INTEGER,outcome TEXT,duration_ms INTEGER,
                      test_json TEXT,merge_conflict INTEGER,rework_of TEXT);
                    INSERT INTO worker_attempts VALUES ('w','r','role','n','t',1,'completed',1,NULL,0,NULL);
                """)
            report = feedback.rebuild(source, "w")
            self.assertEqual(report["scope"]["attemptRows"], 0)
            self.assertEqual(report["scope"]["rowsWithoutWorkSource"], 1)
            self.assertEqual(report["combinations"], [])


if __name__ == "__main__":
    unittest.main()

