#!/usr/bin/env python3
import json
import os
import shutil
import sys
import urllib.error
import urllib.request


shim = os.path.realpath(os.path.dirname(__file__))
search = os.pathsep.join(path for path in os.get_exec_path() if os.path.realpath(path) != shim)
cli = shutil.which("browser-use", path=search)
uvx = shutil.which("uvx")
if not cli and not uvx:
    sys.exit("Install browser-use or uv on this worker machine.")

request = urllib.request.Request(os.environ["FLEET_API_URL"] + "/api/browser/connect", b"{}", {
    "Authorization": "Bearer " + os.environ["FLEET_AXI_TOKEN"], "Content-Type": "application/json"
})
try:
    with urllib.request.urlopen(request, timeout=45) as response:
        os.environ.update(json.load(response))
except urllib.error.HTTPError as error:
    sys.exit(json.load(error).get("error", "Fleet browser unavailable"))
except OSError as error:
    sys.exit(f"Fleet browser unavailable: {error}")

os.environ.pop("BU_CDP_WS", None)
if cli:
    os.execv(cli, [cli, *sys.argv[1:]])
os.execv(uvx, [uvx, "--from", "browser-use==1.0.12", "browser-use", *sys.argv[1:]])
