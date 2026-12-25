import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from pier.agents.installed.base import BaseInstalledAgent

from pier_pi_agent import PiCodingAgent, collect_pi_session_metrics


class PiProfileTest(unittest.IsolatedAsyncioTestCase):
    async def uploaded(self, agent):
        files = {}

        async def capture(source, destination):
            if destination.endswith(".json"):
                files[destination] = json.loads(source.read_text())

        env = AsyncMock(default_user=None)
        env.upload_file.side_effect = capture
        with (patch.object(BaseInstalledAgent, "setup", new_callable=AsyncMock),
              patch.object(agent, "exec_as_root", new_callable=AsyncMock),
              patch.object(agent, "exec_as_agent", new_callable=AsyncMock)):
            await agent.setup(env)
        return files

    async def test_compaction_is_opt_in_scoped_and_reserves_output_space(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "auth.json").write_text("{}")
            package = root / "fabric.tgz"
            package.write_bytes(b"fixture")
            args = dict(logs_dir=root, pi_agent_dir=directory, model_name="test/long")
            with self.assertRaisesRegex(ValueError, "fabric-local"):
                PiCodingAgent(**args, fabric_compact_at=128000)
            args["fabric_package_path"] = str(package)
            settings = root / "settings.json"
            settings.write_text('{"defaultThinkingLevel":"low"}')
            self.assertEqual(await self.uploaded(PiCodingAgent(**args)), {})
            with self.assertRaisesRegex(ValueError, "Unknown context window"):
                PiCodingAgent(**args, fabric_compact_at=128000)
            profile = root / "models.json"
            for window in (272000, 310000, 512000):
                model = {"id": "long", "contextWindow": window}
                profile.write_text(json.dumps({"providers": {"test": {"models": [model]}}}))
                if window < 512000:
                    with self.assertRaisesRegex(ValueError, "context window"):
                        PiCodingAgent(**args, fabric_compact_at=300000)
                else:
                    agent = PiCodingAgent(**args, fabric_compact_at="300000")
                    files = await self.uploaded(agent)
                    self.assertEqual(files["/tmp/pi-agent/fabric.json"], {
                        "compaction": {"tokenThresholds": {"test/long": 300000}},
                    })
                    self.assertEqual(files["/tmp/pi-agent/settings.json"], {
                        "defaultThinkingLevel": "low",
                        "compaction": {"modelOverrides": {"test/long": {"reserveTokens": 212000}}},
                    })
            args["model_name"] = "openai-codex/gpt-5.6-sol"
            for value in (999, -1, 128000.5, True, "bad", 300000):
                with self.assertRaises(ValueError):
                    PiCodingAgent(**args, fabric_compact_at=value)
            agent = PiCodingAgent(**args, fabric_compact_at=128000)
            files = await self.uploaded(agent)
            self.assertEqual(files["/tmp/pi-agent/fabric.json"]["compaction"]["tokenThresholds"],
                             {"openai-codex/gpt-5.6-sol": 128000})
            self.assertEqual(json.loads(settings.read_text()), {"defaultThinkingLevel": "low"})
            self.assertFalse((root / "fabric.json").exists())


