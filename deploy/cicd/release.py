#!/usr/bin/python3
"""Root-owned, restricted deployment gateway for the existing CCY systemd pair."""
import fcntl
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
import zipfile

CONFIG = Path('/etc/ccy-cicd.json')
REVISION = re.compile(r'[0-9a-f]{40}')
DIGEST = re.compile(r'[0-9a-f]{64}')
SNAPSHOT = re.compile(r'\d{8}T\d{6}(?:\.\d{6})?')
BACKUP_CONFIG = {
    '.env': '/opt/ccy-canvas/.env',
    '.env.secondary': '/opt/ccy-canvas/.env.secondary',
    'ccy-canvas.service': '/etc/systemd/system/ccy-canvas.service',
    'ccy-canvas-secondary.service': '/etc/systemd/system/ccy-canvas-secondary.service',
}
SERVICES = {9090: 'ccy-canvas.service', 9091: 'ccy-canvas-secondary.service'}


def run(arguments, **kwargs):
    return subprocess.run(arguments, check=True, timeout=2400, **kwargs)


def event(name, **values):
    try:
        print(json.dumps({'time': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                          'event': name, **values}), flush=True)
    except BrokenPipeError:
        # Complete a safe activation/rollback even if its SSH observer leaves.
        sys.stdout = open(os.devnull, 'w')


def read(path):
    return json.loads(path.read_text())


