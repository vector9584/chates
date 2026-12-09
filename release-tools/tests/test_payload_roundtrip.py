#!/usr/bin/env python3
"""真实 pack_payload CLI 往返与安装器失败契约；夹具只在临时目录。"""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class PayloadContract(unittest.TestCase):
    def test_roundtrip_and_abort(self):
        with tempfile.TemporaryDirectory(prefix='chates-payload-test-') as tmp:
            root = Path(tmp)
            source = root / 'source'
            output = root / 'output'
            files = {
                'app/server/monitor.js': b'console.log("fixture");\n',
                'app/ui/index.html': '<p>中文夹具</p>'.encode(),
                'data/config.yaml': b'platform_toolsets: {}\n',
                'runtime/python/python.exe': bytes(range(256)),
                'runtime/node/node.exe': b'node-fixture',
            }
            generated_cache = {
                'app/hermes-src/agent/__pycache__/loop.cpython-311.pyc': b'generated on builder',
                'app/hermes-src/legacy.pyc': b'legacy bytecode',
                'app/hermes-src/hermes_agent.egg-info/PKG-INFO': b'generated package metadata',
            }
            for rel, data in (files | generated_cache).items():
                p = source / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(data)
            subprocess.run([sys.executable, str(ROOT / 'release-tools/pack_payload.py'),
                            '--src', str(source), '--out', str(output),
                            '--app-chunks', '2', '--runtime-chunks', '2'], check=True)
            manifest = json.loads((output / 'payload.json').read_text())
            actual = {}
            for group in manifest.values():
                for chunk in group['chunks']:
                    archive = output / chunk['name']
                    self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), chunk['sha256'])
                    with tarfile.open(archive) as tar:
                        for member in tar.getmembers():
                            self.assertTrue(member.isfile())
                            self.assertNotIn(member.name, actual)
                            actual[member.name] = tar.extractfile(member).read()
            self.assertEqual(actual, files)
            block = (output / 'payload-unpack.nsh').read_text(encoding='ascii')
            failure = block[block.index('  chates_fail:'):block.index('  chates_ok:')]
            self.assertIn('MessageBox MB_ICONSTOP|MB_OK', failure)
            self.assertIn('Abort', failure)
            self.assertIn('run this installer again', failure)
            self.assertIn('StrCmp $5 0 chates_ok chates_fail', block)
            self.assertGreater(block.index('  chates_ok:'), block.index('  chates_fail:'))
            self.assertIn('FileOpen $4 "${CHATES_PAYLOAD}\\.app-', block[block.index('  chates_ok:'):])


if __name__ == '__main__':
    unittest.main()
