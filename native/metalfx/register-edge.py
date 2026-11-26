"""Register this checkout's compiled native host for one unpacked Edge extension."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile

root = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--extension-id', help='ID shown by Edge if different from the unpacked checkout')
parser.add_argument('--user-data-dir', type=Path, default=Path.home() / 'Library/Application Support/Microsoft Edge')
args = parser.parse_args()
host = root / 'output/metalfx/framegen-metalfx'
if not os.access(host, os.X_OK):
    parser.error('Build native/metalfx/build.sh first')
digest = hashlib.sha256(os.fsencode((root / 'extension').resolve())).hexdigest()[:32]
extension_id = args.extension_id or digest.translate(str.maketrans('0123456789abcdef', 'abcdefghijklmnop'))
if not re.fullmatch('[a-p]{32}', extension_id):
    parser.error('Expected a 32-character Chromium extension ID')
name = 'org.framegen.metalfx'
manifest = dict(name=name, description='Framegen MetalFX video interpolation', path=str(host),
                type='stdio', allowed_origins=[f'chrome-extension://{extension_id}/'])
folder = args.user_data_dir / 'NativeMessagingHosts'
folder.mkdir(parents=True, exist_ok=True)
target = folder / (name + '.json')
if target.exists() and json.loads(target.read_text()) != manifest:
    parser.error(f'A different host is already registered at {target}')
with tempfile.NamedTemporaryFile(mode='w', dir=folder, delete=False) as tmp:
    json.dump(manifest, tmp, indent=2)
    tmp.write('\n')
os.replace(tmp.name, target)
print(target, extension_id)
