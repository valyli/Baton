import json
import os
import sys

sys.path.insert(
    0,
    os.path.join(os.path.dirname(__file__), "..", "..", "server", "src"),
)

import bridge_ws


def test_download_is_a_valid_project_file_operation():
    from project.files_ws import _valid_request
    assert _valid_request({"operation": "download", "projectHash": "project", "requestId": REQUEST_ID})
    assert not _valid_request({"operation": "delete", "projectHash": "project", "requestId": REQUEST_ID})
    assert not _valid_request({"operation": "rename", "projectHash": "project", "requestId": REQUEST_ID})


REQUEST_ID = "550e8400-e29b-41d4-a716-446655440000"


class Connections:
    def __init__(self, incoming_role):
        self.incoming_role = incoming_role

    def get_item(self, Key, **kwargs):
        connection_id = Key["connectionId"]
        if connection_id == "incoming":
            return {"Item": {
                "connectionId": connection_id,
                "role": self.incoming_role,
                "accountId": "account-1",
            }}
        if connection_id == "app-1":
            return {"Item": {
                "connectionId": connection_id,
                "role": "app",
                "accountId": "account-1",
            }}
        return {}


def test_project_file_request_and_response_are_connection_scoped(monkeypatch):
    delivered = []
    monkeypatch.setattr(bridge_ws, "_connections_table", Connections("app"))
    monkeypatch.setattr(
        bridge_ws,
        "_query_connections",
        lambda account_id, role: [{
            "connectionId": "bridge-1",
            "deviceName": "Mac",
        }] if account_id == "account-1" and role == "bridge" else [],
    )
    monkeypatch.setattr(
        bridge_ws,
        "_post_to_connection",
        lambda endpoint, connection_id, payload: (
            delivered.append((connection_id, payload)) or True
        ),
    )

    response = bridge_ws._handle_message(
        {"body": json.dumps({
            "action": "project_files",
            "operation": "list",
            "requestId": REQUEST_ID,
            "projectHash": "project",
            "path": "",
            "device": "Mac",
        })},
        "incoming",
        "https://example.test/v1",
    )
    assert response == {"statusCode": 200}
    assert delivered == [("bridge-1", {
        "action": "project_files",
        "operation": "list",
        "requestId": REQUEST_ID,
        "projectHash": "project",
        "path": "",
        "replyConnectionId": "incoming",
    })]

    delivered.clear()
    monkeypatch.setattr(bridge_ws, "_connections_table", Connections("bridge"))
    response = bridge_ws._handle_message(
        {"body": json.dumps({
            "action": "project_files",
            "operation": "list",
            "requestId": REQUEST_ID,
            "ok": True,
            "entries": [{"name": "web", "type": "directory"}],
            "replyConnectionId": "app-1",
        })},
        "incoming",
        "https://example.test/v1",
    )
    assert response == {"statusCode": 200}
    assert delivered == [("app-1", {
        "action": "project_files",
        "operation": "list",
        "requestId": REQUEST_ID,
        "ok": True,
        "entries": [{"name": "web", "type": "directory"}],
    })]


def test_directory_browse_requires_a_device_but_no_project():
    from project.files_ws import _valid_request
    request = {"operation": "browse", "requestId": REQUEST_ID, "device": "Mac"}
    assert _valid_request(request)
    assert not _valid_request({**request, "device": ""})
    assert not _valid_request({**request, "path": None})
    assert not _valid_request({**request, "path": "/bad\0path"})
    assert not _valid_request({**request, "operation": "list"})
    assert not _valid_request({**request, "requestId": "invalid"})


def test_locate_needs_a_device_and_passes_an_optional_project():
    from project.files_ws import _valid_request, handle_project_files
    request = {"operation": "locate", "requestId": REQUEST_ID, "device": "Mac", "path": "~/notes.md"}
    assert _valid_request(request)
    assert _valid_request({**request, "projectHash": "-work-app"})
    assert not _valid_request({**request, "device": ""})
    assert not _valid_request({**request, "path": "/bad\0path"})
    assert not _valid_request({**request, "projectHash": 1})
    delivered = []
    args = dict(
        role="app", connection_id="app-1", account_id="account-1", endpoint="endpoint",
        query_connections=lambda *_: [{"connectionId": "bridge-1", "deviceName": "Mac"}],
        post_to_connection=lambda endpoint, connection, payload: delivered.append(payload),
        connections_table=Connections("app"),
    )
    handle_project_files(request, **args)
    handle_project_files({**request, "projectHash": "-work-app"}, **args)
    assert "projectHash" not in delivered[0]
    assert delivered[1]["projectHash"] == "-work-app"
    assert delivered[1]["operation"] == "locate"


