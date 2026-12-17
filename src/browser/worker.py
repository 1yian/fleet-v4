import json
import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def terminate(signum, frame):
    sys.exit(0)


signal.signal(signal.SIGTERM, terminate)
signal.signal(signal.SIGHUP, terminate)
with tempfile.TemporaryDirectory(prefix="fleet-bu-", dir="/tmp") as directory:
    port = int(sys.argv[1])
    chrome = None
    try:
        if not port:
            binary = os.environ.get("CHROME_PATH") or next((path for name in (
                "google-chrome", "chromium", "chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            ) if (path := shutil.which(name))), None)
            if not binary:
                sys.exit("Install Chrome or Chromium on this worker machine.")
            profile = Path(directory) / "chrome"
            chrome = subprocess.Popen([
                binary, "--headless", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
                "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", f"--user-data-dir={profile}", "about:blank"
            ], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            deadline = time.monotonic() + 15
            while chrome.poll() is None and time.monotonic() < deadline:
                try:
                    port = int((profile / "DevToolsActivePort").read_text().splitlines()[0])
                    break
                except (FileNotFoundError, IndexError, ValueError):
                    if select.select([sys.stdin], [], [], 0.05)[0]:
                        sys.exit(0)
            if not port:
                sys.exit("Could not launch isolated Chrome on this worker machine.")
        print(json.dumps({"BU_CDP_URL": f"http://127.0.0.1:{port}", "BU_NAME": "fleet", "BH_RUNTIME_DIR": directory, "BH_TMP_DIR": directory, "BH_OWNER_PID": str(os.getpid())}), flush=True)
        sys.stdin.read()
    finally:
        if chrome:
            try:
                os.killpg(chrome.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            chrome.wait()
        deadline = time.monotonic() + 2
        while any(Path(directory).glob("*.sock")) and time.monotonic() < deadline:
            time.sleep(0.05)
