import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class SanitizeTest(unittest.TestCase):
    def test_paths_are_removed_without_merging_stack_lines(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            script = root / 'sanitize.py'
            shutil.copyfile(Path(__file__).with_name('sanitize.py'), script)
            (root / 'tool').mkdir()
            report = root / 'tool' / 'fail.json'
            report.write_text(json.dumps({'stack': 'Error\n    at file:///G:/private/app.mjs:1:2\n'
                                                    r'    at load (C:\Program Files\Python313\load.py:3:4)'
                                                    '\n    at next (node:internal:5:6)'}), encoding='utf-8')
            xml = root / 'tool' / 'fail.xml'
            xml.write_text(r'<testsuite hostname="machine"><error>C:\Program Files\Python313\load.py:3: in load'
                           '\n</error></testsuite>', encoding='utf-8')
            subprocess.run([sys.executable, str(script)], check=True)
            self.assertEqual(json.loads(report.read_text(encoding='utf-8'))['stack'].splitlines(), [
                'Error', '    at runtime-path:1:2', '    at load (runtime-path:3:4)',
                '    at next (node:internal:5:6)',
            ])
            self.assertEqual(xml.read_text(encoding='utf-8'),
                             '<testsuite hostname="fixture-host"><error>runtime-path:3: in load\n</error></testsuite>')


if __name__ == '__main__':
    unittest.main()
