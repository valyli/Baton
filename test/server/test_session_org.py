import asyncio
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
from botocore.exceptions import ClientError
from fastapi import HTTPException

import bridge_read
import bridge_sync
import session_org


class FakeTable:
    """Just enough of a DynamoDB table: items keyed by (accountId, sk)."""

    name = "Test-bridge-sessions"

    def __init__(self, items=()):
        self.items = {(i["accountId"], i["sk"]): dict(i) for i in items}
        self.conflicts = 0
        self.meta = SimpleNamespace(client=SimpleNamespace(batch_get_item=self._batch_get))

    def get_item(self, Key, **kwargs):
        item = self.items.get((Key["accountId"], Key["sk"]))
        return {"Item": dict(item)} if item else {}

    def put_item(self, Item, ConditionExpression=None, ExpressionAttributeValues=None):
        key = (Item["accountId"], Item["sk"])
        if ConditionExpression:
            if self.conflicts:
                self.conflicts -= 1
                raise ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem")
            current = self.items.get(key)
            if current and current.get("rev") != ExpressionAttributeValues[":rev"]:
                raise ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem")
        self.items[key] = dict(Item)

    def delete_item(self, Key):
        self.items.pop((Key["accountId"], Key["sk"]), None)

    def query(self, KeyConditionExpression, **kwargs):
        account, prefix = _key_values(KeyConditionExpression)
        rows = [dict(v) for (a, sk), v in sorted(self.items.items()) if a == account and sk.startswith(prefix)]
        return {"Items": rows}

    def batch_writer(self):
        table = self

        class Writer:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def delete_item(self, Key):
                table.delete_item(Key)

        return Writer()

    def _batch_get(self, RequestItems):
        keys = RequestItems[self.name]["Keys"]
        found = [dict(self.items[(k["accountId"], k["sk"])]) for k in keys if (k["accountId"], k["sk"]) in self.items]
        return {"Responses": {self.name: found}}


def _key_values(condition):
    left, right = condition.get_expression()["values"]
    return left.get_expression()["values"][1], right.get_expression()["values"][1]


def sess(sid, project="p1", device="Mac", status="completed", last="2026-12-01T00:00:00+00:00", **extra):
    return {"accountId": "acct", "sk": f"SESS#{device}#{project}#{sid}", "sessionId": sid,
            "deviceName": device, "projectHash": project, "status": status, "lastActive": last,
            "preview": f"Preview {sid}", **extra}


@pytest.fixture
def table(monkeypatch):
    t = FakeTable([sess("s1"), sess("s2"), sess("s3"), sess("child", parentSessionId="s1"), sess("x1", project="p2")])
    monkeypatch.setattr(bridge_read, "_tables", lambda: (t, None))
    monkeypatch.setattr(bridge_read, "_account_id", lambda request: "acct")
    monkeypatch.setattr(bridge_sync, "_tables", lambda: (t, None))
    monkeypatch.setattr(bridge_sync, "_hash_key", lambda key: "acct")
    return t


def post(op, **body):
    req = session_org.SessionOrgRequest(device="Mac", project="p1", op=op, **body)
    return asyncio.run(session_org.post_session_org(req, None))


def test_apply_op_groups_archive_and_prunes_empty_marks():
    org, gid = session_org.apply_op({}, "create_group", ["a", "b", "a"], name="  Fixes ", now_ms=10)
    assert org["groups"] == [{"id": gid, "name": "Fixes"}]
    assert org["marks"] == {"a": {"g": gid}, "b": {"g": gid}}
    org, _ = session_org.apply_op(org, "archive", ["a", "c"], now_ms=20)
    assert org["marks"]["a"] == {"g": gid, "a": 20}
    org, _ = session_org.apply_op(org, "unarchive", ["a"], now_ms=30)
    assert org["marks"]["a"] == {"g": gid, "u": 30}
    org, _ = session_org.apply_op(org, "delete_group", group_id=gid, now_ms=40)
    assert org["groups"] == []
    assert org["marks"] == {"a": {"u": 30}, "c": {"a": 20}}
    org, _ = session_org.apply_op(org, "ungroup", ["c"], now_ms=40)
    assert "b" not in org["marks"]