def file_digest(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def atomic_json(path, value):
    temporary = path.with_suffix('.next')
    temporary.write_text(json.dumps(value, indent=2) + '\n')
    os.replace(temporary, path)


def symlink(path, target):
    temporary = path.with_name(path.name + '.next')
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(target)
    os.replace(temporary, path)


def fetch(url):
    with urllib.request.urlopen(url, timeout=5) as response:
        if response.status != 200:
            raise RuntimeError(f'HTTP {response.status}: {url}')
        return response.read()


def probe_instance(port, revision, attempts=40):
    last = None
    for _ in range(attempts):
        try:
            data = json.loads(fetch(f'http://127.0.0.1:{port}/api/health'))['data']
            if data.get('status') != 'ok' or (revision not in (None, 'legacy') and data.get('version') != revision):
                raise RuntimeError(f'Unexpected API revision on port {port}')
            return data.get('version', 'legacy')
        except (OSError, ValueError, KeyError, RuntimeError) as error:
            last = error
            if attempts > 1:
                time.sleep(1)
    raise RuntimeError(f'Instance on {port} is unhealthy: {last}')


class Assets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []

    def handle_starttag(self, tag, attributes):
        values = dict(attributes)
        if tag == 'script' and values.get('src'):
            self.paths.append(values['src'])
        if tag == 'link' and values.get('rel') in ('stylesheet', 'modulepreload'):
            self.paths.append(values.get('href', ''))


def public_probe(config, revision):
    base = config['base_url']
    deployed = json.loads(fetch(urllib.parse.urljoin(base, 'release.json')))
    if deployed['commit'] != revision:
        raise RuntimeError('Frontend release does not match backend')
    parser = Assets()
    parser.feed(fetch(base).decode())
    if not parser.paths:
        raise RuntimeError('Frontend has no entry assets')
    for item in parser.paths:
        url = urllib.parse.urljoin(base, item)
        if urllib.parse.urlparse(url).netloc == urllib.parse.urlparse(base).netloc:
            fetch(url)


def route(config, primary=True, secondary=True):
    """Change only the two existing CCY upstream entries, preserving other sites."""
    path = Path(config['nginx_file'])
    before = path.read_text()
    text = before
    for port, enabled in [(9090, primary), (9091, secondary)]:
        pattern = rf'(server\s+127\.0\.0\.1:{port}\b)([^;]*);'
        def replacement(match):
            options = re.sub(r'\s+down\b', '', match[2])
            return match[1] + options + ('' if enabled else ' down') + ';'
        text, count = re.subn(pattern, replacement, text)
        if count != 1:
            raise RuntimeError(f'Expected one CCY upstream on {port}')
    path.write_text(text)
    try:
        run(['nginx', '-t'], capture_output=True)
        run(['systemctl', 'reload', 'nginx'])
    except BaseException:
        path.write_text(before)
        raise


def restart(config, service):
    # TSTP stops queue intake but preserves active tasks and HTTP. SIGTERM then
    # waits for the worker's graceful drain; systemd must allow at least 40 min.
    result = subprocess.run(['systemctl', 'kill', '--kill-whom=main', '--signal=TSTP', service],
                            capture_output=True, timeout=15)
    if result.returncode:
        event('quiesce_unavailable', service=service)
    run(['systemctl', 'restart', service])


def healthy_instances():
    # The symlink is only a launch path. A half-finished roll may still have
    # one old and one new process, so check the running processes themselves.
    live = {}
    for port in SERVICES:
        try:
            live[port] = probe_instance(port, None, attempts=1)
        except RuntimeError:
            event('instance_unavailable', port=port)
    return live


def roll(config, target, recovering=False):
    root = Path(config['root'])
    revision = read(target / 'release.json')['commit']
    live = healthy_instances()
    if not live and not recovering:
        raise RuntimeError('No healthy upstream to carry traffic during deployment')
    symlink(root / 'current', target)
    # Prefer an already-restored instance, otherwise preserve the surviving
    # upstream. Never restart the last healthy server to repair its peer.
    serving = next((p for p in live if live[p] == revision), next(iter(live), None))
    order = (9090, 9091) if serving == 9091 else (9091, 9090)
    for port in order:
        if serving is not None:
            route(config, primary=serving == 9090, secondary=serving == 9091)
        # Bootstrap must restart legacy processes to pick up systemd drop-ins.
        if revision == 'legacy' or live.get(port) != revision:
            restart(config, SERVICES[port])
        probe_instance(port, revision)
        serving = port
    route(config)
    symlink(root / 'web', target)
    public_probe(config, revision)


def record_activation(root, target, verified):
    previous = next((p for p in verified if p != target), None)
    if previous:
        symlink(root / 'previous', previous)
    else:
        (root / 'previous').unlink(missing_ok=True)
    atomic_json(root / 'state.json', {'current': target.name, 'previous': previous.name if previous else None,
                                     'commit': read(target / 'release.json')['commit'], 'format': 2})
    return previous


def activate(config, target):
    root = Path(config['root'])
    old = (root / 'current').resolve(strict=True)
    verified = rollback_candidates(config, target)
    # A lost confirmation can leave a healthy but unverified application
    # running. It may carry traffic during the roll, never be the fallback.
    fallback = next((p for p in verified if p != target), None)
    already_active = target == old and (root / 'web').resolve() == target
    try:
        if already_active:
            revision = read(target / 'release.json')['commit']
            for port in SERVICES:
                probe_instance(port, revision)
            public_probe(config, revision)
        else:
            roll(config, target)
        previous = record_activation(root, target, verified)
    except BaseException:
        # During a manual rollback from an unconfirmed release there may be
        # only one verified build. Retry it, never revert to the unverified one.
        if fallback is None and target in verified and not already_active:
            fallback = target
        if fallback is not None:
            roll(config, fallback, recovering=True)
            record_activation(root, fallback, [p for p in verified if p != target])
            event('automatic_rollback_passed', release=fallback.name)
        raise
    event('already_active' if already_active else 'activation_passed', release=target.name,
          previous=previous.name if previous else None)


def sql(config, query):
    response = run(['docker', 'exec', '-i', config['postgres_container'], 'psql', '-X', '-q', '-A', '-t',
                    '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'ccy_canvas'],
                   input=query, text=True, capture_output=True)
    return response.stdout.strip()


def verified_backups(root):
    # Previous versions wrote a single dump checksum; new snapshots also
    # verify the copied configuration. Never rotate unrelated folders.
    snapshots = []
    for path in root.iterdir():
        if not SNAPSHOT.fullmatch(path.name) or path.is_symlink() or not path.is_dir():
            continue
        try:
            manifest = read(path / 'backup.json')
            files = set(BACKUP_CONFIG) | {'nginx.conf'}
            checksums = manifest.get('config')
            if 'config' in manifest and (not isinstance(checksums, dict) or set(checksums) != files):
                continue
            if any(not (path / name).is_file() or (path / name).is_symlink()
                   or (checksums and file_digest(path / name) != checksums[name]) for name in files):
                continue
            dump = path / 'database.dump'
            if dump.is_file() and not dump.is_symlink() and dump.stat().st_size and file_digest(dump) == manifest['sha256']:
                snapshots.append(path)
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            continue
    return sorted(snapshots, reverse=True)


def backup(config):
    root = Path(config['backup_root'])
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    existing = verified_backups(root)
    required = config.get('minimum_free_bytes', 1800 * 1024 * 1024)
    if existing:
        required = max(required, int((existing[0] / 'database.dump').stat().st_size * 1.15) + 250 * 1024 * 1024)
    # An unsuccessful attempt must never consume either recovery slot.
    while shutil.disk_usage(root).free < required and len(existing) > 2:
        oldest = existing.pop()
        if oldest.parent.resolve() == root.resolve():
            shutil.rmtree(oldest)
    if shutil.disk_usage(root).free < required:
        raise RuntimeError('Insufficient free space for a verified database backup')
    destination = root / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S.%f')
    temporary = Path(tempfile.mkdtemp(prefix='.ccy-backup-', dir=root))
    try:
        dump = temporary / 'database.dump'
        with dump.open('wb') as output:
            run(['docker', 'exec', config['postgres_container'], 'pg_dump', '-U', 'postgres', '-d', 'ccy_canvas', '-Fc'], stdout=output)
        with dump.open('rb') as source:
            # Read all data blocks, not just the archive's table of contents.
            run(['docker', 'exec', '-i', config['postgres_container'], 'pg_restore', '--file=/dev/null'],
                stdin=source, stdout=subprocess.DEVNULL)
        files = {**BACKUP_CONFIG, 'nginx.conf': config['nginx_file']}
        for name, path in files.items():
            shutil.copy2(path, temporary / name)
        atomic_json(temporary / 'backup.json', {'sha256': file_digest(dump),
                    'config': {name: file_digest(temporary / name) for name in files}})
        temporary.rename(destination)
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)
    event('backup_verified', directory=str(destination), bytes=(destination / 'database.dump').stat().st_size)
    return destination


def applied_migrations(config):
    return json.loads(sql(config, "SELECT COALESCE(json_object_agg(name,sha256),'{}'::json) FROM public.ccy_deploy_migrations;"))


def migrations(config, target):
    applied = applied_migrations(config)
    files = {p.name: p for p in sorted((target / 'migrations').glob('*.sql'))}
    hashes = {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in files.items()}
    for name, digest in applied.items():
        if hashes.get(name) != digest:
            raise RuntimeError(f'Applied migration was changed or removed: {name}')
    pending = [name for name in files if name not in applied]
    if not pending:
        return
    policy = read(target / 'migration-policy.json')['backward_compatible']
    statements = ['BEGIN;', 'SELECT pg_advisory_xact_lock(2081719112);',
                  "SET LOCAL lock_timeout='10s';", "SET LOCAL statement_timeout='120s';"]
    for name in pending:
        if not re.fullmatch(r'\d{3}_[a-z0-9_]+\.sql', name) or policy.get(name) != hashes[name]:
            raise RuntimeError(f'Pending migration needs explicit backward-compatible checksum approval: {name}')
        statements += [files[name].read_text(),
                       f"INSERT INTO public.ccy_deploy_migrations(name,sha256) VALUES ('{name}','{hashes[name]}');"]
    statements += ['COMMIT;']
    sql(config, '\n'.join(statements))
    event('migrations_applied', names=pending)


def release_metadata(target):
    if target.is_symlink() or not target.is_dir():
        raise RuntimeError('Release is not retained')
    revision = 'legacy' if target.name == 'baseline' else target.name
    if revision != 'legacy' and not REVISION.fullmatch(revision):
        raise RuntimeError('Unexpected release name')
    if any(read(path)['commit'] != revision for path in (target / 'release.json', target / 'dist/release.json')):
        raise RuntimeError('Release revision mismatch')
    digest = 'legacy' if revision == 'legacy' else (target / '.sha256').read_text().strip()
    if revision != 'legacy' and not DIGEST.fullmatch(digest):
        raise RuntimeError('Release checksum is missing')
    schemas = {path.name: file_digest(path) for path in (target / 'migrations').glob('*.sql')}
    if not schemas:
        raise RuntimeError('Release has no migrations')
    return {'commit': revision, 'sha256': digest, 'migrations': schemas}


def accepted(target):
    try:
        return read(target / '.accepted.json') == release_metadata(target)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        return False


def accepted_releases(root):
    return sorted((path for path in (root / 'releases').iterdir() if accepted(path)),
                  key=lambda path: (path / '.accepted.json').stat().st_mtime_ns, reverse=True)


def incompatible_migration(metadata, applied):
    # Newer additive migrations may remain installed after an app rollback.
    return next((name for name, digest in metadata['migrations'].items()
                 if applied.get(name) != digest), None)


def check_compatibility(config, metadata):
    name = incompatible_migration(metadata, applied_migrations(config))
    if name is not None:
        raise RuntimeError(f'Incompatible or missing migration: {name}')


def rollback_candidates(config, target):
    root = Path(config['root'])
    current = (root / 'current').resolve(strict=True)
    applied = applied_migrations(config)
    verified = [p for p in accepted_releases(root)
                if incompatible_migration(read(p / '.accepted.json'), applied) is None]
    # Preserve the active verified release on a manual rollback. Otherwise
    # accepted_releases already orders by most recent successful confirmation.
    verified.sort(key=lambda p: p != current)
    if not verified and not (current == target and (root / 'web').resolve() == target):
        raise RuntimeError('No verified compatible rollback release. Reverify the active deployment first.')
    return verified


def upgrade_state(config):
    # Older gateways wrote state only after all probes passed. Import only the
    # recorded current/previous pair with matching pointers, never arbitrary
    # SHA directories (failed candidates also existed in releases/).
    root = Path(config['root'])
    state = read(root / 'state.json')
    if state.get('format') == 2:
        return
    for pointer in ('current', 'previous'):
        if not state.get(pointer):
            continue
        target = (root / pointer).resolve(strict=True)
        if target.parent != root / 'releases' or target.name != state[pointer]:
            raise RuntimeError('Legacy state does not match release pointers')
        metadata = release_metadata(target)
        if pointer == 'current' and metadata['commit'] != state['commit']:
            raise RuntimeError('Legacy release commit mismatch')
        check_compatibility(config, metadata)
        atomic_json(target / '.accepted.json', metadata)
    atomic_json(root / 'state.json', {**state, 'format': 2})


def confirm(config, revision):
    root = Path(config['root'])
    target = root / 'releases' / revision
    if (root / 'current').resolve(strict=True) != target or (root / 'web').resolve(strict=True) != target:
        raise RuntimeError('Only the active release can be confirmed')
    if read(root / 'state.json')['commit'] != revision:
        raise RuntimeError('Release activation has not completed')
    metadata = release_metadata(target)
    check_compatibility(config, metadata)
    atomic_json(target / '.accepted.json', metadata)
    event('deployment_passed', commit=revision)
    prune(config)


def rollback(config, revision):
    root = Path(config['root'])
    target = ((root / 'previous').resolve(strict=True) if revision == 'previous' else root / 'releases' / revision)
    if target.parent != root / 'releases' or not accepted(target):
        raise RuntimeError('Rollback requires a retained, successfully verified release')
    check_compatibility(config, read(target / '.accepted.json'))
    activate(config, target)
    event('rollback_passed', release=target.name)


def unpack(stream, destination, digest):
    with tempfile.TemporaryFile() as archive:
        hasher = hashlib.sha256()
        total = 0
        while block := stream.read(1024 * 1024):
            total += len(block)
            if total > 200 * 1024 * 1024:
                raise RuntimeError('Release exceeds 200 MiB')
            hasher.update(block)
            archive.write(block)
        if hasher.hexdigest() != digest:
            raise RuntimeError('Release checksum mismatch')
        archive.seek(0)
        with tarfile.open(fileobj=archive, mode='r:gz') as bundle:
            members = bundle.getmembers()
            if len(members) > 12000 or sum(x.size for x in members) > 500 * 1024 * 1024:
                raise RuntimeError('Release extraction limits exceeded')
            names = set()
            for member in members:
                name = Path(member.name)
                if name.parts and name.parts[0] in ('.accepted.json', '.accepted.next', '.sha256'):
                    raise RuntimeError('Release cannot supply gateway-owned metadata')
                if name.anchor or '..' in name.parts or not (member.isdir() or member.isfile()):
                    raise RuntimeError('Unsafe archive member')
                if name.as_posix() in names:
                    raise RuntimeError('Duplicate archive member')
                names.add(name.as_posix())
            for member in members:
                path = destination / member.name
                if member.isdir():
                    path.mkdir(parents=True, exist_ok=True)
                else:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with bundle.extractfile(member) as source, path.open('wb') as output:
                        shutil.copyfileobj(source, output)
                    path.chmod(0o755 if Path(member.name).as_posix() == 'bin/ccy-canvas-api' else 0o644)
        # mkdtemp starts with 0700. Published releases contain no credentials;
        # the unprivileged service and Nginx must be able to traverse this root.
        destination.chmod(0o755)


def validate_artifact_url(url):
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or '').lower()
    allowed = host.endswith('.blob.core.windows.net') or host.endswith('.actions.githubusercontent.com')
    if parsed.scheme != 'https' or not allowed or parsed.username or parsed.password or parsed.port not in (None, 443):
        raise RuntimeError('Artifact URL must be a signed GitHub Actions storage URL')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def download_artifact(url, destination):
    """Bounded range downloads avoid the slow single SSH data connection."""
    validate_artifact_url(url)
    deadline = time.monotonic() + 900
    def open_range(start, end):
        request = urllib.request.Request(url, headers={'Range': f'bytes={start}-{end}'})
        return urllib.request.build_opener(NoRedirect()).open(request, timeout=30)
    with open_range(0, 0) as response:
        header = response.headers.get('Content-Range', '')
        match = re.fullmatch(r'bytes 0-0/(\d+)', header)
        if response.status != 206 or not match:
            raise RuntimeError('Artifact storage did not honor the range request')
        size = int(match[1])
    if not 0 < size <= 220 * 1024 * 1024:
        raise RuntimeError('Artifact download exceeds its size limit')
    os.ftruncate(destination.fileno(), size)
    chunk_size = 1024 * 1024
    def download_part(start):
        end = min(start + chunk_size, size) - 1
        with open_range(start, end) as response:
            if response.status != 206 or response.headers.get('Content-Range') != f'bytes {start}-{end}/{size}':
                raise RuntimeError('Artifact range response does not match the requested bytes')
            data = bytearray()
            while block := response.read(min(65536, end - start + 2 - len(data))):
                data.extend(block)
                if len(data) > end - start + 1 or time.monotonic() > deadline:
                    raise RuntimeError('Artifact range exceeded its size or time limit')
        if len(data) != end - start + 1:
            raise RuntimeError('Incomplete artifact range')
        os.pwrite(destination.fileno(), data, start)
        return len(data)
    def download(start):
        for attempt in range(3):
            try:
                return download_part(start)
            except OSError as error:
                code = getattr(error, 'code', 500)
                if attempt == 2 or time.monotonic() > deadline or code < 500 and code not in (408, 429):
                    raise
                time.sleep(attempt + 1)
    received = 0
    with ThreadPoolExecutor(max_workers=8) as workers:
        for completed in as_completed([workers.submit(download, offset) for offset in range(0, size, chunk_size)]):
            received += completed.result()
            event('artifact_download_progress', received=received, total=size)
    destination.seek(0)


