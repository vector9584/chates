#!/usr/bin/env python3
"""目录分页必须只统计可见目录；保留原返回字段与过滤语义。"""
import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('panel_files', ROOT / 'app/server/panel-files.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ListingPerformance(unittest.TestCase):
    def test_only_visible_directories_are_counted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for i in range(125):
                directory = root / ('dir-%03d' % i)
                directory.mkdir()
                (directory / 'child.txt').write_text('fixture')
            files = module.Files([{'id': 'test', 'path': tmp, 'editable': True}], str(root / '.state'))
            calls = []
            original = files.child_count
            def counted(parent, name):
                calls.append(name)
                return original(parent, name)
            files.child_count = counted
            first = files.listing({'root': 'test'})
            self.assertEqual(len(calls), 80)
            self.assertEqual(first['total'], 125)
            self.assertEqual(first['next'], 80)
            self.assertTrue(all(item['count'] == 1 for item in first['items']))
            calls.clear()
            filtered = files.listing({'root': 'test', 'query': 'dir-124'})
            self.assertEqual(calls, ['dir-124'])
            self.assertEqual(filtered['total'], 1)
            calls.clear()
            last = files.listing({'root': 'test', 'offset': 80})
            self.assertEqual(len(calls), 45)
            self.assertIsNone(last['next'])


if __name__ == '__main__':
    unittest.main()
