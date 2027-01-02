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

    def update_item(self, Key, UpdateExpression, ExpressionAttributeValues, ReturnValues=None):
        """Only the SET forms session_org uses: `a = :v` and `a = if_not_exists(a, :v)`."""
        item = self.items.setdefault((Key["accountId"], Key["sk"]), {"accountId": Key["accountId"], "sk": Key["sk"]})
        for part in re.split(r",\s*(?![^()]*\))", UpdateExpression.removeprefix("SET ")):
            name, value = (x.strip() for x in part.split("=", 1))
            keep = re.fullmatch(r"if_not_exists\((\w+), (:\w+)\)", value)
            if keep:
                item.setdefault(name, ExpressionAttributeValues[keep.group(2)])
            else:
                item[name] = ExpressionAttributeValues[value]
        return {"Attributes": dict(item)}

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
    assert org["groups"] == [{"id": gid, "name": "Fixes", "color": "blue"}]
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
    ("set_color", {"group_id": "missing", "color": "blue"}),
    ("move_group", {"group_id": "missing", "offset": 1}),
    ("seen", {"session_ids": [str(i) for i in range(21)]}),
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


def test_new_groups_take_unused_colors_then_cycle():
    org = {"groups": [], "marks": {}}
    for i in range(9):
        org, _ = session_org.apply_op(org, "create_group", name=f"g{i}")
    colors = [g["color"] for g in org["groups"]]
    assert colors[:7] == list(session_org.GROUP_COLORS)
    assert colors[7:] == ["blue", "green"]
    org, _ = session_org.apply_op(org, "delete_group", group_id=org["groups"][3]["id"])
    org, _ = session_org.apply_op(org, "create_group", name="again")
    assert org["groups"][-1]["color"] == "pink"


def test_set_color_validates_and_old_groups_get_a_stable_color():
    org = {"groups": [{"id": "abc", "name": "Old"}], "marks": {}}
    assert session_org.default_color("abc") == session_org.GROUP_COLORS[(97 + 98 + 99) % 7]
    with pytest.raises(HTTPException):
        session_org.apply_op(org, "set_color", group_id="abc", color="orange")
    moved, _ = session_org.apply_op(org, "ungroup", ["x"])
    assert moved["groups"] == [{"id": "abc", "name": "Old", "color": session_org.default_color("abc")}]
    painted, _ = session_org.apply_op(org, "set_color", group_id="abc", color="red")
    assert painted["groups"][0]["color"] == "red"


def test_old_groups_with_the_same_hash_get_different_colors():
    # "a" and "h" both hash to gray; blue is taken, so "h" moves on to green.
    org = {"groups": [{"id": "a", "name": "A"}, {"id": "x", "name": "X", "color": "blue"}, {"id": "h", "name": "H"}], "marks": {}}
    assert session_org.default_color("a") == session_org.default_color("h") == "gray"
    stored, _ = session_org.apply_op(org, "ungroup", ["s"])
    assert [g["color"] for g in stored["groups"]] == ["gray", "blue", "green"]
    # Stored colours no longer depend on the other groups.
    later, _ = session_org.apply_op(stored, "delete_group", group_id="a")
    assert [g["color"] for g in later["groups"]] == ["blue", "green"]


def test_move_group_shifts_one_place_and_stops_at_the_ends():
    org = {"groups": [{"id": x, "name": x, "color": "blue"} for x in "abc"], "marks": {}}
    order = lambda o: "".join(g["id"] for g in o["groups"])
    org, _ = session_org.apply_op(org, "move_group", group_id="c", offset=-1)
    assert order(org) == "acb"
    org, _ = session_org.apply_op(org, "move_group", group_id="a", offset=-1)
    assert order(org) == "acb"
    org, _ = session_org.apply_op(org, "move_group", group_id="a", offset=1)
    assert order(org) == "cab"


def test_seen_records_the_later_of_now_and_bridge_activity():
    now = 100 * session_org.DAY_MS
    org, _ = session_org.apply_op({}, "seen", ["a", "b", "c"], now_ms=now,
                                  last_active={"a": now - 5, "b": now + 7, "c": now + session_org.DAY_MS})
    assert org["marks"] == {"a": {"r": now}, "b": {"r": now + 7}, "c": {"r": now + session_org.MAX_SEEN_AHEAD_MS}}
    again, _ = session_org.apply_op(org, "seen", ["b"], now_ms=now - 1)
    assert again["marks"]["b"] == {"r": now + 7}


