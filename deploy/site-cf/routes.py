#!/usr/bin/env python3
"""Which Worker answers at which address of a deployment's zones: looked at, kept, and changed.

The zones are the deployment's (deploy/deployment.json beside this folder, or the file IO_DEPLOYMENT names).

  routes.py list                    every route of the two zones, and the Worker it leads to
  routes.py save FILE               the same, written to FILE (the way back for `restore`)
  routes.py point PATTERN WORKER    the route with exactly that pattern leads to WORKER from now on (made if absent)
  routes.py drop PATTERN...         the routes with exactly those patterns are taken away (the Workers stay)
  routes.py restore FILE            every route in FILE leads where it led then (made again if it is gone)

The token is CLOUDFLARE_API_TOKEN in the environment (never printed). A route is changed in place, so an address
is never without a Worker while it moves from one to another.
"""
import json, os, sys, urllib.request

API = "https://api.cloudflare.com/client/v4"


def zones():
    """The deployment's zones, from its file."""
    file = os.environ.get("IO_DEPLOYMENT") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "deployment.json")
    with open(file, encoding="utf-8") as f:
        return json.load(f)["cloudflare"]["zones"]


ZONES = zones()


def call(method, path, body=None):
    request = urllib.request.Request(API + path, method=method, data=None if body is None else json.dumps(body).encode())
    request.add_header("Authorization", "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"])
    request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=30) as answer:
            said = json.load(answer)
    except urllib.error.HTTPError as e:
        said = json.load(e)
    if not said.get("success"):
        sys.exit(f"{method} {path.split('?')[0]}: {said.get('errors')}")
    return said["result"]


def zone_of(pattern):
    host = pattern.split("/")[0]
    for zone in ZONES:
        if host == zone or host.endswith("." + zone):
            return zone
    sys.exit(f"{pattern}: not an address of {' or '.join(ZONES)}")


def zones():
    return {zone: call("GET", f"/zones?name={zone}")[0]["id"] for zone in ZONES}


def routes(ids):
    return {zone: sorted(call("GET", f"/zones/{ids[zone]}/workers/routes"), key=lambda r: r["pattern"]) for zone in ZONES}


def find(all_routes, pattern):
    return next((r for r in all_routes[zone_of(pattern)] if r["pattern"] == pattern), None)


def point(ids, all_routes, pattern, worker):
    zone, was = zone_of(pattern), find(all_routes, pattern)
    if was and was.get("script") == worker:
        return print(f"  {pattern} -> {worker} (as it was)")
    if was:
        call("PUT", f"/zones/{ids[zone]}/workers/routes/{was['id']}", {"pattern": pattern, "script": worker})
    else:
        call("POST", f"/zones/{ids[zone]}/workers/routes", {"pattern": pattern, "script": worker})
    print(f"  {pattern} -> {worker} (was: {was.get('script') if was else 'no route'})")


def main(args):
    if not args or args[0] not in ("list", "save", "point", "drop", "restore"):
        sys.exit(__doc__)
    ids = zones()
    now = routes(ids)
    if args[0] == "list":
        for zone in ZONES:
            print(zone)
            for r in now[zone]:
                print(f"  {r['pattern']:<40} -> {r.get('script')}")
    elif args[0] == "save":
        if os.path.exists(args[1]):
            sys.exit(f"{args[1]} is there already: it is not written over")
        with open(args[1], "x") as f:
            json.dump({zone: [{"pattern": r["pattern"], "script": r.get("script")} for r in now[zone]] for zone in ZONES}, f, indent=1)
        print(f"saved {sum(len(v) for v in now.values())} routes to {args[1]}")
    elif args[0] == "point":
        point(ids, now, args[1], args[2])
    elif args[0] == "drop":
        for pattern in args[1:]:
            was = find(now, pattern)
            if not was:
                print(f"  {pattern}: no such route")
                continue
            call("DELETE", f"/zones/{ids[zone_of(pattern)]}/workers/routes/{was['id']}")
            print(f"  {pattern}: taken away (it led to {was.get('script')})")
    elif args[0] == "restore":
        with open(args[1]) as f:
            then = json.load(f)
        for zone in ZONES:
            for r in then[zone]:
                point(ids, now, r["pattern"], r["script"])
        kept = {r["pattern"] for zone in ZONES for r in then[zone]}
        for zone in ZONES:
            for r in now[zone]:
                if r["pattern"] not in kept:
                    print(f"  {r['pattern']} -> {r.get('script')} was not there then, and is left as it is")


main(sys.argv[1:])
