import hashlib
from contextlib import ExitStack
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import zipfile

spec = importlib.util.spec_from_file_location('release', Path(__file__).with_name('release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_download_url_rejects_non_storage_destinations(self):
        for url in ['http://example.blob.core.windows.net/a', 'https://127.0.0.1/a',
                    'https://example.blob.core.windows.net.evil.test/a',
                    'https://user@example.blob.core.windows.net/a', 'https://example.blob.core.windows.net:8443/a']:
            with self.subTest(url=url), self.assertRaises(RuntimeError):
                release.validate_artifact_url(url)
        release.validate_artifact_url('https://example.blob.core.windows.net/artifact?sig=short-lived')

    def test_parallel_ranges_reassemble_the_exact_archive(self):
        content = bytes(range(256)) * 10000
        class Response(io.BytesIO):
            status = 206
            def __init__(self, start, end):
                super().__init__(content[start:end+1])
                self.headers = {'Content-Range': f'bytes {start}-{end}/{len(content)}'}
        def request(req, **kwargs):
            start, end = map(int, req.get_header('Range').removeprefix('bytes=').split('-'))
            return Response(start, end)
        with patch.object(release.urllib.request, 'build_opener', return_value=Mock(open=request)), tempfile.TemporaryFile() as target:
            release.download_artifact('https://example.blob.core.windows.net/artifact?sig=test', target)
            self.assertEqual(target.read(), content)

    def test_parallel_range_retries_a_transient_read_failure(self):
        content = b'verified archive bytes'
        requests = []
        class Response(io.BytesIO):
            status = 206
            def __init__(self, end):
                super().__init__(content[:end+1])
                self.headers = {'Content-Range': f'bytes 0-{end}/{len(content)}'}
        def request(req, **kwargs):
            end = int(req.get_header('Range').split('-')[1])
            requests.append(end)
            if len(requests) == 2:
                raise OSError('temporary transport failure')
            return Response(end)
        with patch.object(release.urllib.request, 'build_opener', return_value=Mock(open=request)), patch.object(release.time, 'sleep'), tempfile.TemporaryFile() as target:
            release.download_artifact('https://example.blob.core.windows.net/artifact?sig=test', target)
            self.assertEqual(target.read(), content)
            self.assertEqual(len(requests), 3)

    def test_pull_rejects_unexpected_zip_entries(self):
        def download(url, target):
            with zipfile.ZipFile(target, 'w') as bundle:
                bundle.writestr('../outside', b'unsafe')
            target.seek(0)
        with patch.object(release, 'download_artifact', side_effect=download), patch.object(release, 'deploy') as deploy:
            with self.assertRaisesRegex(RuntimeError, 'ZIP contents'):
                release.pull({}, 'a' * 40, 'b' * 64, 'unused-in-this-test')
            deploy.assert_not_called()

    def test_pull_rejects_checksum_metadata_mismatch(self):
        def download(url, target):
            with zipfile.ZipFile(target, 'w') as bundle:
                bundle.writestr('release.tar.gz', b'package')
                bundle.writestr('release.tar.gz.sha256', 'c' * 64 + '  release.tar.gz\n')
            target.seek(0)
        with patch.object(release, 'download_artifact', side_effect=download), patch.object(release, 'deploy') as deploy:
            with self.assertRaisesRegex(RuntimeError, 'checksum metadata'):
                release.pull({}, 'a' * 40, 'b' * 64, 'unused-in-this-test')
            deploy.assert_not_called()

    def test_approved_migration_checksums_match_committed_sql(self):
        root = Path(__file__).resolve().parents[2]
        policy = json.loads((root / 'deploy/cicd/migration-policy.json').read_text())
        for name, digest in policy['backward_compatible'].items():
            self.assertEqual(hashlib.sha256((root / 'backend/db/migrations' / name).read_bytes()).hexdigest(), digest, name)

    def bundle(self, name, kind=None):
        output = io.BytesIO()
        with tarfile.open(fileobj=output, mode='w:gz') as archive:
            member = tarfile.TarInfo(name)
            if kind is not None:
                member.type = kind
                member.linkname = 'fixture'
            else:
                member.size = 4
            archive.addfile(member, io.BytesIO(b'data') if kind is None else None)
        return output.getvalue()

    def test_bad_checksum_never_extracts(self):
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(RuntimeError, 'checksum'):
                release.unpack(io.BytesIO(self.bundle('dist/index.html')), Path(temporary), '0' * 64)
            self.assertEqual(list(Path(temporary).iterdir()), [])

    def test_archive_rejects_traversal_and_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            destination = root / 'extract'
            destination.mkdir()
            # Even a regression must only create files inside this fixture.
            absolute = (root / 'outside').as_posix()
            rooted = absolute.removeprefix(root.drive)
            for name, kind in [('../escape', None), (absolute, None), (rooted, None), ('link', tarfile.SYMTYPE)]:
                data = self.bundle(name, kind)
                with self.subTest(name=name):
                    with self.assertRaisesRegex(RuntimeError, 'Unsafe'):
                        release.unpack(io.BytesIO(data), destination, hashlib.sha256(data).hexdigest())
                    self.assertEqual(list(destination.iterdir()), [])
                    self.assertEqual(list(root.iterdir()), [destination])

    def test_archive_cannot_supply_its_own_acceptance_record(self):
        data = self.bundle('./.accepted.json')
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(RuntimeError, 'gateway-owned'):
                release.unpack(io.BytesIO(data), Path(temporary), hashlib.sha256(data).hexdigest())

    def test_packaged_binary_retains_execute_permission(self):
        data = self.bundle('./bin/ccy-canvas-api')
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            release.unpack(io.BytesIO(data), root, hashlib.sha256(data).hexdigest())
            self.assertEqual((root / 'bin/ccy-canvas-api').stat().st_mode & 0o777, 0o755)
            self.assertEqual(root.stat().st_mode & 0o777, 0o755)

    def test_nginx_changes_only_canvas_upstreams(self):
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / 'nginx.conf'
            config.write_text('upstream ccy_canvas_backend {\n server 127.0.0.1:9090 max_fails=2;\n server 127.0.0.1:9091 max_fails=2;\n}\nlocation /api/ { proxy_pass http://127.0.0.1:8080; }\n')
            with patch.object(release, 'run'):
                release.route({'nginx_file': str(config)}, primary=False, secondary=True)
                text = config.read_text()
                self.assertIn('9090 max_fails=2 down;', text)
                self.assertNotIn('9091 max_fails=2 down;', text)
                self.assertIn('proxy_pass http://127.0.0.1:8080;', text)

    def test_failed_candidate_runs_complete_rollback(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            old, new = [root / 'releases' / (letter * 40) for letter in 'ab']
            for path in (old, new):
                self.make_release(path, path.name)
            release.symlink(root / 'current', old)
            metadata = release.release_metadata(old)
            release.atomic_json(old / '.accepted.json', metadata)
            with patch.object(release, 'applied_migrations', return_value=metadata['migrations']), \
                    patch.object(release, 'roll', side_effect=[RuntimeError('bad health'), None]) as roll:
                with self.assertRaisesRegex(RuntimeError, 'bad health'):
                    release.activate({'root': str(root)}, new)
                self.assertEqual(roll.call_args_list[0].args[1], new)
                self.assertEqual(roll.call_args_list[1].args[1], old)
                self.assertFalse((root / 'previous').exists())

    def test_each_roll_failure_preserves_a_healthy_upstream_through_rollback(self):
        for failure in ('restart-9091', 'restart-9090', 'probe-9091', 'probe-9090', 'public'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as temporary, ExitStack() as stack:
                root = Path(temporary).resolve()
                old, new = root / 'releases/old', root / 'releases/new'
                for path in [old, new]:
                    path.mkdir(parents=True)
                    (path / 'release.json').write_text(json.dumps({'commit': path.name}))
                for pointer in ['current', 'web']:
                    release.symlink(root / pointer, old)
                stack.enter_context(patch.object(release, 'rollback_candidates', return_value=[old]))
                running = {9090: 'old', 9091: 'old'}
                active = {9090, 9091}
                routes = []

                def target():
                    return (root / 'current').resolve().name

                def route(config, primary=True, secondary=True):
                    active.clear()
                    if primary:
                        active.add(9090)
                    if secondary:
                        active.add(9091)
                    routes.append(active.copy())
                    self.assertTrue(active)
                    self.assertTrue(active <= running.keys(), routes)

                def restart(config, service):
                    port = next(p for p, s in release.SERVICES.items() if service == s)
                    self.assertNotIn(port, active)
                    running.pop(port, None)
                    self.assertTrue(active & running.keys(), routes)
                    if target() == 'new' and failure == f'restart-{port}':
                        raise RuntimeError(failure)
                    running[port] = target()

                def probe(port, revision, attempts=40):
                    if revision == 'new' and failure == f'probe-{port}':
                        running.pop(port)
                    if port not in running:
                        raise RuntimeError(failure)
                    if revision is not None:
                        self.assertEqual(running[port], revision)
                    return running[port]

                def public(config, revision):
                    if revision == 'new' and failure == 'public':
                        raise RuntimeError(failure)

                for name, fn in [('route', route), ('restart', restart), ('probe_instance', probe), ('public_probe', public)]:
                    stack.enter_context(patch.object(release, name, fn))
                with self.assertRaisesRegex(RuntimeError, failure):
                    release.activate({'root': str(root)}, new)
                self.assertEqual(target(), 'old')
                self.assertEqual((root / 'web').resolve(), old)
                self.assertEqual(running, {9090: 'old', 9091: 'old'})
                self.assertEqual(active, {9090, 9091})

    def make_release(self, folder, revision):
        for sub in ['bin', 'dist/assets', 'migrations']:
            (folder / sub).mkdir(parents=True, exist_ok=True)
        for sub in ['dist/release.json', 'release.json']:
            (folder / sub).write_text(json.dumps({'commit': revision}))
        (folder / 'bin/ccy-canvas-api').write_bytes(b'\x7fELF')
        (folder / 'dist/index.html').write_text('index')
        (folder / 'migrations/001_example.sql').write_text('SELECT 1;')
        (folder / '.sha256').write_text('f' * 64)

    def test_failed_or_unconfirmed_releases_cannot_be_selected_by_sha(self):
        for failure in ('backup', 'migrations', 'activate', 'external'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as temporary, ExitStack() as stack:
                root = Path(temporary).resolve()
                revision = 'b' * 40
                (root / 'releases').mkdir()
                config = {'root': str(root)}
                stack.enter_context(patch.object(release, 'rollback_candidates', return_value=[]))
                stack.enter_context(patch.object(release, 'unpack', side_effect=lambda stream, path, digest: self.make_release(path, revision)))
                for name in ('backup', 'migrations', 'activate'):
                    stack.enter_context(patch.object(release, name, side_effect=RuntimeError(failure) if name == failure else None))
                if failure == 'external':
                    release.deploy(config, revision, 'f' * 64, None, require_confirmation=True)
                else:
                    with self.assertRaisesRegex(RuntimeError, failure):
                        release.deploy(config, revision, 'f' * 64, None, require_confirmation=True)
                with self.assertRaisesRegex(RuntimeError, 'successfully verified'):
                    release.rollback(config, revision)

    def test_lost_confirmation_then_failed_roll_recovers_last_compatible_release(self):
        with tempfile.TemporaryDirectory() as temporary, ExitStack() as stack:
            root = Path(temporary).resolve()
            config = {'root': str(root)}
            a, b, c, invalid = [root / 'releases' / (letter * 40) for letter in 'abcd']
            for path in (a, b, c, invalid):
                self.make_release(path, path.name)
            release.atomic_json(a / '.accepted.json', release.release_metadata(a))
            (invalid / 'migrations/002_unavailable.sql').write_text('SELECT 2;')
            release.atomic_json(invalid / '.accepted.json', release.release_metadata(invalid))
            for pointer in ('current', 'web'):
                release.symlink(root / pointer, a)
            stack.enter_context(patch.object(release, 'applied_migrations',
                                             return_value=release.release_metadata(a)['migrations']))
            running = {9090: a.name, 9091: a.name}
            active = set(running)

            def route(config, primary=True, secondary=True):
                active.clear()
                if primary:
                    active.add(9090)
                if secondary:
                    active.add(9091)
                self.assertTrue(active and active <= running.keys())

            def restart(config, service):
                port = next(p for p, name in release.SERVICES.items() if name == service)
                self.assertNotIn(port, active)
                running.pop(port, None)
                self.assertTrue(active & running.keys())
                target = (root / 'current').resolve()
                if target == c and port == 9090:
                    raise RuntimeError('failed second restart')
                running[port] = target.name

            def probe(port, revision, attempts=40):
                if port not in running:
                    raise RuntimeError('offline')
                if revision is not None:
                    self.assertEqual(running[port], revision)
                return running[port]

            stack.enter_context(patch.object(release, 'route', route))
            stack.enter_context(patch.object(release, 'restart', restart))
            stack.enter_context(patch.object(release, 'probe_instance', probe))
            stack.enter_context(patch.object(release, 'public_probe'))
            release.activate(config, b)  # Connection lost before confirm.
            self.assertFalse(release.accepted(b))
            self.assertEqual((root / 'previous').resolve(), a)
            with self.assertRaisesRegex(RuntimeError, 'failed second restart'):
                release.activate(config, c)
            self.assertEqual(running, {9090: a.name, 9091: a.name})
            self.assertEqual(active, set(running))
            for pointer in ('current', 'web'):
                self.assertEqual((root / pointer).resolve(), a)
            self.assertEqual(release.read(root / 'state.json'),
                             {'current': a.name, 'previous': None, 'commit': a.name, 'format': 2})
            self.assertFalse((root / 'previous').exists())
            self.assertFalse(release.accepted(b))
            self.assertFalse(release.accepted(c))

    def test_no_compatible_confirmed_release_stops_before_migrations_and_switch(self):
        with tempfile.TemporaryDirectory() as temporary, ExitStack() as stack:
            root = Path(temporary).resolve()
            config = {'root': str(root)}
            current, candidate = [root / 'releases' / (letter * 40) for letter in 'ab']
            self.make_release(current, current.name)
            release.atomic_json(current / '.accepted.json', release.release_metadata(current))
            for pointer in ('current', 'web'):
                release.symlink(root / pointer, current)
            stack.enter_context(patch.object(release, 'unpack', side_effect=lambda stream, path, digest:
                                             self.make_release(path, candidate.name)))
            stack.enter_context(patch.object(release, 'applied_migrations', return_value={}))
            for name in ('backup', 'migrations', 'roll'):
                stack.enter_context(patch.object(release, name, side_effect=AssertionError(name)))
            with self.assertRaisesRegex(RuntimeError, 'No verified compatible'):
                release.deploy(config, candidate.name, 'f' * 64, None, require_confirmation=True)
            with self.assertRaisesRegex(RuntimeError, 'No verified compatible'):
                release.activate(config, candidate)
            self.assertEqual((root / 'current').resolve(), current)
            self.assertFalse(candidate.exists())

    def test_reverification_and_manual_rollback_do_not_promote_an_unconfirmed_build(self):
        with tempfile.TemporaryDirectory() as temporary, ExitStack() as stack:
            root = Path(temporary).resolve()
            config = {'root': str(root)}
            a, b = [root / 'releases' / (letter * 40) for letter in 'ab']
            for path in (a, b):
                self.make_release(path, path.name)
            for pointer in ('current', 'web'):
                release.symlink(root / pointer, b)
            stack.enter_context(patch.object(release, 'applied_migrations',
                                             return_value=release.release_metadata(a)['migrations']))
            stack.enter_context(patch.object(release, 'probe_instance'))
            stack.enter_context(patch.object(release, 'public_probe'))
            release.activate(config, b)
            self.assertFalse(release.accepted(b))
            release.atomic_json(a / '.accepted.json', release.release_metadata(a))
            release.symlink(root / 'previous', a)
            with patch.object(release, 'roll', side_effect=[RuntimeError('restart interrupted'), None]) as roll:
                with self.assertRaisesRegex(RuntimeError, 'restart interrupted'):
                    release.rollback(config, 'previous')
                self.assertEqual([c.args[1] for c in roll.call_args_list], [a, a])
            self.assertFalse(release.accepted(b))
            self.assertIsNone(release.read(root / 'state.json')['previous'])

    def test_only_legacy_state_pair_imports_and_rollback_checks_migration_subset(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            config = {'root': str(root)}
            old, new, failed = [root / 'releases' / (letter * 40) for letter in 'abc']
            for path in (old, new, failed):
                self.make_release(path, path.name)
            release.symlink(root / 'current', new)
            release.symlink(root / 'previous', old)
            release.atomic_json(root / 'state.json', {'current': new.name, 'previous': old.name, 'commit': new.name})
            applied = release.release_metadata(old)['migrations']
            with patch.object(release, 'applied_migrations', return_value={**applied, '002_added.sql': 'd' * 64}), patch.object(release, 'activate') as activate:
                release.upgrade_state(config)
                self.assertTrue(release.accepted(new))
                self.assertFalse(release.accepted(failed))
                release.rollback(config, 'previous')
                activate.assert_called_once_with(config, old)
                with self.assertRaises(RuntimeError):
                    release.rollback(config, failed.name)
            for ledger in ({}, {'001_example.sql': '0' * 64}):
                with patch.object(release, 'applied_migrations', return_value=ledger), patch.object(release, 'activate') as activate:
                    with self.assertRaisesRegex(RuntimeError, 'Incompatible'):
                        release.rollback(config, old.name)
                    activate.assert_not_called()

    def test_confirmation_is_idempotent_and_bound_to_both_active_pointers(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            config = {'root': str(root), 'backup_root': str(root / 'backups')}
            (root / 'backups').mkdir()
            target = root / 'releases' / ('c' * 40)
            self.make_release(target, target.name)
            release.symlink(root / 'current', target)
            release.symlink(root / 'web', root)
            release.atomic_json(root / 'state.json', {'format': 2, 'commit': target.name})
            with self.assertRaisesRegex(RuntimeError, 'active release'):
                release.confirm(config, target.name)
            self.assertFalse(release.accepted(target))
            release.symlink(root / 'web', target)
            applied = release.release_metadata(target)['migrations']
            with patch.object(release, 'applied_migrations', return_value=applied):
                release.confirm(config, target.name)
                release.confirm(config, target.name)
            self.assertTrue(release.accepted(target))
            (target / 'migrations/001_example.sql').write_text('SELECT 2;')
            self.assertFalse(release.accepted(target))

    def test_failed_backup_does_not_displace_verified_snapshots(self):
        with tempfile.TemporaryDirectory() as temporary, ExitStack() as stack:
            root = Path(temporary).resolve()
            (root / 'releases').mkdir()
            source = root / 'source'
            source.write_text('fixture')
            backups = root / 'backups'
            config = {'root': str(root), 'backup_root': str(backups), 'postgres_container': 'fixture', 'nginx_file': str(source)}

            def postgres(args, **kwargs):
                if 'pg_dump' in args:
                    kwargs['stdout'].write(b'database fixture')
                else:
                    self.assertEqual(kwargs['stdin'].read(), b'database fixture')

            stack.enter_context(patch.object(release, 'BACKUP_CONFIG', {name: str(source) for name in release.BACKUP_CONFIG}))
            stack.enter_context(patch.object(release.shutil, 'disk_usage', return_value=SimpleNamespace(free=10**10)))
            stack.enter_context(patch.object(release, 'run', side_effect=postgres))
            a, b = release.backup(config), release.backup(config)
            with patch.object(release.shutil, 'copy2', side_effect=OSError('interrupted')):
                with self.assertRaisesRegex(OSError, 'interrupted'):
                    release.backup(config)
            self.assertEqual(set(backups.iterdir()), {a, b})
            with patch.object(release.shutil, 'disk_usage', return_value=SimpleNamespace(free=0)):
                with self.assertRaisesRegex(RuntimeError, 'Insufficient'):
                    release.backup(config)
            self.assertEqual(set(backups.iterdir()), {a, b})
            for name in ['unrelated', '20990101T000000']:
                (backups / name).mkdir()
            c = release.backup(config)
            release.prune(config)
            self.assertEqual(release.verified_backups(backups), [c, b])
            self.assertFalse(a.exists())
            self.assertTrue((backups / 'unrelated').exists())
            self.assertTrue((backups / '20990101T000000').exists())
            (c / 'database.dump').write_bytes(b'truncated')
            self.assertEqual(release.verified_backups(backups), [b])

    def test_unapproved_migration_is_not_executed(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'migrations').mkdir()
            (root / 'migrations/057_new.sql').write_text('ALTER TABLE users ADD COLUMN example text;')
            (root / 'migration-policy.json').write_text('{"backward_compatible":{}}')
            with patch.object(release, 'sql', return_value='{}') as query:
                with self.assertRaisesRegex(RuntimeError, 'checksum approval'):
                    release.migrations({}, root)
                self.assertEqual(query.call_count, 1)


if __name__ == '__main__':
    unittest.main()
