"""LoopsBench agent: Codex runs on the host with a subscription login and works
inside the task container through `docker exec`. The built-in adapter needs an
API key, which this project does not create.

Required env: BENCH_CODEX_DIR (login dir), BENCH_CODEX_MODEL.
"""
import json, os, shutil, signal, subprocess, tempfile
from pathlib import Path

from loopsbench.agents.base_agent import AgentResult, BaseAgent

PREFIX = """You are working on a software task whose files live inside the Docker container `{name}` at /workspace.
You have no local copy. Read, edit, build and test only through `docker exec` on that container, for example:
  docker exec -w /workspace {name} bash -lc '<command>'
  docker exec -i -w /workspace {name} bash -lc 'cat > path/file' < local_file
Rules: use only the container `{name}`; do not touch any other container, image or volume; do not read
files on this machine outside the current directory; do not use the internet to look up the original
project's source code, tests or solutions. Work until the task is complete.

Task:
"""


class HostCodexAgent(BaseAgent):
    @staticmethod
    def name() -> str:
        return "host-codex"

    def perform_task(self, instruction, session, logging_dir=None, timeout_sec=None):
        home, model = os.environ["BENCH_CODEX_DIR"], os.environ["BENCH_CODEX_MODEL"]
        name = session._container.name
        work = Path(tempfile.mkdtemp(prefix="lb-codex-"))
        (work / "dockercfg").mkdir()
        user = Path.home()
        fs = {":minimal": "read", ":workspace_roots": "write", "/opt/homebrew/Caskroom/codex": "read",
              "/opt/homebrew/bin": "read", "/Applications/Docker.app": "read", "/usr/local/bin": "read",
              f"{user}/.docker/run": "write"}
        perms = "permissions={bench={filesystem={" + ",".join(f'{json.dumps(k)}="{v}"' for k, v in fs.items()) + "},network={enabled=true}}}"
        cmd = [shutil.which("codex"), "exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--json",
               "-m", model, "-c", 'model_reasoning_effort="high"', "-c", "mcp_servers={}", "-c", 'web_search="disabled"',
               "-c", 'approval_policy="never"', "-c", 'default_permissions="bench"', "-c", perms,
               "-C", str(work), PREFIX.format(name=name) + instruction]
        env = {"PATH": os.environ["PATH"], "HOME": str(user), "CODEX_HOME": home,
               "DOCKER_HOST": f"unix://{user}/.docker/run/docker.sock", "DOCKER_CONFIG": str(work / "dockercfg")}
        log = Path(logging_dir or work) / "codex.jsonl"
        failure = "none"
        with open(log, "wb") as out:
            proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, env=env, start_new_session=True)
            try:
                proc.wait(timeout=timeout_sec)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGTERM)
                try: proc.wait(timeout=10)
                except subprocess.TimeoutExpired: os.killpg(proc.pid, signal.SIGKILL)
                failure = "agent_timeout"
        tin = tout = 0
        for line in log.read_text(errors="replace").splitlines():
            try: usage = json.loads(line).get("usage")
            except ValueError: continue
            if usage: tin += usage.get("input_tokens", 0); tout += usage.get("output_tokens", 0)
        return AgentResult(total_input_tokens=tin, total_output_tokens=tout, failure_mode=failure)
