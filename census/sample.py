#!/usr/bin/env python3
"""Seeded split of the population: held-out (labelled by an independent agent, scored once) and dev (for building base44-doctor).
Downloads each sampled repo's default-branch tarball into ../corpus/<owner>__<repo>/ (not committed)."""
import csv, io, json, os, random, sys, tarfile, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CORPUS = os.path.join(HERE, "..", "corpus")
SEED, HELDOUT, DEV = 20261220, 80, 40

rows = [r for r in csv.DictReader(open(os.path.join(HERE, "population.csv"))) if int(r["size_kb"] or 0) < 60000]
rows.sort(key=lambda r: r["repo"].lower())
random.Random(SEED).shuffle(rows)
split = {"heldout": rows[:HELDOUT], "dev": rows[HELDOUT:HELDOUT + DEV]}

def fetch(repo, branch):
    dest = os.path.join(CORPUS, repo.replace("/", "__"))
    if os.path.isdir(dest):
        return True
    url = f"https://codeload.github.com/{repo}/tar.gz/refs/heads/{branch}"
    try:
        data = urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "base44-exit-census/0.1"}), timeout=120).read()
    except Exception as e:
        print("fail", repo, e, file=sys.stderr)
        return False
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        members = []
        for m in t.getmembers():
            parts = m.name.split("/", 1)
            if len(parts) < 2 or not (m.isfile() or m.isdir()) or "node_modules/" in m.name or ".." in m.name:
                continue
            m.name = parts[1]
            members.append(m)
        os.makedirs(dest, exist_ok=True)
        t.extractall(dest, members=[m for m in members if not m.name.startswith("/")])
    return True

out = {}
for name, items in split.items():
    out[name] = []
    for r in items:
        if fetch(r["repo"], r["branch"]):
            out[name].append({"repo": r["repo"], "sdk": r["sdk"], "dir": "corpus/" + r["repo"].replace("/", "__")})
json.dump(out["heldout"], open(os.path.join(HERE, "heldout-sample.json"), "w"), indent=1)
json.dump(out["dev"], open(os.path.join(HERE, "dev-sample.json"), "w"), indent=1)
print({k: len(v) for k, v in out.items()}, "population", len(rows))