def test_directory_browse_routes_to_selected_device_and_reports_offline(monkeypatch):
    from project.files_ws import handle_project_files
    delivered = []
    args = dict(
        role="app", connection_id="app-1", account_id="account-1", endpoint="endpoint",
        query_connections=lambda *_: [
            {"connectionId": "bridge-1", "deviceName": "Mac"},
            {"connectionId": "bridge-2", "deviceName": "Linux"},
        ],
        post_to_connection=lambda endpoint, connection, payload: delivered.append((connection, payload)),
        connections_table=Connections("app"),
    )
    request = {"operation": "browse", "requestId": REQUEST_ID, "device": "Mac", "path": "/tmp"}
    assert handle_project_files(request, **args) == {"statusCode": 200}
    assert delivered == [("bridge-1", {
        "action": "project_files", "operation": "browse", "requestId": REQUEST_ID,
        "path": "/tmp", "replyConnectionId": "app-1",
    })]
    delivered.clear()
    handle_project_files({**request, "device": "Offline"}, **args)
    assert delivered[0][0] == "app-1"
    assert delivered[0][1]["error"] == "Bridge offline"


def _forward(request):
    from project.files_ws import handle_project_files
    delivered = []
    response = handle_project_files(
        request, role="app", connection_id="app-1", account_id="account-1", endpoint="endpoint",
        query_connections=lambda *_: [
            {"connectionId": "bridge-1", "deviceName": "Mac"},
            {"connectionId": "bridge-2", "deviceName": "Linux"},
        ],
        post_to_connection=lambda endpoint, connection, payload: delivered.append((connection, payload)),
        connections_table=Connections("app"),
    )
    return response, delivered


def test_writes_reach_only_the_named_device_with_their_edit_fields():
    base = {"operation": "write", "requestId": REQUEST_ID, "projectHash": "project",
            "device": "Mac", "path": "src/app.js", "baseVersion": "a" * 64}
    response, delivered = _forward({**base, "content": "one\r\ntwo\r\n", "extra": "dropped"})
    assert response == {"statusCode": 200}
    assert delivered == [("bridge-1", {
        "action": "project_files", "operation": "write", "requestId": REQUEST_ID,
        "path": "src/app.js", "replyConnectionId": "app-1", "projectHash": "project",
        "baseVersion": "a" * 64, "force": False, "content": "one\r\ntwo\r\n",
    })]
    _, delivered = _forward({**base, "uploadKey": "b" * 32 + ".batonedit", "force": True})
    assert delivered[0][1]["uploadKey"] == "b" * 32 + ".batonedit"
    assert delivered[0][1]["force"] is True
    assert "content" not in delivered[0][1]


def test_invalid_writes_are_rejected_before_any_bridge_sees_them():
    from project.files_ws import _valid_request
    base = {"operation": "write", "requestId": REQUEST_ID, "projectHash": "project",
            "device": "Mac", "path": "src/app.js", "content": "x"}
    assert _valid_request(base)
    assert _valid_request({**base, "content": ""})
    for invalid in (
        {"device": ""}, {"path": ""}, {"path": "a\0b"}, {"content": 1},
        {"uploadKey": "b" * 32},  # both content and an upload
        {"baseVersion": "short"}, {"force": "yes"}, {"projectHash": ""},
    ):
        assert not _valid_request({**base, **invalid}), invalid
    upload = {**base, "uploadKey": "../../etc/passwd"}
    del upload["content"]
    assert not _valid_request(upload)
    without_content = dict(base)
    del without_content["content"]
    assert not _valid_request(without_content)
    response, delivered = _forward({**base, "device": ""})
    assert response == {"statusCode": 400}
    assert delivered == []


def test_create_forwards_the_kind_and_name_to_one_device():
    from project.files_ws import _valid_request
    request = {"operation": "create", "requestId": REQUEST_ID, "projectHash": "project",
               "device": "Linux", "path": "src", "kind": "directory", "name": "docs"}
    assert _valid_request({**request, "path": ""})
    for invalid in ({"kind": "link"}, {"name": ""}, {"name": 3}, {"name": "x" * 256}, {"device": ""}):
        assert not _valid_request({**request, **invalid}), invalid
    _, delivered = _forward(request)
    assert delivered == [("bridge-2", {
        "action": "project_files", "operation": "create", "requestId": REQUEST_ID,
        "path": "src", "replyConnectionId": "app-1", "projectHash": "project",
        "kind": "directory", "name": "docs",
    })]
