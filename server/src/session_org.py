"""
Session groups and archive marks. App-only metadata kept beside the SESS# rows,
because bridge sync replaces those rows whole.
  ORG#<device>#<projectHash>  {groups: [{id, name, color}], marks: {sid: {g, a, u, r, f, n}}, rev}
  PREF#session-org            {autoArchiveDays, unreadSince}
Mark fields: g = group id, a = archived at (ms), u = unarchived at (ms), r = last seen (ms),
f = flagged for follow-up at (ms), n = follow-up note.
A finished Session is unread while its lastActive is newer than r and unreadSince.
A flag stays until it is removed; flagged Sessions never auto-archive.
"""

from fastapi import APIRouter, HTTPException, Request, Query
from pydantic import BaseModel, Field
from typing import List
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError
from decimal import Decimal
import re
import time
import uuid

import bridge_read

router = APIRouter(prefix="/api/bridge")

PREF_SK = "PREF#session-org"
AUTO_ARCHIVE_CHOICES = (0, 1, 2, 7, 14)
DEFAULT_AUTO_ARCHIVE_DAYS = 14
# Activity this long after an archive brings the session back (resumed elsewhere).
REACTIVATE_GRACE_MS = 60_000
MAX_GROUPS = 50
MAX_GROUP_NAME = 60
MAX_IDS_PER_OP = 500
MAX_MARKS = 5000
MAX_SESSION_ID = 128
SESSION_ID_RE = re.compile(r"[A-Za-z0-9._:-]+")
DAY_MS = 86_400_000
# An unarchive mark only matters while it is newer than the longest auto-archive age.
UNARCHIVE_TTL_MS = max(AUTO_ARCHIVE_CHOICES) * DAY_MS
WRITE_RETRIES = 5
OPS = ("archive", "unarchive", "move", "ungroup", "create_group", "rename_group", "delete_group",
       "set_color", "move_group", "seen", "flag", "unflag")
# No orange (unread dot) or yellow (Needs input).
GROUP_COLORS = ("blue", "green", "purple", "pink", "cyan", "red", "gray")
UNREAD_WINDOW_MS = 14 * DAY_MS
# Activity this close to the last view still counts as seen (Bridge and server clocks differ).
UNREAD_GRACE_MS = 3_000
MAX_SEEN_IDS = 20
MAX_SEEN_AHEAD_MS = 3_600_000
MAX_FLAG_NOTE = 200
# Keeps notes from crowding the ORG# item (DynamoDB items stop at 400 KB).
MAX_PROJECT_FLAGS = 100
# Home lists at most this many flagged Sessions, newest flag first.
MAX_HOME_FLAGS = 50


def org_sk(device, project):
    return f"ORG#{device}#{project}"


def _now_ms():
    return int(time.time() * 1000)


def _plain(value):
    """DynamoDB Decimals → ints, recursively."""
    if isinstance(value, Decimal):
        return int(value)
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return value


def _clean_name(name):
    name = (name or "").strip()
    if not name or len(name) > MAX_GROUP_NAME or re.search(r"[\x00-\x1f\x7f]", name):
        raise HTTPException(status_code=400, detail="Invalid group name")
    return name


def _clean_note(note):
    """One line, no control characters; empty means no note."""
    note = re.sub(r"\s+", " ", note or "").strip()
    if len(note) > MAX_FLAG_NOTE or re.search(r"[\x00-\x1f\x7f]", note):
        raise HTTPException(status_code=400, detail="Invalid note")
    return note


def default_color(group_id):
    """Colour of a group that never had one; web/js/session-org.js uses the same hash."""
    return GROUP_COLORS[sum(ord(c) for c in group_id) % len(GROUP_COLORS)]


def _with_colors(groups):
    """Groups without a colour start at their hash and skip colours already taken.
    Any write stores them, so they stay put afterwards."""
    used = {g.get("color") for g in groups}
    result = []
    for g in groups:
        if g.get("color") not in GROUP_COLORS:
            start = GROUP_COLORS.index(default_color(g["id"]))
            ring = GROUP_COLORS[start:] + GROUP_COLORS[:start]
            g = {**g, "color": next((c for c in ring if c not in used), ring[0])}
            used.add(g["color"])
        result.append(g)
    return result


