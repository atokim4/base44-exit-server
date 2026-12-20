#!/usr/bin/env python3
"""Census population: public GitHub repos whose root package.json depends on @base44/sdk.

Step 1: unauthenticated GitHub repo search (10 req/min), sharded by creation month so each
        shard stays under the 1000-result cap.  Candidates -> census/candidates.json
Step 2: fetch <repo>/HEAD/package.json from raw.githubusercontent.com and keep repos whose
        dependencies/devDependencies name @base44/sdk.  -> census/population.csv
Only public metadata (repo name, license, dates, SDK version spec) is stored.
"""
import csv, json, os, sys, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
UA = {"User-Agent": "base44-exit-census/0.1"}


def get(url, as_json=True, tries=4):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
                body = r.read()
                return json.loads(body) if as_json else body.decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            wait = 65 if e.code in (403, 429) else 5 * (i + 1)
            print(f"retry {e.code} {url[:110]} in {wait}s", file=sys.stderr)
            time.sleep(wait)
        except Exception as e:  # network hiccup
            print("retry", url[:110], e, file=sys.stderr)
            time.sleep(5 * (i + 1))
    return None


def months(start=(2024, 9), end=(2026, 12)):
    y, m = start
    while (y, m) <= end:
        ny, nm = (y + (m == 12), m % 12 + 1)
        yield f"{y:04d}-{m:02d}-01..{ny:04d}-{nm:02d}-01"
        y, m = ny, nm


def search():
    out_path = os.path.join(HERE, "candidates.json")
    cands = json.load(open(out_path)) if os.path.exists(out_path) else {}
    for rng in months():
        for page in range(1, 11):
            q = urllib.parse.urlencode({"q": f"base44 created:{rng}", "per_page": 100, "page": page})
            d = get("https://api.github.com/search/repositories?" + q)
            time.sleep(6.5)
            items = (d or {}).get("items", [])
            for r in items:
                cands.setdefault(r["full_name"], {
                    "repo": r["full_name"], "branch": r["default_branch"], "fork": r["fork"],
                    "license": (r.get("license") or {}).get("spdx_id") or "", "created": r["created_at"][:10],
                    "pushed": r["pushed_at"][:10], "stars": r["stargazers_count"], "size_kb": r["size"],
                })
            total = (d or {}).get("total_count", 0)
            print(rng, page, len(items), "total", total, "cands", len(cands), file=sys.stderr)
            if len(items) < 100 or page * 100 >= min(total, 1000):
                break
        json.dump(cands, open(out_path, "w"), indent=0)
    return cands


def sdk_spec(c):
    raw = get(f"https://raw.githubusercontent.com/{c['repo']}/{c['branch']}/package.json", as_json=False, tries=2)
    if not raw:
        return None
    try:
        pkg = json.loads(raw)
    except ValueError:
        return None
    for key in ("dependencies", "devDependencies", "peerDependencies"):
        deps = pkg.get(key) or {}
        if isinstance(deps, dict) and "@base44/sdk" in deps:
            return str(deps["@base44/sdk"])
    return None


def main():
    cands = search() if "--skip-search" not in sys.argv else json.load(open(os.path.join(HERE, "candidates.json")))
    todo = [c for c in cands.values() if not c["fork"]]
    with ThreadPoolExecutor(16) as ex:
        specs = list(ex.map(sdk_spec, todo))
    rows = [dict(c, sdk=s) for c, s in zip(todo, specs) if s]
    rows.sort(key=lambda r: r["repo"].lower())
    with open(os.path.join(HERE, "population.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["repo", "branch", "sdk", "license", "created", "pushed", "stars", "size_kb"])
        w.writeheader()
        for r in rows:
            w.writerow({k: r[k] for k in w.fieldnames})
    print(f"candidates {len(cands)} non-fork {len(todo)} with @base44/sdk {len(rows)}")


if __name__ == "__main__":
    main()
