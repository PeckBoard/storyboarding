"""publish.py <version>, from the Peckboard folder: wait for the release wasm of tag v<version>,
put it into the registry clone (peck-plugins/_registry), push, wait until it is served and green."""
import hashlib, json, subprocess, sys, time, urllib.request

V = sys.argv[1]
URL = f"https://github.com/PeckBoard/storyboarding/releases/download/v{V}/storyboarding.wasm"
REG = "peck-plugins/_registry"
data = None
for i in range(4000):
    try:
        data = urllib.request.urlopen(URL, timeout=60).read()
        break
    except Exception:
        time.sleep(10)
if not data:
    sys.exit("no release build after 11 hours")
sha = hashlib.sha256(data).hexdigest()
print("built", len(data), sha, flush=True)
p = f"{REG}/registry-v2.json"
d = json.load(open(p, encoding="utf-8"))
e = [x for x in d["plugins"] if x["id"] == "storyboarding"][0]
old = e["version"]
text = open(p, encoding="utf-8").read()
for a, b in [(f"/v{old}/storyboarding.wasm", f"/v{V}/storyboarding.wasm"), (e["sha256"], sha)]:
    assert text.count(a) == 1, a
    text = text.replace(a, b)
i = text.index('"id": "storyboarding"')
j = text.index(f'"version": "{old}"', i)
text = text[:j] + f'"version": "{V}"' + text[j + len(f'"version": "{old}"'):]
open(p, "w", encoding="utf-8").write(text)
now = [x for x in json.load(open(p, encoding="utf-8"))["plugins"] if x["id"] == "storyboarding"][0]
assert (now["version"], now["sha256"], now["url"]) == (V, sha, URL), now
run = lambda *a: subprocess.run(a, cwd=REG, check=True, text=True, capture_output=True).stdout
print(run("python3", "-I", "scripts/validate.py")[-300:], flush=True)
run("git", "add", "registry-v2.json")
run("git", "commit", "-q", "-m", f"storyboarding {V}")
run("git", "push", "-q", "origin", "HEAD")
h = run("git", "rev-parse", "HEAD").strip()
ok = v = None
for i in range(60):
    try:
        if v != V:
            v = [x["version"] for x in json.load(urllib.request.urlopen("https://raw.githubusercontent.com/PeckBoard/plugins/main/registry-v2.json", timeout=20))["plugins"] if x["id"] == "storyboarding"][0]
    except Exception as ex:
        print("raw", ex)
    try:
        if not ok:
            r = json.load(urllib.request.urlopen("https://api.github.com/repos/PeckBoard/plugins/actions/runs?head_sha=" + h, timeout=20))["workflow_runs"]
            ok = r and r[0]["conclusion"]
    except Exception as ex:
        print("api", ex)
    if v == V and ok:
        break
    time.sleep(20)
print("served", v, "check", ok)
sys.exit(0 if v == V and ok == "success" else 1)