def apply_op(org, op, session_ids=(), group_id="", name="", now_ms=None, color="", offset=0, last_active=None,
             note=""):
    """Return (new_org, created_group_id). Pure: org is {groups, marks}.
    last_active ({sid: ms}) is only used by "seen"."""
    now_ms = _now_ms() if now_ms is None else now_ms
    groups = _with_colors([dict(g) for g in org.get("groups", [])])
    marks = {sid: dict(m) for sid, m in org.get("marks", {}).items()}
    ids = list(dict.fromkeys(session_ids))
    if len(ids) > MAX_IDS_PER_OP:
        raise HTTPException(status_code=400, detail="Too many sessions")
    if any(not isinstance(sid, str) or len(sid) > MAX_SESSION_ID or not SESSION_ID_RE.fullmatch(sid) for sid in ids):
        raise HTTPException(status_code=400, detail="Invalid session id")
    group_ids = {g["id"] for g in groups}
    created = ""

    def need_group(gid):
        if gid not in group_ids:
            raise HTTPException(status_code=404, detail="Group not found")

    if op == "archive":
        for sid in ids:
            mark = marks.setdefault(sid, {})
            mark["a"] = now_ms
            mark.pop("u", None)
    elif op == "unarchive":
        for sid in ids:
            mark = marks.setdefault(sid, {})
            mark.pop("a", None)
            mark["u"] = now_ms
    elif op == "move":
        need_group(group_id)
        for sid in ids:
            marks.setdefault(sid, {})["g"] = group_id
    elif op == "ungroup":
        for sid in ids:
            if sid in marks:
                marks[sid].pop("g", None)
    elif op == "create_group":
        if len(groups) >= MAX_GROUPS:
            raise HTTPException(status_code=400, detail="Too many groups")
        created = uuid.uuid4().hex[:10]
        used = {g["color"] for g in groups}
        free = [c for c in GROUP_COLORS if c not in used]
        groups.append({"id": created, "name": _clean_name(name),
                       "color": free[0] if free else GROUP_COLORS[len(groups) % len(GROUP_COLORS)]})
        for sid in ids:
            marks.setdefault(sid, {})["g"] = created
    elif op == "rename_group":
        need_group(group_id)
        clean = _clean_name(name)
        for g in groups:
            if g["id"] == group_id:
                g["name"] = clean
    elif op == "set_color":
        need_group(group_id)
        if color not in GROUP_COLORS:
            raise HTTPException(status_code=400, detail="Invalid color")
        for g in groups:
            if g["id"] == group_id:
                g["color"] = color
    elif op == "move_group":
        need_group(group_id)
        index = next(i for i, g in enumerate(groups) if g["id"] == group_id)
        target = max(0, min(len(groups) - 1, index + int(offset)))
        groups.insert(target, groups.pop(index))
    elif op == "seen":
        if len(ids) > MAX_SEEN_IDS:
            raise HTTPException(status_code=400, detail="Too many sessions")
        for sid in ids:
            # The Bridge stamps lastActive with its own clock; never record a view older than it.
            seen = max(now_ms, min((last_active or {}).get(sid, 0), now_ms + MAX_SEEN_AHEAD_MS))
            if marks.get(sid, {}).get("r", 0) < seen:
                marks.setdefault(sid, {})["r"] = seen
    elif op == "flag":
        clean = _clean_note(note)
        for sid in ids:
            mark = marks.setdefault(sid, {})
            mark.setdefault("f", now_ms)
            if clean:
                mark["n"] = clean
            else:
                mark.pop("n", None)
    elif op == "unflag":
        for sid in ids:
            if sid in marks:
                marks[sid].pop("f", None)
                marks[sid].pop("n", None)
    elif op == "delete_group":
        need_group(group_id)
        groups = [g for g in groups if g["id"] != group_id]
        for mark in marks.values():
            if mark.get("g") == group_id:
                mark.pop("g", None)
    else:
        raise HTTPException(status_code=400, detail="Unknown operation")

    for m in marks.values():
        if "u" in m and set(m) <= {"u", "r"} and now_ms - m["u"] > UNARCHIVE_TTL_MS:
            m.pop("u")
        if "r" in m and now_ms - m["r"] > UNREAD_WINDOW_MS:
            m.pop("r")
    marks = {sid: m for sid, m in marks.items() if m}
    if len(marks) > MAX_MARKS:
        raise HTTPException(status_code=400, detail="Too many marked sessions")
    if op == "flag" and sum(1 for m in marks.values() if m.get("f")) > MAX_PROJECT_FLAGS:
        raise HTTPException(status_code=400, detail="Too many flagged sessions")
    return {"groups": groups, "marks": marks}, created


