import asyncio
import contextlib
import hashlib
import os
import sys
import time
from types import SimpleNamespace

import boto3
import pytest
from fastapi import Response

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'server', 'src'))

import api_key
import bridge_sync
import bridge_ws
import main

KEY = 'deployment-key'
REQUEST = SimpleNamespace(headers={'x-api-key': KEY}, url=SimpleNamespace(scheme='https'))


@pytest.fixture
def rows(monkeypatch):
    rows = {}
    monkeypatch.setattr(main, '_system_table', lambda: SimpleNamespace(
        put_item=lambda Item: rows.update({Item['sk']: Item}),
        get_item=lambda Key, **_: {'Item': rows[Key['sk']]} if Key['sk'] in rows else {}))
    monkeypatch.setenv('API_KEY_NAME', 'Baton-api-key')
    monkeypatch.setattr(api_key, 'current_key', lambda: KEY)
    monkeypatch.setenv('BRIDGE_IMAGES_BUCKET', 'bucket')
    monkeypatch.setattr(boto3, 'client', lambda *a, **k: SimpleNamespace(generate_presigned_url=lambda *a, **k: 'https://s3.test/b'))
    return rows


def exchange(token):
    response = Response()
    body = asyncio.run(main.exchange_token(main.ExchangeTokenBody(token=token), response))
    return response.status_code, body


def install(token, platform=''):
    return asyncio.run(main.install_with_token(REQUEST, t=token, name=None, platform=platform))


def test_tokens_are_reusable_until_they_expire_or_the_key_rotates(rows, monkeypatch):
    token = asyncio.run(main.start_token(REQUEST, Response()))['token']
    assert exchange(token) == exchange(token) == (200, {'apiKey': KEY})
    assert KEY not in str(rows[token])
    script = install(token)
    assert script.headers['cache-control'] == 'no-store' and f"BATON_API_KEY='{KEY}'" in script.body.decode()
    assert f"apiKey = '{KEY}'" in install(token, 'windows').body.decode()

    monkeypatch.setenv('API_KEY_NAME', 'Baton-api-key-20261028')
    assert exchange(token)[0] == 401 and install(token).status_code == 403
    monkeypatch.setenv('API_KEY_NAME', 'Baton-api-key')
    rows[token]['ttl'] = int(time.time()) - 1
    assert exchange(token)[0] == 401


@pytest.mark.real_key
def test_websocket_and_pinned_account_accept_only_the_current_key(monkeypatch):
    monkeypatch.setattr(api_key, 'current_key', lambda: KEY)
    monkeypatch.setattr(bridge_ws, '_connections_table', SimpleNamespace(put_item=lambda Item: None))
    monkeypatch.delenv('TERMINAL_DIRECT_ENDPOINT', raising=False)
    connect = lambda secret: bridge_ws._handle_connect({'queryStringParameters': {'apiKey': secret, 'role': 'app'},
        'requestContext': {'domainName': 'control.test', 'stage': 'v1'}}, 'c')
    assert connect('guess') == connect('') == {'statusCode': 401}
    assert connect(KEY) == {'statusCode': 200}

    monkeypatch.setenv('ACCOUNT_ID', 'pinned')
    assert api_key.account_id(KEY) == 'pinned'
    assert api_key.account_id('guess') == hashlib.sha256(b'guess').hexdigest()[:16]


@pytest.mark.real_key
def test_an_unreadable_key_is_a_503_not_a_guess(monkeypatch):
    monkeypatch.setattr(api_key, '_cached', (0, None))
    monkeypatch.setattr(boto3, 'client', lambda *a, **k: SimpleNamespace(get_api_keys=lambda **_: 1 / 0))
    monkeypatch.setenv('ACCOUNT_ID', 'pinned')
    with pytest.raises(api_key.KeyUnavailable):
        api_key.account_id(KEY)
    response = asyncio.run(main.key_unavailable(None, api_key.KeyUnavailable()))
    assert response.status_code == 503
    assert bridge_ws._handle_connect({'queryStringParameters': {'apiKey': KEY, 'role': 'app'},
        'requestContext': {'domainName': 'control.test', 'stage': 'v1'}}, 'c') == {'statusCode': 503}


