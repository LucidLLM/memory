"""Small terminal consumer of the public Memory SDK."""

import argparse
import json
import os
import sys

from lucidnodes_memory import MemoryApiError, MemoryClient


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status")
    commands.add_parser("list")
    commands.add_parser("add").add_argument("text")
    commands.add_parser("search").add_argument("query")
    for name in ("get", "show", "delete", "update"):
        command = commands.add_parser(name)
        command.add_argument("id")
        if name == "update":
            command.add_argument("text")
    return parser.parse_args()


def main():
    args = arguments()
    base = os.environ.get("MEMORY_BASE_URL")
    key = os.environ.get("MEMORY_API_KEY")
    user = os.environ.get("MEMORY_USER_ID")
    if not base or not key or not user:
        raise SystemExit("Set MEMORY_BASE_URL, MEMORY_API_KEY and MEMORY_USER_ID.")
    try:
        with MemoryClient(base_url=base, api_key=key) as client:
            if args.command == "status":
                result = {"health": client.health().status, "readiness": client.ready().status}
            elif args.command == "add":
                replay = os.environ.get("MEMORY_IDEMPOTENCY_KEY")
                options = {"idempotency_key": replay} if replay else {}
                receipt = client.add(user_id=user, text=args.text, **options)
                result = {"id": receipt.id}
            elif args.command == "search":
                result = {"ids": [item.id for item in client.search(user_id=user, query=args.query).items]}
            elif args.command == "list":
                result = {"ids": [item.id for item in client.list(user_id=user).items]}
            elif args.command in ("get", "show"):
                item = client.get(user_id=user, id=args.id)
                result = {"id": item.id}
                if args.command == "show":
                    result.update(text=item.text, metadata=item.metadata)
            elif args.command == "update":
                result = {"id": client.update(user_id=user, id=args.id, patch={"text": args.text}).id}
            else:
                client.delete(user_id=user, id=args.id)
                result = {"id": args.id, "deleted": True}
    except MemoryApiError as failure:
        print(json.dumps({"error": failure.code or failure.kind, "request_id": failure.request_id}), file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
