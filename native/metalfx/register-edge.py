"""Register or inspect Framegen's native host for an unpacked Edge extension."""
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
parser.add_argument('--extension-dir', type=Path, default=root / 'extension')
parser.add_argument('--user-data-dir', type=Path, default=Path.home() / 'Library/Application Support/Microsoft Edge')
parser.add_argument('--host-dir', type=Path, default=root / 'output/metalfx')
parser.add_argument('--backend', choices=['metalfx', 'videotoolbox'], default='metalfx')
parser.add_argument('--check', action='store_true', help='Print registration state without writing')
args = parser.parse_args()
host = (args.host_dir / ('framegen-' + args.backend)).resolve()
if not args.extension_id and not (args.extension_dir / 'manifest.json').is_file():
    parser.error('Select the unpacked Framegen extension directory')
digest = hashlib.sha256(os.fsencode(args.extension_dir.resolve())).hexdigest()[:32]
extension_id = args.extension_id or digest.translate(str.maketrans('0123456789abcdef', 'abcdefghijklmnop'))
if not re.fullmatch('[a-p]{32}', extension_id):
    parser.error('Expected a 32-character Chromium extension ID')
name = 'org.framegen.' + args.backend
description = 'Framegen ' + ('MetalFX' if args.backend == 'metalfx' else 'VideoToolbox') + ' video interpolation'
origin = f'chrome-extension://{extension_id}/'
manifest = dict(name=name, description=description, path=str(host), type='stdio', allowed_origins=[origin])
folder = args.user_data_dir / 'NativeMessagingHosts'
target = folder / (name + '.json')
state = 'missing'
if target.exists():
    try:
        existing = json.loads(target.read_text())
        if (isinstance(existing, dict) and existing.get('name') == name and existing.get('type') == 'stdio'
                and origin in existing.get('allowed_origins', []) and isinstance(existing.get('path'), str)):
            if os.access(existing['path'], os.X_OK) and Path(existing['path']).is_file():
                state = 'ready'
            elif existing.get('allowed_origins') == [origin]:
                state = 'stale'
            else:
                state = 'conflict'
        else:
            state = 'conflict'
    except (ValueError, TypeError):
        state = 'conflict'
if args.check:
    print(state)
    raise SystemExit()
if state == 'conflict':
    parser.error(f'A different host is already registered at {target}')
if state != 'ready':
    if not host.is_file() or not os.access(host, os.X_OK):
        parser.error(f'Build the native host first: {host}')
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', dir=folder, delete=False) as tmp:
        json.dump(manifest, tmp, indent=2)
        tmp.write('\n')
    os.replace(tmp.name, target)
print(target, extension_id)
