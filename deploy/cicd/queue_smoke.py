"""Exercise the release binary against the disposable Actions services."""
import http.cookiejar
import json
import os
import secrets
import subprocess
import time
import urllib.error
import urllib.request


def main():
    if os.getenv('GITHUB_ACTIONS') != 'true' or os.getenv('REDIS_ADDR') != '127.0.0.1:6379':
        raise SystemExit('Only run in the disposable Actions test job')
    container = os.environ['REDIS_CONTAINER']
    client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def request(path, body=None, method=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request('http://127.0.0.1:18080/api/' + path, data=data, method=method,
                                     headers={'Content-Type': 'application/json'})
        with client.open(req, timeout=15) as response:
            return json.load(response)['data']

    request('auth/register', {'email': 'monitor-' + secrets.token_hex(6) + '@example.org',
                              'password': secrets.token_urlsafe(24), 'name': 'CI canvas reader'})
    project = request('app/projects', {'name': 'Redis outage check'})
    canvas = 'app/projects/' + project['id'] + '/canvas'
    previous = request(canvas)
    nodes = [{'id': 'queue-check', 'type': 'text', 'data': {'text': 'persisted before outage'}}]
    request(canvas, {'nodes': nodes, 'edges': [], 'groups': [], 'expected_version': previous['version']}, 'PUT')
    try:
        subprocess.run(['docker', 'stop', '--time', '5', container], check=True)
        try:
            request('health/queue')
            raise AssertionError('Queue outage did not trigger an alert')
        except urllib.error.HTTPError as error:
            assert error.code == 503 and json.load(error)['data']['redis'] == 'unavailable'
        assert request('health')['status'] == 'ok'
        assert request(canvas)['nodes'] == nodes
    finally:
        subprocess.run(['docker', 'start', container], check=True)
    for _ in range(20):
        try:
            queue = request('health/queue')
            assert queue['status'] == queue['redis'] == 'ok'
            print('Queue outage detected, saved canvas remained readable, Redis recovered')
            return
        except urllib.error.HTTPError as error:
            if error.code != 503:
                raise
            time.sleep(1)
    raise AssertionError('Generation queue did not recover')


if __name__ == '__main__':
    main()