def is_unread(mark, last_active_ms, status, unread_since, now_ms):
    """Finished, not archived, and active since it was last opened (or since the feature shipped)."""
    if _status_active(status) or not last_active_ms or now_ms - last_active_ms > UNREAD_WINDOW_MS:
        return False
    if explicitly_archived(mark, last_active_ms, status):
        return False
    return last_active_ms > max((mark or {}).get("r", 0), unread_since or 0) + UNREAD_GRACE_MS


def _status_active(status):
    return status in ("running", "needs_input")


def explicitly_archived(mark, last_active_ms, status):
    """An archive mark stops counting once the session is active again."""
    archived_at = (mark or {}).get("a")
    if not archived_at or _status_active(status):
        return False
    return not (last_active_ms and last_active_ms > archived_at + REACTIVATE_GRACE_MS)


def _ms(value):
    parsed = bridge_read._parse_timestamp(value)
    return int(parsed.timestamp() * 1000) if parsed else 0


def _read_org(table, account_id, device, project):
    item = table.get_item(
        Key={"accountId": account_id, "sk": org_sk(device, project)}, ConsistentRead=True,
    ).get("Item") or {}
    org = _plain({"groups": item.get("groups", []), "marks": item.get("marks", {}), "rev": item.get("rev", 0)})
    org["groups"] = _with_colors(org["groups"])
    return org


def read_prefs(table, account_id):
    """{autoArchiveDays, unreadSince}. unreadSince is fixed on first read, so Sessions that
    finished before unread dots existed never get one."""
    item = _plain(table.get_item(Key={"accountId": account_id, "sk": PREF_SK}).get("Item") or {})
    days = int(item.get("autoArchiveDays", DEFAULT_AUTO_ARCHIVE_DAYS))
    since = item.get("unreadSince")
    if not since:
        since = _plain(table.update_item(
            Key={"accountId": account_id, "sk": PREF_SK},
            UpdateExpression="SET unreadSince = if_not_exists(unreadSince, :now), entityType = :type",
            ExpressionAttributeValues={":now": _now_ms(), ":type": "preference"},
            ReturnValues="ALL_NEW",
        )["Attributes"])["unreadSince"]
    return {"autoArchiveDays": days if days in AUTO_ARCHIVE_CHOICES else DEFAULT_AUTO_ARCHIVE_DAYS,
            "unreadSince": since}


def read_auto_archive_days(table, account_id):
    return read_prefs(table, account_id)["autoArchiveDays"]


def _session_rows(table, account_id, device, project, sids, projection, names):
    return _rows_by_sk(table, account_id, [f"SESS#{device}#{project}#{sid}" for sid in sids], projection, names,
                       f"{device}/{project}")


def _rows_by_sk(table, account_id, sks, projection, names, label):
    rows = []
    client = table.meta.client
    for start in range(0, len(sks), 100):
        keys = [{"accountId": account_id, "sk": sk} for sk in sks[start:start + 100]]
        request = {table.name: {"Keys": keys, "ProjectionExpression": projection}}
        if names:
            request[table.name]["ExpressionAttributeNames"] = names
        for attempt in range(5):
            if attempt:
                time.sleep(0.05 * 2 ** attempt)
            response = client.batch_get_item(RequestItems=request)
            rows.extend(response.get("Responses", {}).get(table.name, []))
            request = response.get("UnprocessedKeys") or {}
            if not request:
                break
        if request:
            print(f"[session-org] session rows incomplete for {label}")
    return rows