def test_seen_marks_expire_with_the_unread_window():
    now = 100 * session_org.DAY_MS
    org = {"groups": [], "marks": {
        "old": {"r": now - session_org.UNREAD_WINDOW_MS - 1},
        "old-grouped": {"g": "g1", "r": 1},
        "old-unarchive": {"u": now - session_org.UNARCHIVE_TTL_MS - 1, "r": now},
        "fresh": {"r": now - 1},
    }}
    org, _ = session_org.apply_op(org, "archive", ["s1"], now_ms=now)
    assert org["marks"] == {"old-grouped": {"g": "g1"}, "old-unarchive": {"r": now},
                            "fresh": {"r": now - 1}, "s1": {"a": now}}


def test_unread_rule():
    now = 100 * session_org.DAY_MS
    since = now - session_org.DAY_MS
    unread = lambda mark, last, status="completed": session_org.is_unread(mark, last, status, since, now)
    assert unread({}, now - 60_000)
    assert not unread({}, since - 1)
    assert not unread({"r": now - 30_000}, now - 60_000)
    assert not unread({"r": now - 60_000}, now - 60_000 + session_org.UNREAD_GRACE_MS)
    assert unread({"r": now - 60_000}, now - 60_000 + session_org.UNREAD_GRACE_MS + 1)
    assert not unread({}, now - 60_000, "running")
    assert not unread({}, now - 60_000, "needs_input")
    assert not unread({"a": now - 30_000}, now - 60_000)
    assert not session_org.is_unread({}, now - session_org.UNREAD_WINDOW_MS - 1, "completed", 0, now)


def test_unread_since_is_fixed_on_first_read_and_kept_by_settings(table, monkeypatch):
    monkeypatch.setattr(session_org, "_now_ms", lambda: 5_000)
    first = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert first["unreadSince"] == 5_000
    monkeypatch.setattr(session_org, "_now_ms", lambda: 9_000)
    asyncio.run(session_org.post_session_org_settings(session_org.SessionOrgSettings(autoArchiveDays=2), None))
    later = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert later["unreadSince"] == 5_000 and later["autoArchiveDays"] == 2


def test_seen_route_reads_bridge_activity_and_skips_unchanged_writes(table, monkeypatch):
    now = session_org._now_ms()
    table.items[("acct", "SESS#Mac#p1#s1")]["lastActive"] = "2999-01-01T00:00:00+00:00"
    seen = post("seen", sessionIds=["s1", "s2"])
    assert now <= seen["marks"]["s2"]["r"] <= session_org._now_ms()
    assert seen["marks"]["s1"]["r"] <= session_org._now_ms() + session_org.MAX_SEEN_AHEAD_MS
    rev = table.items[("acct", "ORG#Mac#p1")]["rev"]
    monkeypatch.setattr(session_org, "_now_ms", lambda: now - 1)
    post("seen", sessionIds=["s1"])
    assert table.items[("acct", "ORG#Mac#p1")]["rev"] == rev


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
    assert created["groups"] == [{"id": gid, "name": "Release", "color": "blue"}]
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


def test_session_marks_cover_all_projects(table):
    post("archive", sessionIds=["s1"])
    req = session_org.SessionOrgRequest(device="Mac", project="p2", op="archive", sessionIds=["x1"])
    asyncio.run(session_org.post_session_org(req, None))
    post("create_group", name="G", sessionIds=["s2"])
    keys = session_org.session_marks(table, "acct")
    assert set(keys) == {("Mac", "p1", "s1"), ("Mac", "p1", "s2"), ("Mac", "p2", "x1")}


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


def test_flag_keeps_its_time_updates_the_note_and_unflag_clears_both():
    org, _ = session_org.apply_op({"groups": [], "marks": {}}, "flag", ["s1", "s2"], note="  Check the\nlogs ", now_ms=100)
    assert org["marks"] == {"s1": {"f": 100, "n": "Check the logs"}, "s2": {"f": 100, "n": "Check the logs"}}
    org, _ = session_org.apply_op(org, "flag", ["s1"], note="", now_ms=200)
    assert org["marks"]["s1"] == {"f": 100}
    org, _ = session_org.apply_op(org, "unflag", ["s1", "gone"], now_ms=300)
    assert "s1" not in org["marks"] and "gone" not in org["marks"]
    assert org["marks"]["s2"]["f"] == 100


@pytest.mark.parametrize("note", ["x" * (session_org.MAX_FLAG_NOTE + 1), "bell\x07"])
def test_flag_rejects_bad_notes(note):
    with pytest.raises(HTTPException) as error:
        session_org.apply_op({"groups": [], "marks": {}}, "flag", ["s1"], note=note)
    assert error.value.status_code == 400


