"""CooperBench's coop-* commands with the same output, over a locked file instead of Redis."""
import fcntl, json, sys, time
from datetime import datetime
from pathlib import Path

AGENTS = ["agent1", "agent2"]
me, command, *args = sys.argv[1:]
home = Path(__file__).parent


def inbox(name, change):
    with open(home / (name + ".jsonl"), "a+") as file:
        fcntl.flock(file, fcntl.LOCK_EX)
        file.seek(0)
        rows = [json.loads(line) for line in file]
        kept = change(list(rows))
        file.seek(0)
        file.truncate()
        file.writelines(json.dumps(row) + "\n" for row in kept)
        return rows


def send(to, content):
    row = {"from": me, "to": to, "content": content, "timestamp": time.time(), "timestamp_iso": datetime.now().isoformat()}
    inbox(to, lambda rows: rows + [row])
    with open(home / "sent.log", "a") as log:
        log.write(json.dumps(row) + "\n")


if command == "send":
    if args[0] not in AGENTS:
        sys.exit("unknown agent: " + args[0])
    send(args[0], args[1] if len(args) > 1 else sys.stdin.read())
    print("sent to " + args[0], file=sys.stderr)
elif command == "broadcast":
    for name in AGENTS:
        if name != me:
            send(name, args[0] if args else sys.stdin.read())
elif command == "recv":
    print(json.dumps(inbox(me, lambda rows: []), indent=2))
elif command == "peek":
    print(len(inbox(me, lambda rows: rows)))
elif command == "agents":
    print("\n".join(AGENTS))