def _pinned_rows(table, account_id, device, project, marks, days):
    """List rows for grouped, flagged and recently unarchived sessions, so they show regardless of paging."""
    cutoff = _now_ms() - days * DAY_MS
    sids = [sid for sid, m in marks.items() if m.get("g") or m.get("f") or (days and m.get("u", 0) > cutoff)]
    rows = _session_rows(table, account_id, device, project, sids,
                         bridge_read.LEGACY_SESSION_LIST_PROJECTION, bridge_read.LEGACY_SESSION_LIST_ATTRIBUTE_NAMES)
    detached = bridge_read.show_detached(account_id, device, rows)
    return [bridge_read.session_list_entry(row, detached) for row in rows if not row.get("parentSessionId")]


def _last_active(table, account_id, device, project, sids):
    rows = _session_rows(table, account_id, device, project, sids, "sessionId, lastActive", None)
    return {row.get("sessionId", ""): _ms(row.get("lastActive")) for row in rows}


def _payload(table, account_id, device, project, org):
    prefs = read_prefs(table, account_id)
    return {
        "groups": org["groups"],
        "marks": org["marks"],
        "rev": org["rev"],
        "autoArchiveDays": prefs["autoArchiveDays"],
        "unreadSince": prefs["unreadSince"],
        "pinnedSessions": _pinned_rows(table, account_id, device, project, org["marks"], prefs["autoArchiveDays"]),
        "now": _now_ms(),
    }


@router.get("/session-org")
async def get_session_org(request: Request, device: str = Query(..., min_length=1), project: str = Query(..., min_length=1)):
    table, _ = bridge_read._tables()
    account_id = bridge_read._account_id(request)
    org = _read_org(table, account_id, device, project)
    return _payload(table, account_id, device, project, org)


class SessionOrgRequest(BaseModel):
    device: str = Field(min_length=1)
    project: str = Field(min_length=1)
    op: str
    sessionIds: List[str] = []
    groupId: str = ""
    name: str = ""
    color: str = ""
    offset: int = 0
    note: str = ""


def _write(table, account_id, device, project, mutate):
    """Read-modify-write with an optimistic revision, so two devices never drop each other's edits."""
    for _ in range(WRITE_RETRIES):
        current = _read_org(table, account_id, device, project)
        updated, created = mutate(current)
        rev = current["rev"]
        if updated["groups"] == current["groups"] and updated["marks"] == current["marks"]:
            return current, created
        item = {
            "accountId": account_id, "sk": org_sk(device, project), "entityType": "session-org",
            "deviceName": device, "projectHash": project,
            "groups": updated["groups"], "marks": updated["marks"],
            "rev": rev + 1, "updatedAt": _now_ms(),
        }
        try:
            table.put_item(
                Item=item,
                ConditionExpression="attribute_not_exists(sk) OR rev = :rev",
                ExpressionAttributeValues={":rev": rev},
            )
        except ClientError as error:
            if error.response["Error"]["Code"] == "ConditionalCheckFailedException":
                continue
            raise
        return {"groups": updated["groups"], "marks": updated["marks"], "rev": rev + 1}, created
    raise HTTPException(status_code=409, detail="Busy, retry")


def write_org(table, account_id, device, project, op, session_ids=(), group_id="", name="", color="", offset=0,
              note=""):
    if op not in OPS:
        raise HTTPException(status_code=400, detail="Unknown operation")
    last_active = None
    if op == "seen":
        if len(session_ids) > MAX_SEEN_IDS:
            raise HTTPException(status_code=400, detail="Too many sessions")
        last_active = _last_active(table, account_id, device, project, list(dict.fromkeys(session_ids)))
    return _write(table, account_id, device, project,
                  lambda org: apply_op(org, op, session_ids, group_id, name,
                                       color=color, offset=offset, last_active=last_active, note=note))