@pytest.mark.parametrize("op,kwargs", [
    ("move", {"group_id": "missing"}),
    ("rename_group", {"group_id": "missing", "name": "x"}),
    ("create_group", {"name": ""}),
    ("create_group", {"name": "x" * 61}),
    ("create_group", {"name": "a\nb"}),
    ("bogus", {}),
])
def test_apply_op_rejects_bad_input(op, kwargs):
    with pytest.raises(HTTPException):
        session_org.apply_op({}, op, **kwargs)


@pytest.mark.parametrize("sid", ["", "a#b", "x" * 129, "a b", 7])
def test_apply_op_rejects_bad_session_ids(sid):
    with pytest.raises(HTTPException):
        session_org.apply_op({}, "archive", [sid])


def test_apply_op_drops_unarchive_marks_once_they_no_longer_matter():
    now = 100 * session_org.DAY_MS
    org = {"groups": [], "marks": {
        "stale": {"u": now - session_org.UNARCHIVE_TTL_MS - 1},
        "fresh": {"u": now - session_org.DAY_MS},
        "grouped": {"g": "g1", "u": 1},
    }}
    org, _ = session_org.apply_op(org, "archive", ["s1"], now_ms=now)
    assert sorted(org["marks"]) == ["fresh", "grouped", "s1"]


def test_apply_op_limits_group_count():
    org = {"groups": [{"id": str(i), "name": str(i)} for i in range(session_org.MAX_GROUPS)], "marks": {}}
    with pytest.raises(HTTPException):
        session_org.apply_op(org, "create_group", name="one more")


def test_explicit_archive_ends_when_session_is_active_again():
    mark = {"a": 1_000_000}
    assert session_org.explicitly_archived(mark, 1_000_000, "completed")
    assert session_org.explicitly_archived(mark, 1_000_000 + session_org.REACTIVATE_GRACE_MS, "completed")
    assert not session_org.explicitly_archived(mark, 1_000_000 + session_org.REACTIVATE_GRACE_MS + 1, "completed")
    assert not session_org.explicitly_archived(mark, 0, "running")
    assert not session_org.explicitly_archived(mark, 0, "needs_input")
    assert not session_org.explicitly_archived({}, 0, "completed")


def test_routes_store_org_beside_session_rows(table):
    created = post("create_group", name="Release", sessionIds=["s1", "s2"])
    gid = created["createdGroupId"]
    assert created["groups"] == [{"id": gid, "name": "Release"}]
    assert sorted(s["sessionId"] for s in created["pinnedSessions"]) == ["s1", "s2"]
    assert created["autoArchiveDays"] == 14
    archived = post("archive", sessionIds=["s3"])
    assert archived["marks"]["s3"]["a"] > 0
    stored = table.items[("acct", "ORG#Mac#p1")]
    assert stored["rev"] == 2
    # Session rows are untouched: bridge sync can overwrite them freely.
    assert table.items[("acct", "SESS#Mac#p1#s1")] == sess("s1")
    loaded = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert loaded["marks"] == archived["marks"]
    other = asyncio.run(session_org.get_session_org(None, device="Mac", project="p2"))
    assert other["groups"] == [] and other["marks"] == {}


def test_pinned_sessions_skip_missing_and_child_rows(table):
    post("create_group", name="G", sessionIds=["s1", "gone", "child"])
    loaded = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert [s["sessionId"] for s in loaded["pinnedSessions"]] == ["s1"]
    assert loaded["pinnedSessions"][0]["preview"] == "Preview s1"
    post("unarchive", sessionIds=["s3"])
    post("archive", sessionIds=["s2"])
    loaded = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert sorted(s["sessionId"] for s in loaded["pinnedSessions"]) == ["s1", "s3"]


