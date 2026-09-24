"""Local OKF concept/bundle consumer and producer; Req 2.1, 3.1.

Supports the minimal v0.1/v0.2 concept contract; optional fields are data,
not verified attestations. No resource URL or executable is followed.
"""
import io
import json
from pathlib import PurePosixPath
import re
import zipfile

import yaml


def safe_path(name):
    path = PurePosixPath(name)
    if (not name or '\\' in name or ':' in name or name.startswith('/')
            or '..' in path.parts or len(name) > 200):
        raise ValueError('Unsafe OKF bundle path.')
    return str(path)


def parse_concept(data, path):
    text = data.decode('utf-8-sig').replace('\r\n', '\n')
    match = re.match(r'\A---\n(.*?)\n---(?:\n|$)', text, re.S)
    if not match or len(match[1].encode()) > 4096:
        raise ValueError('OKF concepts require bounded YAML frontmatter.')
    # BaseLoader keeps timestamps/unknown scalars portable, safe_load preserves
    # normal scalar types. Reject aliases to prevent recursive/expanded objects.
    try:
        if any(isinstance(t, (yaml.tokens.AliasToken, yaml.tokens.AnchorToken))
               for t in yaml.scan(match[1])):
            raise ValueError('YAML aliases are not supported.')
        metadata = yaml.safe_load(match[1])
        # Normalize timestamps to their ISO representation for Qdrant JSON.
        metadata = json.loads(json.dumps(metadata, default=lambda v: v.isoformat()))
    except (yaml.YAMLError, TypeError, AttributeError, RecursionError) as exc:
        raise ValueError('Invalid OKF frontmatter.') from exc
    if not isinstance(metadata, dict) or not isinstance(metadata.get('type'), str) or not metadata['type'].strip():
        raise ValueError('Every OKF concept requires a nonempty string type.')
    if len(json.dumps(metadata).encode()) > 3000:
        raise ValueError('OKF metadata exceeds the local 3000-byte limit.')
    return {'path': path, 'frontmatter': metadata, 'body': text[match.end():]}


def read_bundle(data, filename):
    if len(data) > 8 * 1024 * 1024:
        raise ValueError('Maximum upload size is 8 MiB.')
    entries = []
    if filename.lower().endswith('.zip'):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                files = [f for f in archive.infolist() if not f.is_dir()]
                if len(files) > 500 or sum(f.file_size for f in files) > 8 * 1024 * 1024:
                    raise ValueError('OKF archive exceeds 500 files or 8 MiB expanded.')
                seen = set()
                for entry in files:
                    path = safe_path(entry.filename)
                    if path in seen or (entry.external_attr >> 16) & 0o170000 == 0o120000:
                        raise ValueError('Duplicate paths or symbolic links are not supported.')
                    seen.add(path)
                    if path.lower().endswith('.md') and PurePosixPath(path).name not in {'index.md', 'log.md'}:
                        entries.append(parse_concept(archive.read(entry), path))
        except (zipfile.BadZipFile, RuntimeError, UnicodeError) as exc:
            raise ValueError('Invalid OKF ZIP archive.') from exc
    elif filename.lower().endswith('.md'):
        path = safe_path(filename)
        if PurePosixPath(path).name in {'index.md', 'log.md'}:
            raise ValueError('Upload concept files or a complete bundle, not an index/log alone.')
        try:
            entries.append(parse_concept(data, path))
        except UnicodeError as exc:
            raise ValueError('OKF documents must use UTF-8.') from exc
    else:
        raise ValueError('Upload an OKF .md concept or .zip bundle.')
    if not entries or sum(len(c['body']) for c in entries) > 200000:
        raise ValueError('Bundle must contain concepts and at most 200,000 body characters.')
    return entries


def write_bundle(concepts):
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as archive:
        index = ['---', 'okf_version: "0.2"', '---', '# Knowledge bundle']
        for concept in concepts:
            path = safe_path(concept['path'])
            archive.writestr(path, '---\n' + yaml.safe_dump(concept['frontmatter'], allow_unicode=True, sort_keys=False)
                             + '---\n' + concept['body'])
            index.append(f'- [{path}]({path})')
        archive.writestr('index.md', '\n'.join(index) + '\n')
    return output.getvalue()
