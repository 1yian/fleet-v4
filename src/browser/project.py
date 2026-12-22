import json
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path


unit, home, restart = sys.argv[1:]
root = Path(home).expanduser() / 'browser'
profile = root / unit
endpoint = profile / 'DevToolsActivePort'
systemctl = ['systemctl', '--user']
if restart == 'true' and subprocess.run([*systemctl, 'is-active', '--quiet', unit]).returncode == 0:
    subprocess.run([*systemctl, 'stop', unit], check=True)
if subprocess.run([*systemctl, 'is-active', '--quiet', unit]).returncode:
    chrome = shutil.which(str(root / 'google-chrome')) or shutil.which('google-chrome')
    if not chrome:
        sys.exit('Install desktop Google Chrome on the pinned machine.')
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    endpoint.unlink(missing_ok=True)
    subprocess.run([
        'systemd-run', '--user', '--quiet', '--collect', f'--unit={unit}',
        'xvfb-run', '-a', '-s', '-screen 0 1440x900x24 -nolisten tcp', chrome,
        f'--user-data-dir={profile}', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble',
        '--window-size=1440,900', '--window-position=0,0',
        '--restore-last-session' if (profile / 'Default').is_dir() else 'about:blank',
    ], check=True)

http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    try:
        port, path = endpoint.read_text().splitlines()
        with http.open(f'http://127.0.0.1:{int(port)}/json/version', timeout=1) as response:
            if json.load(response)['webSocketDebuggerUrl'].endswith(path):
                print(port, path)
                break
    except (OSError, ValueError):
        pass
    time.sleep(0.1)
else:
    sys.exit(f'Chrome did not start. Check systemctl --user status {unit}.')
