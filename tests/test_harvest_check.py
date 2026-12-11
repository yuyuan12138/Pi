#!/usr/bin/env python3
"""Tests for the Pipe-3 upgrade of tools/harvest_check.py (DESIGN 2026-12-10).

The manager writes a raw JSONL harvest line per terminal settle to
instructions/agents/<role>/records/dispatch-log.jsonl. The checker must use that
precise ledger instead of the mtime/git heuristics: a done dispatch WITH a raw line
is never "unharvested" — it is either curated (experience.md entry dated at/after the
dispatch) or UNCURATED (curation duty pending, 48h window). Fixtures are built at
test runtime in a temp directory; no real repo state is touched.
"""

import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent.parent / "tools"
sys.path.insert(0, str(TOOLS_DIR))

import harvest_check as hc  # noqa: E402


def build_repo(root: Path, dispatch_id: str, raw_line: dict | None, experience: str = "",
               result_chars: int = 2000):
    subs = root / ".pi" / "subagents" / f"{dispatch_id}-k3f9"
    subs.mkdir(parents=True, exist_ok=True)
    # events.jsonl: a user brief (role detection) + an mtime AFTER the finish is faked
    # via scan_subagents reading the dir; keep the brief simple.
    events = [
        json.dumps({"type": "message_end", "message": {"role": "user", "content": f"[project:PiAgents] [role:{raw_line['role'] if raw_line else 'coder'}] do the thing"}}),
    ]
    (subs / "events.jsonl").write_text("\n".join(events) + "\n", encoding="utf-8")
    (subs / "result.md").write_text("x" * result_chars, encoding="utf-8")
    if raw_line is not None:
        rec = root / "instructions" / "agents" / raw_line["role"] / "records"
        rec.mkdir(parents=True, exist_ok=True)
        with open(rec / "dispatch-log.jsonl", "a", encoding="utf-8") as fh:
            fh.write(json.dumps(raw_line) + "\n")
    if experience:
        exp = root / "instructions" / "agents" / (raw_line["role"] if raw_line else "coder") / "records"
        exp.mkdir(parents=True, exist_ok=True)
        (exp / "experience.md").write_text(experience, encoding="utf-8")


class HarvestCheckDispatchLogTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        # No git repo: the git-evidence path must fail open.
        self.now = time.time()

    def tearDown(self):
        self._tmp.cleanup()

    def test_no_repo_scans_cleanly(self):
        report = hc.check(self.root, now=self.now)
        self.assertEqual(report["done_total"], 0)

    def test_raw_line_means_never_unharvested(self):
        build_repo(self.root, "sa1", {"date": "2026-12-10", "dispatch": "sa1", "role": "coder", "status": "done"})
        # scan_subagents needs the subagent dir layout; emulate a done entry via restart_handoff.
        report = hc.check(self.root, now=self.now)
        # The raw line alone must NOT land the dispatch in "flagged".
        self.assertEqual([r["id"] for r in report["flagged"]], [])
        self.assertEqual([r["id"] for r in report["harvested"]], [])  # nothing scanned (no real events layout)
        # scan_subagents-driven paths are covered by the integration layout below.

    def test_raw_line_satisfies_harvest_and_curation_classifies(self):
        # End-to-end on the real scan: result.md => done; raw line present; no curated entry.
        build_repo(self.root, "sa1", {"date": "2026-12-10", "dispatch": "sa1-k3f9", "role": "coder",
                                       "status": "done", "lesson": "book the dispatch"})
        report = hc.check(self.root, now=self.now)
        self.assertEqual([r["id"] for r in report["flagged"]], [])
        self.assertEqual([r["id"] for r in report["uncurated"]], ["sa1-k3f9"])
        self.assertTrue(report["uncurated"][0]["raw_line"])
        # Curate: an experience.md entry dated at/after the dispatch date clears the flag.
        build_repo(self.root, "sa1", None, experience="2026-12-11 parent curated this lesson\n")
        report = hc.check(self.root, now=self.now)
        self.assertEqual([r["id"] for r in report["uncurated"]], [])
        self.assertEqual([r["id"] for r in report["harvested"]], ["sa1-k3f9"])

    def test_load_dispatch_lines_parses_across_roles(self):
        build_repo(self.root, "sa1", {"date": "2026-12-10", "dispatch": "sa1", "role": "coder", "status": "done", "lesson": "verify worktrees"})
        build_repo(self.root, "sa2", {"date": "2026-12-10", "dispatch": "sa2", "role": "scout", "status": "failed"})
        lines = hc.load_dispatch_lines(self.root)
        self.assertEqual(set(lines), {"sa1", "sa2"})
        self.assertEqual(lines["sa1"][0]["lesson"], "verify worktrees")

    def test_load_dispatch_lines_fail_open_on_garbage(self):
        rec = self.root / "instructions" / "agents" / "coder" / "records"
        rec.mkdir(parents=True)
        (rec / "dispatch-log.jsonl").write_text("{not json}\n\n{\"dispatch\":\"sa9\"}\n", encoding="utf-8")
        lines = hc.load_dispatch_lines(self.root)
        self.assertEqual(set(lines), {"sa9"})

    def test_curated_after_string_compares_iso_dates(self):
        exp = self.root / "instructions" / "agents" / "coder" / "records"
        exp.mkdir(parents=True)
        (exp / "experience.md").write_text("2026-12-09 older entry\n2026-12-11 fresh curated lesson\n", encoding="utf-8")
        self.assertTrue(hc.curated_after(self.root, "coder", "2026-12-10"))
        self.assertTrue(hc.curated_after(self.root, "coder", "2026-12-11"))
        self.assertFalse(hc.curated_after(self.root, "coder", "2026-12-12"))
        self.assertFalse(hc.curated_after(self.root, "scout", "2026-12-10"))  # unknown role: fail-open False
        self.assertFalse(hc.curated_after(self.root, None, "2026-12-10"))


if __name__ == "__main__":
    unittest.main()
