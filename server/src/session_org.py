"""
Session groups and archive marks. App-only metadata kept beside the SESS# rows,
because bridge sync replaces those rows whole.
  ORG#<device>#<projectHash>  {groups: [{id, name}], marks: {sid: {g, a, u}}, rev}
  PREF#session-org            {autoArchiveDays}
Mark fields: g = group id, a = archived at (ms), u = unarchived at (ms).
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
OPS = ("archive", "unarchive", "move", "ungroup", "create_group", "rename_group", "delete_group")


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


def apply_op(org, op, session_ids=(), group_id="", name="", now_ms=None):
    """Return (new_org, created_group_id). Pure: org is {groups, marks}."""
    now_ms = _now_ms() if now_ms is None else now_ms
    groups = [dict(g) for g in org.get("groups", [])]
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
        groups.append({"id": created, "name": _clean_name(name)})
        for sid in ids:
            marks.setdefault(sid, {})["g"] = created
    elif op == "rename_group":
        need_group(group_id)
        clean = _clean_name(name)
        for g in groups:
            if g["id"] == group_id:
                g["name"] = clean
    elif op == "delete_group":
        need_group(group_id)
        groups = [g for g in groups if g["id"] != group_id]
        for mark in marks.values():
            if mark.get("g") == group_id:
                mark.pop("g", None)
    else:
        raise HTTPException(status_code=400, detail="Unknown operation")

    marks = {
        sid: m for sid, m in marks.items()
        if m and not (set(m) == {"u"} and now_ms - m["u"] > UNARCHIVE_TTL_MS)
    }
    if len(marks) > MAX_MARKS:
        raise HTTPException(status_code=400, detail="Too many marked sessions")
    return {"groups": groups, "marks": marks}, created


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
    return _plain({"groups": item.get("groups", []), "marks": item.get("marks", {}), "rev": item.get("rev", 0)})


def read_auto_archive_days(table, account_id):
    item = table.get_item(Key={"accountId": account_id, "sk": PREF_SK}).get("Item") or {}
    days = int(item.get("autoArchiveDays", DEFAULT_AUTO_ARCHIVE_DAYS))
    return days if days in AUTO_ARCHIVE_CHOICES else DEFAULT_AUTO_ARCHIVE_DAYS


def _pinned_rows(table, account_id, device, project, marks, days):
    """List rows for grouped and recently unarchived sessions, so they show regardless of paging."""
    cutoff = _now_ms() - days * DAY_MS
    sids = [sid for sid, m in marks.items() if m.get("g") or (days and m.get("u", 0) > cutoff)]
    rows = []
    client = table.meta.client
    for start in range(0, len(sids), 100):
        keys = [{"accountId": account_id, "sk": f"SESS#{device}#{project}#{sid}"} for sid in sids[start:start + 100]]
        request = {table.name: {
            "Keys": keys,
            "ProjectionExpression": bridge_read.LEGACY_SESSION_LIST_PROJECTION,
            "ExpressionAttributeNames": bridge_read.LEGACY_SESSION_LIST_ATTRIBUTE_NAMES,
        }}
        for attempt in range(5):
            if attempt:
                time.sleep(0.05 * 2 ** attempt)
            response = client.batch_get_item(RequestItems=request)
            rows.extend(response.get("Responses", {}).get(table.name, []))
            request = response.get("UnprocessedKeys") or {}
            if not request:
                break
        if request:
            print(f"[session-org] pinned rows incomplete for {device}/{project}")
    return [bridge_read.session_list_entry(row) for row in rows if not row.get("parentSessionId")]


def _payload(table, account_id, device, project, org):
    days = read_auto_archive_days(table, account_id)
    return {
        "groups": org["groups"],
        "marks": org["marks"],
        "rev": org["rev"],
        "autoArchiveDays": days,
        "pinnedSessions": _pinned_rows(table, account_id, device, project, org["marks"], days),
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


def _write(table, account_id, device, project, mutate):
    """Read-modify-write with an optimistic revision, so two devices never drop each other's edits."""
    for _ in range(WRITE_RETRIES):
        current = _read_org(table, account_id, device, project)
        updated, created = mutate(current)
        rev = current["rev"]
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


def write_org(table, account_id, device, project, op, session_ids=(), group_id="", name=""):
    if op not in OPS:
        raise HTTPException(status_code=400, detail="Unknown operation")
    return _write(table, account_id, device, project,
                  lambda org: apply_op(org, op, session_ids, group_id, name))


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
                             req.sessionIds, req.groupId, req.name)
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
    table.put_item(Item={"accountId": account_id, "sk": PREF_SK, "entityType": "preference",
                         "autoArchiveDays": req.autoArchiveDays, "updatedAt": _now_ms()})
    return {"autoArchiveDays": req.autoArchiveDays}


@router.get("/session-org-settings")
async def get_session_org_settings(request: Request):
    table, _ = bridge_read._tables()
    return {"autoArchiveDays": read_auto_archive_days(table, bridge_read._account_id(request))}


def archived_session_keys(table, account_id):
    """{(device, project, sid): mark} for every explicit archive mark of the account."""
    items = bridge_read._query_all(
        table,
        KeyConditionExpression=Key("accountId").eq(account_id) & Key("sk").begins_with("ORG#"),
        ProjectionExpression="deviceName, projectHash, marks",
    )
    result = {}
    for item in _plain(items):
        for sid, mark in (item.get("marks") or {}).items():
            if mark.get("a"):
                result[(item.get("deviceName", ""), item.get("projectHash", ""), sid)] = mark
    return result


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
