import re
from pathlib import Path

for p in Path(__file__).parent.glob('*/*'):
    s = p.read_text(encoding='utf-8')
    s = re.sub(r'(?i)[a-z]:[/\\]+(?:users[/\\]+[^\s"\'<>]*?[/\\]+tmp\.[a-z0-9]+|vocs-code)',
               lambda m: 'scratch-path' if 'tmp.' in m[0].lower() else 'vitest-install-path', s)
    s = re.sub(r'(?i)[a-z]:[/\\][^\s"\'<>]+', 'runtime-path', s)
    s = re.sub(r'hostname="[^"]*"', 'hostname="fixture-host"', s)
    s = re.sub(r'(?m)^[ \t]+$', '', s)
    p.write_text(s, encoding='utf-8', newline='\n')