def pull(config, revision, digest, url, require_confirmation=False):
    with tempfile.TemporaryFile() as archive:
        download_artifact(url, archive)
        with zipfile.ZipFile(archive) as bundle:
            required = {'release.tar.gz', 'release.tar.gz.sha256'}
            if len(bundle.infolist()) != 2 or set(bundle.namelist()) != required:
                raise RuntimeError('Unexpected artifact ZIP contents')
            if bundle.getinfo('release.tar.gz').file_size > 200 * 1024 * 1024 or bundle.getinfo('release.tar.gz.sha256').file_size > 1024:
                raise RuntimeError('Artifact ZIP extraction limits exceeded')
            checksum = bundle.read('release.tar.gz.sha256').decode().split()
            if len(checksum) != 2 or checksum != [digest, 'release.tar.gz']:
                raise RuntimeError('Artifact checksum metadata does not match the release')
            with bundle.open('release.tar.gz') as source:
                deploy(config, revision, digest, source, require_confirmation)


def deploy(config, revision, digest, stream, require_confirmation=False):
    root = Path(config['root'])
    release = root / 'releases' / revision
    temporary = Path(tempfile.mkdtemp(prefix='.incoming-', dir=root / 'releases'))
    try:
        unpack(stream, temporary, digest)
        if read(temporary / 'release.json')['commit'] != revision or read(temporary / 'dist/release.json')['commit'] != revision:
            raise RuntimeError('Artifact revision mismatch')
        if (temporary / 'bin/ccy-canvas-api').read_bytes()[:4] != b'\x7fELF':
            raise RuntimeError('Backend is not a Linux ELF binary')
        if not (temporary / 'dist/index.html').is_file():
            raise RuntimeError('Frontend entry is missing')
        if release.exists() and (release / '.sha256').read_text().strip() != digest:
            raise RuntimeError('Immutable release already exists with different contents')
        candidate = release if release.exists() else temporary
        # Stop before migrations if there is no safe way back. Activation
        # repeats this check against the post-migration ledger before routing.
        rollback_candidates(config, release)
        snapshot = backup(config)
        migrations(config, candidate)
        # Keep immutable hashed assets from previous releases available to open tabs.
        shutil.copytree(candidate / 'dist/assets', root / 'assets', dirs_exist_ok=True)
        if candidate == temporary:
            (temporary / '.sha256').write_text(digest + '\n')
            temporary.rename(release)
        try:
            activate(config, release)
        except BaseException:
            if candidate == temporary and all((root / pointer).resolve() != release for pointer in ('current', 'web', 'previous')):
                shutil.rmtree(release)
            raise
        if require_confirmation:
            event('awaiting_public_confirmation', commit=revision, backup=str(snapshot))
        else:
            confirm(config, revision)
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def prune(config):
    root = Path(config['root'])
    keep = {(root / name).resolve() for name in ('current', 'previous') if (root / name).exists()}
    releases = accepted_releases(root)
    keep.update(releases[:5])
    # Include unconfirmed/legacy directories in cleanup only after a normal
    # retention window. They must never displace a confirmed fallback.
    others = sorted((path for path in (root / 'releases').iterdir()
                     if REVISION.fullmatch(path.name) and not path.is_symlink() and path.is_dir()
                     and (path / '.sha256').is_file() and path not in releases),
                    key=lambda path: path.stat().st_mtime, reverse=True)
    releases.extend(others[5:])
    for path in releases:
        if path not in keep and path.parent.resolve() == (root / 'releases').resolve():
            shutil.rmtree(path)
    backups = verified_backups(Path(config['backup_root']))
    for path in backups[2:]:
        if path.parent.resolve() == Path(config['backup_root']).resolve():
            shutil.rmtree(path)


