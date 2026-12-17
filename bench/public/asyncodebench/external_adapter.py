"""Run a coding command on the host while the upstream harness stays in charge.

Config: {"command": [argv...], "timeout_seconds": 1800}. The command gets the
prompt on stdin and a git copy of the assigned worktree as cwd. It must print
JSON lines containing at least one `usage` object, as `codex exec --json`
(turn.completed) and `claude -p --output-format stream-json` (result) do.
"""

import json
import os
import shlex
import signal
import subprocess
import tempfile
import threading
from pathlib import Path

from agents import AgentAdapter, AgentRunResponse

GIT_ENV = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
CONFIG_LOCK = threading.Lock()
IDENTITY = ["-c", "user.name=external-worker", "-c", "user.email=worker@example.com"]


def parse_usage(stdout):
    """Sum usage over final rows. Per-message rows would count tokens twice."""
    rows = []
    for line in stdout.splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    final = [r for r in rows if r.get("type") in ("turn.completed", "result")
             and isinstance(r.get("usage"), dict)]
    if not final:
        raise RuntimeError("command printed no turn.completed/result row with usage")
    # Claude reports cache tokens apart from input_tokens; Codex includes them.
    prompt = sum(r["usage"]["input_tokens"] + sum(r["usage"].get(k) or 0 for k in (
        "cache_read_input_tokens", "cache_creation_input_tokens")) for r in final)
    items = sum(r.get("type") == "item.completed" for r in rows)
    return {
        "prompt_tokens": prompt,
        "completion_tokens": sum(r["usage"]["output_tokens"] for r in final),
        "cost": sum(r.get("total_cost_usd") or 0 for r in final),
        # Claude counts turns, Codex only items. Neither equals upstream's
        # model-response count, and the official cap of 100 is not enforced.
        "iterations": sum(r.get("num_turns") or 0 for r in final) or items or 1,
    }


class ExternalCommandAdapter(AgentAdapter):
    name = "external-command"

    def execute(self, request):
        # Returned, not raised: upstream records response.error but loses exceptions.
        try:
            return self._execute(request)
        except Exception as exc:
            return AgentRunResponse(error=f"{type(exc).__name__}: {exc}")

    def _execute(self, request):
        def remote(command):
            result = request.workspace.execute_command(
                f"cd {shlex.quote(request.workspace_path)} && {command}", timeout=120)
            if result.exit_code != 0:
                raise RuntimeError(f"{command}: {result.stderr or result.stdout}")

        def transfer(method, source, target):
            result = method(source, target)
            if not result.success:
                raise RuntimeError(f"copy {source} failed: {result.error}")

        if not request.writable_paths:
            raise ValueError("assignment has no writable paths")
        # The official single protocol does not check paths, so only the command's own filter applies there.
        scope = ["."] if request.protocol == "single" else list(request.writable_paths)
        base = f"/tmp/external-{request.agent_id}-{request.round_num}"
        with tempfile.TemporaryDirectory(prefix="asyncodebench-") as tmp:
            # Resolve: macOS temp paths are symlinks and sandboxes compare real paths.
            tmp = Path(tmp).resolve()
            repo = tmp / "repo"
            repo.mkdir()

            def git(*args):
                return subprocess.run(["git", *IDENTITY, *args], cwd=repo, env=GIT_ENV,
                                      check=True, capture_output=True).stdout

            remote(f"git ls-files -z | tar --null -T - -cf {base}.tar")
            transfer(request.workspace.file_download, f"{base}.tar", tmp / "repo.tar")
            subprocess.run(["tar", "-xf", tmp / "repo.tar", "-C", repo], check=True)
            git("init", "-q")
            git("add", "-Af")
            git("commit", "-qm", "base")
            start = git("rev-parse", "HEAD").decode().strip()

            stdout, stderr, code = self._run(
                repo, request.instruction.replace(request.workspace_path, str(repo)))
            log = Path(request.output_dir) / f"external_{request.agent_id}_r{request.round_num}"
            log.with_suffix(".stdout").write_text(stdout, encoding="utf-8")
            log.with_suffix(".stderr").write_text(stderr, encoding="utf-8")
            if code != 0:
                raise RuntimeError(f"command ended with {code}: {stderr[-2000:]}")
            usage = parse_usage(stdout)

            # Diff against the start commit, so local commits by the command count too.
            git("add", "-A")
            changed = git("diff", "--name-only", "--no-renames", start).decode().splitlines()
            patch = git("diff", "--binary", "--no-renames", start, "--", *scope)
            copied = git("diff", "--name-only", "--no-renames", start, "--",
                         *scope).decode().splitlines()
            if patch:
                (tmp / "patch").write_bytes(patch)
                transfer(request.workspace.file_upload, tmp / "patch", f"{base}.patch")
                # Upstream's merge commit needs an identity and relies on the agent having
                # set one. Worktrees share the config file, so writes must not overlap.
                with CONFIG_LOCK:
                    remote("git config user.name 'AsynCodeBench Bootstrap' && "
                           "git config user.email asyncodebench@example.com")
                remote(f"git apply --index {base}.patch && git commit -qm 'External worker result'")
        return AgentRunResponse(
            **usage,
            # Upstream rejects a whole artifact over these; here they are dropped
            # before it can see them, so keep the evidence.
            metadata={"copied": copied, "dropped_out_of_scope": sorted(set(changed) - set(copied))},
        )

    def _run(self, cwd, prompt):
        process = subprocess.Popen(
            self.config["command"], cwd=cwd, text=True, start_new_session=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            stdout, stderr = process.communicate(
                prompt, timeout=self.config.get("timeout_seconds", 3600))
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            return *process.communicate(), "timeout"
        return stdout, stderr, process.returncode


if __name__ == "__main__":
    codex = ('{"type":"item.completed"}\nnoise\n{"type":"turn.completed","usage":'
             '{"input_tokens":10,"cached_input_tokens":3,"output_tokens":2}}')
    claude = ('{"type":"assistant","message":{"usage":{"input_tokens":9}}}\n'
              '{"type":"result","num_turns":4,"total_cost_usd":0.5,"usage":{"input_tokens":6,'
              '"cache_read_input_tokens":3,"cache_creation_input_tokens":1,"output_tokens":2}}')
    assert parse_usage(codex) == {"prompt_tokens": 10, "completion_tokens": 2, "cost": 0, "iterations": 1}
    assert parse_usage(claude) == {"prompt_tokens": 10, "completion_tokens": 2, "cost": 0.5, "iterations": 4}
    try:
        parse_usage("{}")
    except RuntimeError:
        print("usage parser ok")
    else:
        raise SystemExit("missing usage accepted")