def test_pinned_unarchive_marks_follow_the_auto_archive_window(table):
    now = session_org._now_ms()
    table.items[("acct", "ORG#Mac#p1")] = {"accountId": "acct", "sk": "ORG#Mac#p1", "groups": [], "rev": 3,
                                          "marks": {"s1": {"u": now - 3 * session_org.DAY_MS}, "s2": {"u": now}}}
    loaded = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert loaded["rev"] == 3
    assert sorted(s["sessionId"] for s in loaded["pinnedSessions"]) == ["s1", "s2"]
    table.items[("acct", session_org.PREF_SK)] = {"accountId": "acct", "sk": session_org.PREF_SK, "autoArchiveDays": 2}
    loaded = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert [s["sessionId"] for s in loaded["pinnedSessions"]] == ["s2"]
    table.items[("acct", session_org.PREF_SK)]["autoArchiveDays"] = 0
    loaded = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert loaded["pinnedSessions"] == []


def test_server_image_copies_every_api_module():
    src = Path(session_org.__file__).parent
    dockerfile = (src / "Dockerfile").read_text()
    copied = set(re.findall(r"[\w.]+\.py", " ".join(l for l in dockerfile.splitlines() if l.startswith("COPY"))))
    modules = {p.name for p in src.glob("*.py")} - {"notification_worker.py"}
    assert modules <= copied, sorted(modules - copied)


def test_write_retries_on_concurrent_change(table):
    table.conflicts = 2
    result = post("archive", sessionIds=["s1"])
    assert "a" in result["marks"]["s1"]


def test_write_gives_up_after_repeated_conflicts(table):
    table.conflicts = session_org.WRITE_RETRIES
    with pytest.raises(HTTPException) as error:
        post("archive", sessionIds=["s1"])
    assert error.value.status_code == 409


def test_settings_accept_only_plugin_choices(table):
    assert asyncio.run(session_org.get_session_org_settings(None)) == {"autoArchiveDays": 14}
    asyncio.run(session_org.post_session_org_settings(session_org.SessionOrgSettings(autoArchiveDays=0), None))
    assert asyncio.run(session_org.get_session_org_settings(None)) == {"autoArchiveDays": 0}
    with pytest.raises(HTTPException):
        asyncio.run(session_org.post_session_org_settings(session_org.SessionOrgSettings(autoArchiveDays=3), None))


def test_archived_session_keys_cover_all_projects(table):
    post("archive", sessionIds=["s1"])
    req = session_org.SessionOrgRequest(device="Mac", project="p2", op="archive", sessionIds=["x1"])
    asyncio.run(session_org.post_session_org(req, None))
    post("create_group", name="G", sessionIds=["s2"])
    keys = session_org.archived_session_keys(table, "acct")
    assert set(keys) == {("Mac", "p1", "s1"), ("Mac", "p2", "x1")}


def test_deleting_sessions_and_projects_removes_their_marks(table, monkeypatch):
    monkeypatch.setattr(bridge_sync, "_reconcile_device", lambda *args, **kwargs: {})
    post("archive", sessionIds=["s1", "s2"])
    req = session_org.SessionOrgRequest(device="Mac", project="p2", op="archive", sessionIds=["x1"])
    asyncio.run(session_org.post_session_org(req, None))
    raw = SimpleNamespace(headers={"x-api-key": "k"})
    asyncio.run(bridge_sync.delete_sessions(bridge_sync.DeleteRequest(deviceName="Mac", sessionIds=["s1"]), raw))
    assert set(table.items[("acct", "ORG#Mac#p1")]["marks"]) == {"s2"}
    asyncio.run(bridge_sync.delete_sessions(bridge_sync.DeleteRequest(deviceName="Mac", projectHashes=["p2"]), raw))
    assert ("acct", "ORG#Mac#p2") not in table.items


def test_deleting_device_removes_its_org_items(table, monkeypatch):
    monkeypatch.delenv("WS_API_ENDPOINT", raising=False)
    post("archive", sessionIds=["s1"])
    raw = SimpleNamespace(headers={"x-api-key": "k"})
    asyncio.run(bridge_sync.delete_device(bridge_sync.DeleteDeviceRequest(deviceName="Mac"), raw))
    assert not any(sk.startswith("ORG#") for _, sk in table.items)
