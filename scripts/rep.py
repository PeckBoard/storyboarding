"""Exact-text replacements: rep.py <spec.json>
spec = { "<file>": [[old, new], ...], ... }; every old must occur exactly once, or nothing is written."""
import json, sys

spec = json.load(open(sys.argv[1], encoding="utf-8"))
bad = 0
out = {}
for path, pairs in spec.items():
    text = open(path, encoding="utf-8").read()
    for i, (old, new) in enumerate(pairs):
        n = text.count(old)
        if n != 1:
            print(f"{path} [{i}]: found {n} times: {old[:70]!r}")
            bad += 1
            continue
        text = text.replace(old, new)
    out[path] = text
if bad:
    sys.exit(1)
for path, text in out.items():
    open(path, "w", encoding="utf-8").write(text)
    print("ok", path, len(spec[path]))
