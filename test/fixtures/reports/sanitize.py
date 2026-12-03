import json
import re
from pathlib import Path


# Work on decoded JSON strings so escaped newlines cannot become part of a path.
url = r'(?:file:///)?'
sep = r'[/\\]+'
part = r'[^\s/\\:"\'<>()[\]]+'
component = rf'{part}(?: +{part})*'
scratch = rf'{url}[a-z]:{sep}users{sep}(?:{component}{sep})*?tmp\.[a-z0-9_]+(?={sep}|$)'
install = rf'{url}[a-z]:{sep}vocs-code(?={sep}|$)'
absolute = rf'(?:{url}[a-z]:{sep}|file:///)(?:{component}{sep})*(?:{component}\.[\w-]+|{part})'


def sanitize(text):
    for pattern, replacement in [(scratch, 'scratch-path'), (install, 'vitest-install-path'),
                                 (absolute, 'runtime-path')]:
        text = re.sub(pattern, replacement, text, flags=re.IGNORECASE)
    text = re.sub(r'hostname="[^"]*"', 'hostname="fixture-host"', text)
    return re.sub(r'(?m)^[ \t]+$', '', text)


def sanitize_json(value):
    if isinstance(value, str):
        return sanitize(value)
    if isinstance(value, list):
        return [sanitize_json(item) for item in value]
    if isinstance(value, dict):
        return {sanitize(key): sanitize_json(item) for key, item in value.items()}
    return value


if __name__ == '__main__':
    for path in Path(__file__).parent.glob('*/*'):
        text = path.read_text(encoding='utf-8')
        if path.suffix == '.json':
            text = json.dumps(sanitize_json(json.loads(text)), ensure_ascii=False, separators=(',', ':')) + '\n'
        else:
            text = sanitize(text)
        path.write_text(text, encoding='utf-8', newline='\n')