def test_flag_survives_the_expiry_of_seen_and_unarchive_marks():
    now = 1_000 * session_org.DAY_MS
    old = now - 30 * session_org.DAY_MS
    org = {"groups": [], "marks": {"s1": {"f": old, "u": old, "r": old}}}
    org, _ = session_org.apply_op(org, "seen", ["s2"], now_ms=now)
    assert org["marks"]["s1"] == {"f": old, "u": old}


def test_flagged_sessions_are_pinned_and_listed_newest_flag_first(table):
    post("flag", sessionIds=["s2"], note="Reply to review")
    loaded = asyncio.run(session_org.get_session_org(None, device="Mac", project="p1"))
    assert [s["sessionId"] for s in loaded["pinnedSessions"]] == ["s2"]
    assert loaded["marks"]["s2"]["n"] == "Reply to review"
    asyncio.run(session_org.post_session_org(
        session_org.SessionOrgRequest(device="Mac", project="p2", op="flag", sessionIds=["x1"]), None))
    post("flag", sessionIds=["gone", "child"])
    marks = session_org.session_marks(table, "acct")
    marks[("Mac", "p2", "x1")]["f"] += 5
    calls = []
    batch_get = table.meta.client.batch_get_item
    table.meta.client.batch_get_item = lambda RequestItems: calls.append(RequestItems) or batch_get(RequestItems)
    rows = session_org.flagged_rows(table, "acct", marks, "sessionId", None)
    assert [(row["sessionId"], mark.get("n")) for row, mark in rows] == [("x1", None), ("s2", "Reply to review")]
    assert len(calls) == 1, "one read for every project"


def test_home_lists_the_newest_fifty_that_still_exist(table, monkeypatch):
    monkeypatch.setattr(session_org, "MAX_HOME_FLAGS", 2)
    marks = {("Mac", "p1", "gone"): {"f": 30}, ("Mac", "p1", "s3"): {"f": 20}, ("Mac", "p1", "s1"): {"f": 10},
             ("Mac", "p1", "s2"): {"f": 5}, ("Mac", "p1", "s4"): {}}
    rows = session_org.flagged_rows(table, "acct", marks, "sessionId", None)
    assert [row["sessionId"] for row, _ in rows] == ["s3", "s1"]


def test_flag_count_per_project_is_capped(monkeypatch):
    monkeypatch.setattr(session_org, "MAX_PROJECT_FLAGS", 2)
    org, _ = session_org.apply_op({"groups": [], "marks": {}}, "flag", ["s1", "s2"], now_ms=1)
    org, _ = session_org.apply_op(org, "flag", ["s1"], note="edit", now_ms=2)
    with pytest.raises(HTTPException) as error:
        session_org.apply_op(org, "flag", ["s3"], now_ms=3)
    assert error.value.detail == "Too many flagged sessions"
    org, _ = session_org.apply_op(org, "unflag", ["s1"], now_ms=4)
    org, _ = session_org.apply_op(org, "flag", ["s3"], now_ms=5)
    assert sorted(sid for sid, m in org["marks"].items() if m.get("f")) == ["s2", "s3"]


def test_home_flagged_sessions_never_fail_and_drop_stale_running(table, monkeypatch):
    now = session_org._now_ms()
    marks = {("Mac", "p1", "s1"): {"f": now, "n": "Note"}, ("Mac", "p1", "s2"): {"f": now - 1}}
    table.items[("acct", "SESS#Mac#p1#s1")].update(status="running", activeStatus="running", backgroundTasks=2)
    to_session = lambda row, include_status: {"sessionId": row["sessionId"], "status": row.get("activeStatus", "completed"),
                                              **({"backgroundTasks": 2} if row.get("backgroundTasks") else {})}
    rows = bridge_read._flagged_home_sessions(table, "acct", marks, {"Mac"}, to_session)
    assert rows == [{"sessionId": "s1", "status": "running", "backgroundTasks": 2, "flaggedAt": now, "flagNote": "Note"},
                    {"sessionId": "s2", "status": "completed", "flaggedAt": now - 1}]
    offline = bridge_read._flagged_home_sessions(table, "acct", marks, set(), to_session)
    assert offline[0]["status"] == "completed" and "backgroundTasks" not in offline[0]
    monkeypatch.setattr(session_org, "flagged_rows", lambda *args: 1 / 0)
    assert bridge_read._flagged_home_sessions(table, "acct", marks, {"Mac"}, to_session) == []
    assert bridge_read._flagged_home_sessions(table, "acct", {}, {"Mac"}, to_session) == []