def forget_sessions(table, account_id, device, session_ids_by_project):
    """Drop marks of deleted sessions. Best effort: the delete itself already succeeded."""
    for project, sids in session_ids_by_project.items():
        gone = set(sids)
        try:
            if not _read_org(table, account_id, device, project)["marks"].keys() & gone:
                continue
            _write(table, account_id, device, project, lambda org: ({
                "groups": org["groups"],
                "marks": {sid: m for sid, m in org["marks"].items() if sid not in gone},
            }, ""))
        except Exception as error:
            print(f"[session-org] forget failed for {device}/{project}: {error}")


@router.post("/session-org")
async def post_session_org(req: SessionOrgRequest, request: Request):
    table, _ = bridge_read._tables()
    account_id = bridge_read._account_id(request)
    org, created = write_org(table, account_id, req.device, req.project, req.op,
                             req.sessionIds, req.groupId, req.name, req.color, req.offset, req.note)
    payload = _payload(table, account_id, req.device, req.project, org)
    if created:
        payload["createdGroupId"] = created
    return payload


class SessionOrgSettings(BaseModel):
    autoArchiveDays: int


@router.post("/session-org-settings")
async def post_session_org_settings(req: SessionOrgSettings, request: Request):
    if req.autoArchiveDays not in AUTO_ARCHIVE_CHOICES:
        raise HTTPException(status_code=400, detail="Invalid autoArchiveDays")
    table, _ = bridge_read._tables()
    account_id = bridge_read._account_id(request)
    table.update_item(
        Key={"accountId": account_id, "sk": PREF_SK},
        UpdateExpression="SET autoArchiveDays = :days, updatedAt = :now, entityType = :type",
        ExpressionAttributeValues={":days": req.autoArchiveDays, ":now": _now_ms(), ":type": "preference"},
    )
    return {"autoArchiveDays": req.autoArchiveDays}


@router.get("/session-org-settings")
async def get_session_org_settings(request: Request):
    table, _ = bridge_read._tables()
    return {"autoArchiveDays": read_auto_archive_days(table, bridge_read._account_id(request))}


def session_marks(table, account_id):
    """{(device, project, sid): mark} for every mark of the account."""
    items = bridge_read._query_all(
        table,
        KeyConditionExpression=Key("accountId").eq(account_id) & Key("sk").begins_with("ORG#"),
        ProjectionExpression="deviceName, projectHash, marks",
    )
    result = {}
    for item in _plain(items):
        for sid, mark in (item.get("marks") or {}).items():
            result[(item.get("deviceName", ""), item.get("projectHash", ""), sid)] = mark
    return result


def flagged_rows(table, account_id, marks_by_key, projection, names):
    """[(row, mark)] of flagged root Sessions that still exist, newest flag first."""
    flagged = sorted(((key, m) for key, m in marks_by_key.items() if m.get("f")),
                     key=lambda pair: pair[1]["f"], reverse=True)[:100]
    rows = _rows_by_sk(table, account_id, [f"SESS#{d}#{p}#{sid}" for (d, p, sid), _ in flagged], projection, names,
                       "flagged sessions")
    result = []
    for row in rows:
        mark = marks_by_key.get((row.get("deviceName", ""), row.get("projectHash", ""), row.get("sessionId", "")))
        if mark and mark.get("f") and not row.get("parentSessionId"):
            result.append((row, mark))
    result.sort(key=lambda pair: pair[1]["f"], reverse=True)
    return result[:MAX_HOME_FLAGS]


def mark_unread(sessions, marks_by_key, unread_since):
    """Set unread on finished home rows; they carry no status when it is always completed."""
    now_ms = _now_ms()
    for s in sessions:
        mark = marks_by_key.get((s.get("deviceName", ""), s.get("projectHash", ""), s.get("sessionId", "")))
        if is_unread(mark, _ms(s.get("lastActive")), s.get("status", "completed"), unread_since, now_ms):
            s["unread"] = True
    return sessions


def hide_archived(sessions, marks_by_key):
    if not marks_by_key:
        return sessions
    return [
        s for s in sessions
        if not explicitly_archived(
            marks_by_key.get((s.get("deviceName", ""), s.get("projectHash", ""), s.get("sessionId", ""))),
            _ms(s.get("lastActive")), s.get("status", ""),
        )
    ]