def main():
    if os.geteuid() != 0 or len(sys.argv) != 2:
        raise SystemExit('Use the restricted deployment entrypoint')
    os.umask(0o022)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    config = read(CONFIG)
    command = sys.argv[1].split()
    root = Path(config['root'])
    with open('/run/lock/ccy-cicd.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if command and command[0] in ('deploy', 'pull', 'rollback'):
            upgrade_state(config)
        if len(command) == 3 and command[0] == 'deploy' and REVISION.fullmatch(command[1]) and DIGEST.fullmatch(command[2]):
            deploy(config, command[1], command[2], sys.stdin.buffer)
        elif len(command) == 3 and command[0] == 'pull' and REVISION.fullmatch(command[1]) and DIGEST.fullmatch(command[2]):
            payload = sys.stdin.buffer.read(16385)
            if len(payload) > 16384:
                raise RuntimeError('Artifact request metadata is too large')
            request = json.loads(payload)
            pull(config, command[1], command[2], request['url'], request.get('require_confirmation') is True)
        elif len(command) == 2 and command[0] == 'confirm' and REVISION.fullmatch(command[1]):
            confirm(config, command[1])
        elif command == ['status']:
            target = (root / 'current').resolve(strict=True)
            revision = read(target / 'release.json')['commit']
            for port in (9090, 9091):
                probe_instance(port, revision, attempts=1)
            public_probe(config, revision)
            event('healthy', commit=revision, release=target.name)
        elif len(command) == 2 and command[0] == 'rollback' and (command[1] == 'previous' or REVISION.fullmatch(command[1])):
            rollback(config, command[1])
        else:
            raise SystemExit('Allowed: status | deploy/pull <commit> <sha256> | confirm <commit> | rollback <previous|commit>')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        event('operation_failed', error=str(error))
        raise SystemExit(1)
