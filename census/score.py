#!/usr/bin/env python3
"""Scores the frozen base44-doctor and the grep baseline against the independent held-out labels,
and computes census numbers from the labels only. Writes score.json. Wilson 95% intervals for proportions."""
import json, math, os, collections

HERE = os.path.dirname(os.path.abspath(__file__))
labels = json.load(open(os.path.join(HERE, "heldout-labels.json")))
preds = json.load(open(os.path.join(HERE, "heldout-predictions.json")))

def wilson(k, n, z=1.96):
    if n == 0:
        return [0.0, 0.0]
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(c - h, 3), round(c + h, 3)]

def pairs(d):
    return {("frontend", s) for s in d.get("surfaces_frontend", [])} | {("functions", s) for s in d.get("surfaces_functions", [])}

def prf(tool, subset):
    tp = fp = fn = 0
    per = collections.Counter()
    for repo in subset:
        gold, got = pairs(labels[repo]), pairs(preds[repo][tool])
        tp += len(gold & got); fp += len(got - gold); fn += len(gold - got)
        for x in got - gold: per[("fp",) + x] += 1
        for x in gold - got: per[("fn",) + x] += 1
    p = tp / (tp + fp) if tp + fp else 0.0
    r = tp / (tp + fn) if tp + fn else 0.0
    f = 2 * p * r / (p + r) if p + r else 0.0
    return {"tp": tp, "fp": fp, "fn": fn, "precision": round(p, 3), "recall": round(r, 3), "f1": round(f, 3),
            "top_errors": [[" ".join(k), v] for k, v in per.most_common(12)]}

repos = sorted(set(labels) & set(preds))
apps = [r for r in repos if labels[r]["kind"] in ("exported_app", "other_app")]
exported = [r for r in repos if labels[r]["kind"] == "exported_app"]
out = {"n_labelled": len(labels), "n_scored": len(repos),
       "kinds": dict(collections.Counter(labels[r]["kind"] for r in repos)),
       "doctor": prf("doctor", repos), "grep": prf("grep", repos),
       "doctor_apps": prf("doctor", apps), "grep_apps": prf("grep", apps)}

# census numbers (labels only, apps that use the SDK)
use = collections.Counter()
for r in apps:
    for s in set(labels[r]["surfaces_frontend"]) | set(labels[r]["surfaces_functions"]):
        use[s] += 1
n = len(apps)
out["census"] = {
    "apps": n,
    "surface_use": {s: {"apps": k, "share": round(k / n, 3), "ci95": wilson(k, n)} for s, k in use.most_common()},
    "with_backend_functions": sum(1 for r in apps if labels[r]["backend_function_count"] > 0),
    "with_entities": sum(1 for r in apps if labels[r]["entity_count"] > 0),
    "entities_total": sum(labels[r]["entity_count"] for r in apps),
    "entities_with_rls_total": sum(labels[r]["entities_with_rls"] for r in apps),
    "apps_with_an_entity_without_rls": sum(1 for r in apps if labels[r]["entity_count"] > labels[r]["entities_with_rls"]),
    "server_url": dict(collections.Counter(labels[r]["server_url"] for r in apps)),
}

# coverage of the server, per app, judged on LABELLED surfaces with the frozen coverage map
import re
cov_src = open(os.path.join(HERE, "frozen-doctor", "coverage.ts.txt")).read()
cov = dict(re.findall(r"'?([\w.]+)'?: (yes|partial|no)\(", cov_src))
full = partial_only = blocked = 0
blockers = collections.Counter()
for r in apps:
    ss = set(labels[r]["surfaces_frontend"]) | set(labels[r]["surfaces_functions"])
    states = {s: cov.get(s, "no") for s in ss}
    if any(v == "no" for v in states.values()):
        blocked += 1
        for s, v in states.items():
            if v == "no": blockers[s] += 1
    elif any(v == "partial" for v in states.values()):
        partial_only += 1
    else:
        full += 1
out["server_fit"] = {"apps": n, "all_surfaces_covered": full, "covered_with_partial": partial_only, "needs_work": blocked,
                     "all_or_partial_ci95": wilson(full + partial_only, n), "blocking_surfaces": blockers.most_common()}
json.dump(out, open(os.path.join(HERE, "score.json"), "w"), indent=1)
print(json.dumps({k: out[k] for k in ("n_scored", "kinds")}, indent=0))
for t in ("doctor", "grep", "doctor_apps", "grep_apps"):
    print(t, {k: out[t][k] for k in ("precision", "recall", "f1", "tp", "fp", "fn")})
print("server_fit", out["server_fit"])
