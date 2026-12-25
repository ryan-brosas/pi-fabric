from __future__ import annotations

import hashlib
import json
import os
import shlex
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from pier.agents.installed.base import BaseInstalledAgent, with_prompt_template
from pier.environments.base import BaseEnvironment
from pier.models.agent.context import AgentContext
from pier.models.agent.install import AgentInstallSpec, InstallStep
from pier.models.agent.network import NetworkAllowlist

from read_ranges import ReadRanges


class PiCodingAgent(BaseInstalledAgent):
    """Pier adapter for paired Pi core and local pi-fabric DeepSWE trials."""

    SUPPORTS_ATIF = False

    def __init__(
        self,
        *args: Any,
        pi_agent_dir: str | None = None,
        fabric_package_path: str | None = None,
        thinking_level: str = "low",
        pi_version: str = "1.11.0",
        fabric_compact_at: int | str | None = None,
        **kwargs: Any,
    ) -> None:
        self._pi_agent_dir = Path(pi_agent_dir or os.environ["PIER_PI_AGENT_DIR"]).resolve()
        self._fabric_package_path = (
            Path(fabric_package_path).resolve() if fabric_package_path else None
        )
        self._thinking_level = thinking_level
        self._pi_version = pi_version
        self._fabric_sha256 = None
        self._session_logs_dir: Path | None = None
        if not (self._pi_agent_dir / "auth.json").is_file():
            raise ValueError(f"Pi auth.json not found under {self._pi_agent_dir}")
        if self._fabric_package_path and not self._fabric_package_path.is_file():
            raise ValueError(
                f"pi-fabric package not found: {self._fabric_package_path}"
            )
        if self._fabric_package_path:
            with self._fabric_package_path.open("rb") as package:
                self._fabric_sha256 = hashlib.file_digest(package, "sha256").hexdigest()
        super().__init__(*args, version=pi_version, **kwargs)
        self._profile_overrides: dict[str, dict[str, Any]] = {}
        self._fabric_compact_at = None
        if fabric_compact_at is not None:
            if not self._fabric_package_path:
                raise ValueError("fabric_compact_at requires fabric-local")
            if (self._pi_agent_dir / "fabric.json").exists():
                raise ValueError("Refusing to replace an existing fabric.json")
            if not str(fabric_compact_at).isdecimal():
                raise ValueError("fabric_compact_at must be an integer")
            threshold = int(fabric_compact_at)
            window = self._context_window()
            if not 1000 <= threshold <= min(100_000_000, window - 16_384):
                raise ValueError(
                    f"Invalid fabric_compact_at={threshold} for {self.model_name}: "
                    f"context window {window}, Pi reserve 16384"
                )
            settings_path = self._pi_agent_dir / "settings.json"
            settings = json.loads(settings_path.read_text()) if settings_path.exists() else {}
            if "compaction" in settings:
                raise ValueError("Refusing to replace existing Pi compaction settings")
            self._fabric_compact_at = threshold
            # Pi checks before a model request. Fabric also checks at agent_settled.
            settings["compaction"] = {"modelOverrides": {
                self.model_name: {"reserveTokens": window - threshold},
            }}
            self._profile_overrides = {
                "settings.json": settings,
                "fabric.json": {"compaction": {"tokenThresholds": {self.model_name: threshold}}},
            }

    def _context_window(self) -> int:
        profile = self._pi_agent_dir / "models.json"
        provider, _, model_id = (self.model_name or "").partition("/")
        providers = json.loads(profile.read_text()).get("providers", {}) if profile.exists() else {}
        if (provider not in providers and self._pi_version == "1.11.0"
                and self.model_name == "openai-codex/gpt-5.6-sol"):
            return 272_000
        for model in providers.get(provider, {}).get("models", []):
            if model.get("id") == model_id and type(model.get("contextWindow")) is int:
                return model["contextWindow"]
        raise ValueError(f"Unknown context window for {self.model_name}")

    @staticmethod
    def name() -> str:
        return "pi"

    def get_version_command(self) -> str | None:
        return "pi --version"

    def network_allowlist(self) -> NetworkAllowlist:
        return NetworkAllowlist(
            domains=[
                "api.openai.com",
                "auth.openai.com",
                "chatgpt.com",
            ]
        )

    def install_spec(self) -> AgentInstallSpec:
        package = f"@earendil-works/pi-coding-agent@{self._pi_version}"
        return AgentInstallSpec(
            agent_name=self.name(),
            version=self._pi_version,
            steps=[
                InstallStep(
                    user="root",
                    run=(
                        "set -euo pipefail; "
                        "if ! command -v npm >/dev/null; then "
                        "  echo 'Pi requires Node.js and npm' >&2; exit 1; "
                        "fi; "
                        "if ! command -v rg >/dev/null; then "
                        "  if command -v apt-get >/dev/null; then "
                        "    apt-get update && apt-get install -y ripgrep; "
                        "  elif command -v apk >/dev/null; then apk add --no-cache ripgrep; "
                        "  elif command -v yum >/dev/null; then yum install -y ripgrep; "
                        "  else echo 'Pi requires ripgrep' >&2; exit 1; fi; "
                        "fi; "
                        f"npm install -g --ignore-scripts {shlex.quote(package)}; "
                        "pi --version"
                    ),
                )
            ],
            verification_command="pi --version",
        )

    async def setup(self, environment: BaseEnvironment) -> None:
        await super().setup(environment)
        await environment.upload_dir(self._pi_agent_dir, "/tmp/pi-agent")
        if self._profile_overrides:
            with TemporaryDirectory() as directory:
                for name, data in self._profile_overrides.items():
                    config = Path(directory) / name
                    config.write_text(json.dumps(data))
                    await environment.upload_file(config, f"/tmp/pi-agent/{name}")
        ownership = ""
        if environment.default_user is not None:
            user = shlex.quote(str(environment.default_user))
            ownership = f"chown -R {user} /tmp/pi-agent; "
        await self.exec_as_root(
            environment,
            command=(
                ownership
                + "chmod 700 /tmp/pi-agent; "
                + "find /tmp/pi-agent -type f -exec chmod 600 {} +"
            ),
        )
        await self.exec_as_agent(
            environment,
            command=(
                "git -C /app config user.name 'Pi Agent'; "
                "git -C /app config user.email 'pi-agent@localhost'"
            ),
        )
        if self._fabric_package_path:
            await environment.upload_file(
                self._fabric_package_path, "/tmp/pi-fabric.tgz"
            )
            await self.exec_as_root(
                environment,
                command=(
                    "set -eu; "
                    f'test "$(pi --version)" = {shlex.quote(self._pi_version)}; '
                    "node -e 'if (+process.versions.node.split(\".\")[0] < 24) process.exit(1)'; "
                    f"echo '{self._fabric_sha256}  /tmp/pi-fabric.tgz' | sha256sum -c -; "
                    "npm install -g --ignore-scripts /tmp/pi-fabric.tgz; "
                    'tar -xOf /tmp/pi-fabric.tgz package/dist/index.js | '
                    'cmp - "$(npm root -g)/pi-fabric/dist/index.js"'
                ),
            )

    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        if not self.model_name:
            raise ValueError("Pi agent requires model_name")
        remote_session_dir = "/tmp/pi-session"
        local_session_dir = self.logs_dir / "pi-session"
        self._session_logs_dir = local_session_dir
        extension_flags = ""
        if self._fabric_package_path:
            extension_flags = '-e "$(npm root -g)/pi-fabric"'
        else:
            extension_flags = "--no-skills --no-extensions"
        command = " ".join(
            [
                "set -eo pipefail; mkdir -p /tmp/pi-session /logs/agent;",
                "PI_CODING_AGENT_DIR=/tmp/pi-agent",
                "pi --print",
                f"--thinking {shlex.quote(self._thinking_level)}",
                f"--model {shlex.quote(self.model_name)}",
                f"--session-dir {remote_session_dir}",
                "--no-prompt-templates --no-context-files --no-themes",
                extension_flags,
                shlex.quote(instruction),
                "2>&1 </dev/null | tee /logs/agent/pi.txt",
            ]
        )
        try:
            await self.exec_as_agent(
                environment,
                command=command,
                env=self.build_process_env(
                    {"PI_CODING_AGENT_DIR": "/tmp/pi-agent"}
                ),
                cwd="/app",
            )
        finally:
            try:
                await environment.download_dir(
                    remote_session_dir, local_session_dir
                )
            except Exception as exc:
                self.logger.warning("Failed to download Pi session: %s", exc)

    def populate_context_post_run(self, context: AgentContext) -> None:
        if not self._session_logs_dir or not self._session_logs_dir.exists():
            return
        metrics = collect_pi_session_metrics(self._session_logs_dir)
        context.n_input_tokens = metrics["input_tokens"]
        context.n_cache_tokens = metrics["cache_tokens"]
        context.n_output_tokens = metrics["output_tokens"]
        context.cost_usd = metrics["cost_usd"]
        context.peak_context_tokens = metrics["peak_context_tokens"]
        context.summarization_count = metrics["summarization_count"]
        context.n_agent_steps = metrics["assistant_turns"]
        context.metadata = {
            "combined_total_tokens": metrics["combined_total_tokens"],
            "fresh_input_tokens": metrics["fresh_input_tokens"],
            "outer_tool_calls": metrics["outer_tool_calls"],
            "outer_calls_by_name": metrics["outer_calls_by_name"],
            "nested_tool_calls": metrics["nested_tool_calls"],
            "nested_calls_by_ref": metrics["nested_calls_by_ref"],
            "fabric_failures": metrics["fabric_failures"],
            "same_file_extra_edits": metrics["same_file_extra_edits"],
            "model_visible_result_chars": metrics["model_visible_result_chars"],
            "max_result_chars": metrics["max_result_chars"],
            "whole_file_reads": metrics["whole_file_reads"],
            "bounded_reads": metrics["bounded_reads"],
            "results_over_50kb": metrics["results_over_50kb"],
            "repeated_reads": metrics["repeated_reads"],
            "overlapping_reads": metrics["overlapping_reads"],
            "pi_version": self._pi_version,
            "pi_model": self.model_name,
            "pi_thinking": self._thinking_level,
            "fabric_compact_at": self._fabric_compact_at,
            "compaction_events": metrics["compaction_events"],
            "fabric_sha256": self._fabric_sha256,
            "fabric_enabled": self._fabric_package_path is not None,
        }