def test_removing_a_device_notifies_its_bridge_then_deletes_only_its_rows(monkeypatch):
    deleted, notified = [], []
    sessions = SimpleNamespace(
        query=lambda KeyConditionExpression, **_: {'Items': [{'sk': sk} for sk in ('SESS#Mac#p#s', 'PROJ#Mac#p', 'SESS#Mac2#p#s')
            if sk.startswith(KeyConditionExpression.get_expression()['values'][1].get_expression()['values'][1])]},
        batch_writer=lambda: contextlib.nullcontext(SimpleNamespace(delete_item=lambda Key: deleted.append(Key['sk']))))
    monkeypatch.setattr(bridge_sync, '_tables', lambda: (sessions, None))
    monkeypatch.setenv('WS_API_ENDPOINT', 'https://ws.test/v1')
    monkeypatch.setattr(bridge_ws, 'disconnect_removed_bridge', lambda *args: notified.append(args))
    reply = asyncio.run(bridge_sync.delete_device(bridge_sync.DeleteDeviceRequest(deviceName='Mac'), REQUEST))
    assert reply == {'ok': True, 'deletedSessions': 1}
    assert notified == [(api_key.account_id(KEY), 'https://ws.test/v1', 'Mac')]
    assert deleted == ['DEV#Mac', 'SESS#Mac#p#s', 'PROJ#Mac#p']


@pytest.mark.real_key
def test_start_token_needs_the_key(rows):
    response = Response()
    keyless = SimpleNamespace(headers={}, url=REQUEST.url)
    assert asyncio.run(main.start_token(keyless, response)) == {'message': 'Forbidden'} and response.status_code == 403
    assert rows == {}


@pytest.mark.parametrize('path', ['/api', '/api/', '/api/health', '/./api/health', '//api/health', '/x/../api/health',
                                  '/api/a/b/../../../x', '/api/bridge/file/../../x'])
def test_every_path_the_router_or_a_normalizer_sees_as_api_is_checked(path):
    assert main._is_api_path(path)


@pytest.mark.parametrize('path', ['/', '/apiary', '/auth/exchange-token', '/index.html', '/x/api/health'])
def test_paths_outside_api_are_not_checked(path):
    assert not main._is_api_path(path)


@pytest.mark.real_key
@pytest.mark.parametrize('path', ['/api/health', '/%61pi/health', '/api%2Fhealth', '/%61%70%69/version'])
def test_encoded_api_paths_need_the_key(monkeypatch, path):
    # API Gateway only requires the key on /api/{proxy+}; these paths reach the app through the keyless
    # /{proxy+}, decoded back to /api/…, and must not be served without it.
    from fastapi.testclient import TestClient
    monkeypatch.setattr(api_key, 'current_key', lambda: KEY)
    client = TestClient(main.app)
    assert client.get(path).status_code == 403
    assert client.get(path, headers={'x-api-key': 'guess'}).status_code == 403
    assert client.post('/%61pi/auth/start-token').status_code == 403
    assert client.get(path, headers={'x-api-key': KEY}).status_code == 200


@pytest.mark.real_key
def test_an_unreadable_key_on_an_api_path_is_a_503(monkeypatch):
    from fastapi.testclient import TestClient
    monkeypatch.setattr(api_key, 'current_key', lambda: (_ for _ in ()).throw(api_key.KeyUnavailable()))
    assert TestClient(main.app).get('/%61pi/health', headers={'x-api-key': KEY}).status_code == 503


@pytest.mark.real_key
def test_paths_outside_api_and_docs(monkeypatch):
    from fastapi.testclient import TestClient
    monkeypatch.setattr(api_key, 'current_key', lambda: 1 / 0)
    client = TestClient(main.app)
    assert client.get('/apiary').status_code == 404
    for path in ('/docs', '/redoc', '/openapi.json'):
        assert client.get(path).status_code == 404
