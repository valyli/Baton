import asyncio
import json
import os
import sys

import pytest
from fastapi import HTTPException

sys.path.insert(
    0,
    os.path.join(os.path.dirname(__file__), "..", "..", "server", "src"),
)

import bridge_read
import bridge_ws


REQUEST_ID = "550e8400-e29b-41d4-a716-446655440000"
SESSION_ID = "7c0e8a4e-2f53-4a71-9d64-3f7f5c2c0b11"


class Connections:
    def __init__(self, incoming_role, incoming_device=""):
        self.incoming_role = incoming_role
        self.incoming_device = incoming_device

    def get_item(self, Key, **kwargs):
        connection_id = Key["connectionId"]
        if connection_id == "incoming":
            return {"Item": {
                "connectionId": connection_id,
                "role": self.incoming_role,
                "accountId": "account-1",
                "deviceName": self.incoming_device,
            }}
        if connection_id == "app-1":
            return {"Item": {"connectionId": connection_id, "role": "app", "accountId": "account-1"}}
        if connection_id == "app-other":
            return {"Item": {"connectionId": connection_id, "role": "app", "accountId": "account-2"}}
        return {}


def configure(monkeypatch, role, *, device="", bridges=None, offline=()):
    delivered = []
    if bridges is None:
        bridges = [{"connectionId": "bridge-mac", "deviceName": "Mac", "sessionSearch": 1},
                   {"connectionId": "bridge-linux", "deviceName": "Linux", "sessionSearch": 1}]
    monkeypatch.setattr(bridge_ws, "_connections_table", Connections(role, device))
    monkeypatch.setattr(
        bridge_ws, "_query_connections",
        lambda account_id, requested_role: bridges
        if account_id == "account-1" and requested_role == "bridge" else [],
    )

    def post(endpoint, connection_id, payload):
        delivered.append((connection_id, payload))
        return connection_id not in offline

    monkeypatch.setattr(bridge_ws, "_post_to_connection", post)
    return delivered


def send(body):
    return bridge_ws._handle_message({"body": json.dumps(body)}, "incoming", "https://example.test/v1")


def test_search_goes_to_every_bridge_after_telling_the_app_which(monkeypatch):
    delivered = configure(monkeypatch, "app")
    response = send({"action": "session_search", "requestId": REQUEST_ID, "query": "幂等键 retry", "role": "user"})
    assert response == {"statusCode": 200}
    assert delivered[0] == ("incoming", {
        "action": "session_search", "requestId": REQUEST_ID, "dispatch": True, "devices": ["Linux", "Mac"],
    })
    forwarded = {"action": "session_search", "requestId": REQUEST_ID, "query": "幂等键 retry",
                 "role": "user", "replyConnectionId": "incoming"}
    assert sorted(delivered[1:]) == [("bridge-linux", forwarded), ("bridge-mac", forwarded)]


def test_search_in_one_session_goes_to_that_device_only(monkeypatch):
    delivered = configure(monkeypatch, "app")
    send({"action": "session_search", "requestId": REQUEST_ID, "query": "retry",
          "device": "Mac", "sessionId": "codex:" + SESSION_ID})
    assert delivered == [
        ("incoming", {"action": "session_search", "requestId": REQUEST_ID, "dispatch": True, "devices": ["Mac"]}),
        ("bridge-mac", {"action": "session_search", "requestId": REQUEST_ID, "query": "retry", "role": "",
                        "sessionId": "codex:" + SESSION_ID, "replyConnectionId": "incoming"}),
    ]


def test_a_bridge_that_cannot_be_reached_is_reported_as_offline(monkeypatch):
    delivered = configure(monkeypatch, "app", offline=("bridge-linux",))
    send({"action": "session_search", "requestId": REQUEST_ID, "query": "retry"})
    assert ("incoming", {"action": "session_search", "requestId": REQUEST_ID, "device": "Linux",
                         "ok": False, "error": "Device is offline."}) in delivered


def test_a_bridge_from_before_search_is_answered_for_at_once(monkeypatch):
    delivered = configure(monkeypatch, "app", bridges=[
        {"connectionId": "bridge-mac", "deviceName": "Mac", "sessionSearch": 1},
        {"connectionId": "bridge-old", "deviceName": "Old"},
    ])
    send({"action": "session_search", "requestId": REQUEST_ID, "query": "retry"})
    assert [target for target, _ in delivered] == ["incoming", "bridge-mac", "incoming"]
    assert delivered[0][1]["devices"] == ["Mac", "Old"]
    assert delivered[2][1] == {"action": "session_search", "requestId": REQUEST_ID, "device": "Old",
                               "ok": False, "error": "Bridge update needed.", "outdated": True}


