"""Fetch the CPython embeddable zip for the agent package (mirror first, then python.org)."""
import os
import sys
import urllib.request

VERSION = '3.12.10'
DST = os.path.join(os.path.dirname(__file__), 'agent', 'dl', 'python-embed.zip')
URLS = [
    f'https://registry.npmmirror.com/-/binary/python/{VERSION}/python-{VERSION}-embed-amd64.zip',
    f'https://www.python.org/ftp/python/{VERSION}/python-{VERSION}-embed-amd64.zip',
]

os.makedirs(os.path.dirname(DST), exist_ok=True)
for url in URLS:
    try:
        print('GET', url)
        with urllib.request.urlopen(url, timeout=180) as r:
            data = r.read()
        with open(DST, 'wb') as f:
            f.write(data)
        print('ok', len(data), 'bytes ->', DST)
        sys.exit(0)
    except Exception as e:  # noqa: BLE001
        print('fail', url, repr(e))
print('all urls failed')
sys.exit(1)