def collect_pi_session_metrics(session_dir: Path) -> dict[str, Any]:
    input_tokens = 0
    fresh_input_tokens = 0
    cache_tokens = 0
    output_tokens = 0
    combined_total_tokens = 0
    cost_usd = 0.0
    peak_context_tokens = 0
    assistant_turns = 0
    outer_tool_calls = 0
    outer_calls_by_name: dict[str, int] = {}
    nested_tool_calls = 0
    fabric_failures = 0
    same_file_extra_edits = 0
    model_visible_result_chars = 0
    max_result_chars = 0
    compaction_events: list[dict[str, int | None]] = []
    whole_file_reads = 0
    bounded_reads = 0
    results_over_50kb = 0
    nested_calls_by_ref: dict[str, int] = {}
    ranges = ReadRanges()

    for session_path in sorted(session_dir.rglob("*.jsonl")):
        pending = None
        for raw_line in session_path.read_text(errors="replace").splitlines():
            try:
                record = json.loads(raw_line)
            except json.JSONDecodeError:
                continue
            if record.get("type") == "compaction":
                before = record.get("tokensBefore")
                pending = {"tokens_before": before if type(before) is int else None,
                           "next_input_tokens": None}
                compaction_events.append(pending)
            message = record.get("message")
            if not isinstance(message, dict):
                continue
            role = message.get("role")
            if role == "assistant":
                assistant_turns += 1
                usage = message.get("usage") or {}
                fresh = int(usage.get("input") or 0) + int(
                    usage.get("cacheWrite") or 0
                )
                cached = int(usage.get("cacheRead") or 0)
                output = int(usage.get("output") or 0)
                if pending is not None and message.get("stopReason") not in ("error", "aborted"):
                    if "input" in usage and fresh + cached > 0:
                        pending["next_input_tokens"] = fresh + cached
                    pending = None
                input_tokens += fresh + cached
                fresh_input_tokens += fresh
                cache_tokens += cached
                output_tokens += output
                combined_total_tokens += int(usage.get("totalTokens") or 0)
                cost_usd += float((usage.get("cost") or {}).get("total") or 0)
                peak_context_tokens = max(
                    peak_context_tokens, fresh + cached
                )
                for item in message.get("content") or []:
                    if not isinstance(item, dict) or item.get("type") != "toolCall":
                        continue
                    outer_tool_calls += 1
                    name = str(item.get("name") or "unknown")
                    outer_calls_by_name[name] = outer_calls_by_name.get(name, 0) + 1
                    args = item.get("arguments") or {}
                    ranges.observe(name, args)
                    if name == "read":
                        if "offset" in args or "limit" in args:
                            bounded_reads += 1
                        else:
                            whole_file_reads += 1
            elif role == "toolResult":
                text = "".join(
                    item.get("text", "")
                    for item in message.get("content") or []
                    if isinstance(item, dict)
                )
                text_chars = len(text)
                model_visible_result_chars += text_chars
                max_result_chars = max(max_result_chars, text_chars)
                if text_chars > 50_000:
                    results_over_50kb += 1
                details = message.get("details") or {}
                trace = details.get("trace") or {}
                if message.get("toolName") == "fabric_exec" and (
                    message.get("isError") is True
                    or trace.get("outcome") not in (None, "succeeded")
                ):
                    fabric_failures += 1
                edit_paths: dict[str, int] = {}
                for operation in trace.get("operations") or []:
                    if not isinstance(operation, dict):
                        continue
                    nested_tool_calls += 1
                    ref = str(operation.get("ref") or "unknown")
                    nested_calls_by_ref[ref] = nested_calls_by_ref.get(ref, 0) + 1
                    args = operation.get("args") or {}
                    ranges.observe(ref, args)
                    if ref == "pi.edit" and isinstance(args.get("path"), str):
                        path = args["path"]
                        edit_paths[path] = edit_paths.get(path, 0) + 1
                    if ref == "pi.read":
                        if "offset" in args or "limit" in args:
                            bounded_reads += 1
                        else:
                            whole_file_reads += 1
                same_file_extra_edits += sum(
                    max(0, count - 1) for count in edit_paths.values()
                )

    return {
        "input_tokens": input_tokens,
        "fresh_input_tokens": fresh_input_tokens,
        "cache_tokens": cache_tokens,
        "output_tokens": output_tokens,
        "combined_total_tokens": combined_total_tokens,
        "cost_usd": round(cost_usd, 6),
        "peak_context_tokens": peak_context_tokens,
        "assistant_turns": assistant_turns,
        "outer_tool_calls": outer_tool_calls,
        "outer_calls_by_name": dict(sorted(outer_calls_by_name.items())),
        "nested_tool_calls": nested_tool_calls,
        "nested_calls_by_ref": dict(sorted(nested_calls_by_ref.items())),
        "fabric_failures": fabric_failures,
        "same_file_extra_edits": same_file_extra_edits,
        "model_visible_result_chars": model_visible_result_chars,
        "max_result_chars": max_result_chars,
        "summarization_count": len(compaction_events),
        "compaction_events": compaction_events,
        "whole_file_reads": whole_file_reads,
        "bounded_reads": bounded_reads,
        "repeated_reads": ranges.repeated,
        "overlapping_reads": ranges.overlapping,
        "results_over_50kb": results_over_50kb,
    }