def test_no_bridge_online_still_answers_the_app(monkeypatch):
    delivered = configure(monkeypatch, "app", bridges=[])
    send({"action": "session_search", "requestId": REQUEST_ID, "query": "retry"})
    assert delivered == [("incoming", {"action": "session_search", "requestId": REQUEST_ID,
                                       "dispatch": True, "devices": []})]


@pytest.mark.parametrize("fields", [
    {"query": ""},
    {"query": "   "},
    {"query": "x" * 201},
    {"query": 3},
    {"query": "retry", "role": "tool"},
    {"query": "retry", "sessionId": SESSION_ID},
    {"query": "retry", "device": "Mac", "sessionId": "not-a-session"},
    {"query": "retry", "requestId": "nope"},
])
def test_invalid_searches_are_refused(monkeypatch, fields):
    delivered = configure(monkeypatch, "app")
    body = {"action": "session_search", "requestId": REQUEST_ID, **fields}
    assert send(body) == {"statusCode": 400}
    assert len(delivered) == 1
    assert delivered[0][0] == "incoming" and delivered[0][1]["ok"] is False
    assert "device" not in delivered[0][1]


def test_bridge_answers_go_to_the_asking_app_with_the_device_name(monkeypatch):
    delivered = configure(monkeypatch, "bridge", device="Mac")
    response = send({
        "action": "session_search", "requestId": REQUEST_ID, "replyConnectionId": "app-1",
        "ok": True, "sequence": 0, "chunkCount": 1, "complete": True, "total": 1,
        "sessions": [{"sessionId": SESSION_ID}], "device": "Spoofed", "dispatch": True, "devices": ["x"],
    })
    assert response == {"statusCode": 200}
    assert delivered == [("app-1", {
        "action": "session_search", "requestId": REQUEST_ID, "ok": True, "sequence": 0,
        "chunkCount": 1, "complete": True, "total": 1, "sessions": [{"sessionId": SESSION_ID}], "device": "Mac",
    })]


def test_bridge_answers_cannot_reach_another_account(monkeypatch):
    delivered = configure(monkeypatch, "bridge", device="Mac")
    response = send({"action": "session_search", "requestId": REQUEST_ID, "replyConnectionId": "app-other",
                     "ok": True, "sessions": []})
    assert response == {"statusCode": 403}
    assert delivered == []


class FakeRequest:
    headers = {"x-api-key": "test-key"}

    def __init__(self, body):
        self._body = body

    async def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


def test_session_lookup_returns_list_rows_with_their_device_and_project(monkeypatch):
    calls = []
    rows = [{
        "sk": "SESS#Mac#-proj#" + SESSION_ID, "deviceName": "Mac", "projectHash": "-proj",
        "sessionId": SESSION_ID, "preview": "Fix retries", "lastActive": "2026-12-31T01:00:00Z",
        "status": "running", "backgroundTasks": 2,
    }]

    def rows_by_sk(table, account_id, sks, projection, names, label):
        calls.append((account_id, sks))
        return rows

    monkeypatch.setattr(bridge_read, "_tables", lambda: ("sessions", "messages"))
    monkeypatch.setattr(bridge_read, "_account_id", lambda request: "account-1")
    monkeypatch.setattr(bridge_read.session_org, "_rows_by_sk", rows_by_sk)
    ref = {"device": "Mac", "project": "-proj", "sessionId": SESSION_ID}
    result = asyncio.run(bridge_read.post_session_lookup(FakeRequest({"sessions": [ref, ref]})))
    assert calls == [("account-1", ["SESS#Mac#-proj#" + SESSION_ID])]
    [entry] = result["sessions"]
    assert entry["deviceName"] == "Mac" and entry["projectHash"] == "-proj"
    assert entry["preview"] == "Fix retries" and entry["status"] == "running" and entry["backgroundTasks"] == 2


@pytest.mark.parametrize("body", [
    None,
    {"sessions": "x"},
    {"sessions": [{"device": "Mac", "project": "-proj"}]},
    {"sessions": [{"device": "Mac#x", "project": "-proj", "sessionId": SESSION_ID}]},
    {"sessions": [{"device": "Mac", "project": "-proj", "sessionId": SESSION_ID}] * 101},
])
def test_session_lookup_refuses_bad_references(monkeypatch, body):
    monkeypatch.setattr(bridge_read, "_tables", lambda: ("sessions", "messages"))
    monkeypatch.setattr(bridge_read, "_account_id", lambda request: "account-1")
    with pytest.raises(HTTPException) as error:
        asyncio.run(bridge_read.post_session_lookup(FakeRequest(body)))
    assert error.value.status_code == 400
