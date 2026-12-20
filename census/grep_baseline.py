#!/usr/bin/env python3
"""Naive grep baseline for the census: the regexes a developer would run over an exported app.
Same file filter as base44-doctor (no node_modules/dist/build, js/ts/jsx/tsx, no .d.ts). Frozen with the doctor."""
import os, re, sys, json

SKIP = {"node_modules", "dist", "build", ".git", "coverage", ".next", "out", ".vercel", ".netlify", ".output", ".turbo", "vendor"}
EXT = re.compile(r"\.(m?[jt]sx?|cjs)$")
ENT = "list|filter|get|create|update|delete|deleteMany|bulkCreate|bulkUpdate|updateMany|count|aggregate|upsert|importEntities|subscribe"
AUTH = "me|updateMe|loginViaEmailPassword|register|verifyOtp|resendOtp|logout|redirectToLogin|loginWithProvider|isAuthenticated|setToken|resetPasswordRequest|resetPassword|changePassword|inviteUser"
CORE = {"InvokeLLM", "UploadFile", "SendEmail", "GenerateImage", "ExtractDataFromUploadedFile", "UploadPrivateFile", "CreateFileSignedUrl"}
PATTERNS = [
    (re.compile(r"\bentities\.User\.(" + ENT + r")\s*\("), lambda m: ["entities.User", "entities." + m.group(1)]),
    (re.compile(r"\bentities\.[A-Za-z_]\w*\.(" + ENT + r")\s*\("), lambda m: ["entities." + m.group(1)]),
    (re.compile(r"\bentities\[[^\]]+\]\.(" + ENT + r")\s*\("), lambda m: ["entities.dynamicName", "entities." + m.group(1)]),
    (re.compile(r"\bauth\.(" + AUTH + r")\s*\("), lambda m: ["auth." + m.group(1)]),
    (re.compile(r"\busers\.inviteUser\s*\("), lambda m: ["users.inviteUser"]),
    (re.compile(r"\bintegrations\.Core\.(\w+)\s*\("), lambda m: ["integrations.Core." + (m.group(1) if m.group(1) in CORE else "other")]),
    (re.compile(r"\bintegrations\.custom\."), lambda m: ["integrations.custom"]),
    (re.compile(r"\bfunctions\.(invoke|fetch)\s*\("), lambda m: ["functions." + m.group(1)]),
    (re.compile(r"\bagents\.\w+\s*\("), lambda m: ["agents"]),
    (re.compile(r"\banalytics\.track\s*\("), lambda m: ["analytics.track"]),
    (re.compile(r"\bappLogs\.\w+\s*\("), lambda m: ["appLogs"]),
    (re.compile(r"\bconnectors\.\w+\s*\("), lambda m: ["connectors"]),
    (re.compile(r"\.asServiceRole\."), lambda m: ["asServiceRole"]),
    (re.compile(r"\bcreateClientFromRequest\s*\("), lambda m: ["createClientFromRequest"]),
    (re.compile(r"getPublicSettings\s*\(|/public-settings/by-id"), lambda m: ["app.getPublicSettings"]),
    (re.compile(r"\b(payments|sso|mcp|voice|browser|actors|aiGateway)\.\w+"), lambda m: [m.group(1)]),
]

def scan(root):
    front, funcs = set(), set()
    for d, dirs, files in os.walk(root):
        dirs[:] = sorted(x for x in dirs if x not in SKIP and not x.startswith("."))
        for f in files:
            if not EXT.search(f) or f.endswith(".d.ts"):
                continue
            p = os.path.join(d, f)
            if os.path.getsize(p) > 1_000_000:
                continue
            text = open(p, encoding="utf-8", errors="replace").read()
            target = funcs if "functions" in os.path.relpath(p, root).split(os.sep) else front
            for rx, fn in PATTERNS:
                for m in rx.finditer(text):
                    target.update(fn(m))
    return sorted(front), sorted(funcs)

if __name__ == "__main__":
    f, g = scan(sys.argv[1])
    print(json.dumps({"surfaces_frontend": f, "surfaces_functions": g}))