class PiSessionMetricsTest(unittest.TestCase):
    def test_next_request_is_measured_in_the_same_session_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            request = {"message": {"role": "assistant", "usage": {"input": 5, "cacheRead": 40}}}
            event = {"type": "compaction", "tokensBefore": 300500}
            (root / "a.jsonl").write_text("\n".join(map(json.dumps, [event, request, event])))
            (root / "b.jsonl").write_text(json.dumps(request))
            self.assertEqual(collect_pi_session_metrics(root)["compaction_events"], [
                {"tokens_before": 300500, "next_input_tokens": 45},
                {"tokens_before": 300500, "next_input_tokens": None},
            ])

    def test_compaction_uses_the_successful_retry_not_failed_usage(self):
        event = {"type": "compaction", "tokensBefore": 140505}
        error = {"message": {"role": "assistant", "stopReason": "error", "usage": {"input": 0}}}
        retry = {"message": {"role": "assistant", "stopReason": "stop",
                             "usage": {"input": 500, "cacheRead": 1400, "cacheWrite": 100}}}
        aborted = {"message": {"role": "assistant", "stopReason": "aborted", "usage": {"input": 10}}}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            rows = [event, error, retry, event, aborted]
            (root / "retry.jsonl").write_text("\n".join(map(json.dumps, rows)))
            metrics = collect_pi_session_metrics(root)
        self.assertEqual(metrics["compaction_events"], [
            {"tokens_before": 140505, "next_input_tokens": 2000},
            {"tokens_before": 140505, "next_input_tokens": None},
        ])
        self.assertEqual(metrics["input_tokens"], 2010)

    def test_reads_distinguish_exact_repeats_partial_overlap_and_edits(self):
        def call(name, **args):
            return {"type": "toolCall", "name": name, "arguments": args}

        messages = [
            {"role": "assistant", "content": [call("read", path="a", limit=10)]},
            {"role": "toolResult", "toolName": "fabric_exec", "details": {"trace": {
                "operations": [
                    {"ref": "pi.read", "args": {"path": "a", "offset": 1, "limit": 10}},
                    {"ref": "pi.read", "args": {"path": "a", "offset": 11, "limit": 10}},
                    {"ref": "pi.read", "args": {"path": "a", "offset": 8, "limit": 8}},
                    {"ref": "pi.edit", "args": {"path": "a"}},
                    {"ref": "pi.read", "args": {"path": "a", "limit": 10}},
                ]}}},
            {"role": "assistant", "content": [call("read", path="b"), call("read", path="b"),
                call("read", path="b", offset=4), call("read"), call("read")]},
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "session.jsonl").write_text("\n".join(json.dumps({"message": m}) for m in messages))
            metrics = collect_pi_session_metrics(root)
        self.assertEqual(metrics["repeated_reads"], 2)
        self.assertEqual(metrics["overlapping_reads"], 2)
        self.assertEqual(metrics["bounded_reads"] + metrics["whole_file_reads"], 10)

    def test_collects_pareto_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            session = Path(directory) / "session.jsonl"
            records = [
                {
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "usage": {
                            "input": 100,
                            "cacheWrite": 5,
                            "cacheRead": 200,
                            "output": 20,
                            "totalTokens": 325,
                            "cost": {"total": 0.25},
                        },
                        "content": [
                            {
                                "type": "toolCall",
                                "name": "read",
                                "arguments": {"path": "README.md"},
                            }
                        ],
                    },
                },
                {
                    "type": "message",
                    "message": {
                        "role": "toolResult",
                        "toolName": "fabric_exec",
                        "content": [{"type": "text", "text": "x" * 50_001}],
                        "details": {
                            "trace": {
                                "outcome": "failed",
                                "operations": [
                                    {
                                        "ref": "pi.read",
                                        "args": {
                                            "path": "src/a.ts",
                                            "offset": 10,
                                            "limit": 20,
                                        },
                                    },
                                    {
                                        "ref": "pi.edit",
                                        "args": {"path": "src/a.ts"},
                                    },
                                    {
                                        "ref": "pi.edit",
                                        "args": {"path": "src/a.ts"},
                                    },
                                ]
                            }
                        },
                    },
                },
                {"type": "compaction", "tokensBefore": 305, "summary": "do not export"},
                {"type": "compaction"},
            ]
            session.write_text("".join(json.dumps(row) + "\n" for row in records))

            metrics = collect_pi_session_metrics(Path(directory))

        self.assertEqual(metrics["input_tokens"], 305)
        self.assertEqual(metrics["fresh_input_tokens"], 105)
        self.assertEqual(metrics["cache_tokens"], 200)
        self.assertEqual(metrics["output_tokens"], 20)
        self.assertEqual(metrics["combined_total_tokens"], 325)
        self.assertEqual(metrics["peak_context_tokens"], 305)
        self.assertEqual(metrics["outer_tool_calls"], 1)
        self.assertEqual(metrics["outer_calls_by_name"], {"read": 1})
        self.assertEqual(metrics["nested_tool_calls"], 3)
        self.assertEqual(metrics["nested_calls_by_ref"], {
            "pi.edit": 2,
            "pi.read": 1,
        })
        self.assertEqual(metrics["fabric_failures"], 1)
        self.assertEqual(metrics["same_file_extra_edits"], 1)
        self.assertEqual(metrics["model_visible_result_chars"], 50_001)
        self.assertEqual(metrics["max_result_chars"], 50_001)
        self.assertEqual(metrics["whole_file_reads"], 1)
        self.assertEqual(metrics["bounded_reads"], 1)
        self.assertEqual(metrics["results_over_50kb"], 1)
        self.assertEqual(metrics["summarization_count"], 2)
        self.assertEqual(metrics["compaction_events"], [
            {"tokens_before": 305, "next_input_tokens": None},
            {"tokens_before": None, "next_input_tokens": None},
        ])
        self.assertNotIn("do not export", json.dumps(metrics))


if __name__ == "__main__":
    unittest.main()
