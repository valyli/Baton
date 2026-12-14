import re
import uuid


ALLOWED_OPERATIONS = {"list", "read", "download", "browse", "locate", "write", "create"}
# These resolve a path typed by the user, so they target a device and need no project.
DEVICE_OPERATIONS = {"browse", "locate"}
# Changes land on exactly one device, never on every Bridge that has the same project.
WRITE_OPERATIONS = {"write", "create"}
_UPLOAD_KEY = re.compile(r"[0-9a-f]{32}(?:\.[a-z0-9]{1,16})?")
_VERSION = re.compile(r"[0-9a-f]{64}")


def _valid_change(body):
    if not isinstance(body.get("device"), str) or not body["device"]:
        return False
    if not isinstance(body.get("path", ""), str) or "\0" in body.get("path", ""):
        return False
    if body["operation"] == "create":
        name = body.get("name")
        return body.get("kind") in ("file", "directory") \
            and isinstance(name, str) and 0 < len(name) <= 255
    if not body.get("path"):
        return False
    content = body.get("content")
    upload_key = body.get("uploadKey")
    if (content is None) == (upload_key is None):
        return False
    if content is not None and not isinstance(content, str):
        return False
    if upload_key is not None and not (isinstance(upload_key, str) and _UPLOAD_KEY.fullmatch(upload_key)):
        return False
    base_version = body.get("baseVersion", "")
    if not isinstance(base_version, str) or (base_version and not _VERSION.fullmatch(base_version)):
        return False
    return isinstance(body.get("force", False), bool)


def _change_fields(body):
    if body["operation"] == "create":
        return {"name": body["name"], "kind": body["kind"]}
    fields = {"baseVersion": body.get("baseVersion", ""), "force": body.get("force", False)}
    if body.get("content") is not None:
        fields["content"] = body["content"]
    else:
        fields["uploadKey"] = body["uploadKey"]
    return fields


def _valid_request(body):
    if body.get("operation") not in ALLOWED_OPERATIONS:
        return False
    if body.get("operation") in DEVICE_OPERATIONS:
        if not isinstance(body.get("device"), str) or not body["device"]:
            return False
        if not isinstance(body.get("path", ""), str) or "\0" in body.get("path", ""):
            return False
        if not isinstance(body.get("projectHash", ""), str):
            return False
    elif not body.get("projectHash"):
        return False
    if body.get("operation") in WRITE_OPERATIONS and not _valid_change(body):
        return False
    if not body.get("requestId"):
        return False
    try:
        uuid.UUID(body["requestId"])
    except (ValueError, TypeError, AttributeError):
        return False
    return True


def handle_project_files(
    body,
    role,
    connection_id,
    account_id,
    endpoint,
    *,
    query_connections,
    post_to_connection,
    connections_table,
):
    if role == "app":
        if not _valid_request(body):
            return {"statusCode": 400}
        device = body.get("device", "")
        payload = {
            "action": "project_files",
            "operation": body["operation"],
            "requestId": body["requestId"],
            "path": body.get("path", ""),
            "replyConnectionId": connection_id,
        }
        if body.get("operation") not in DEVICE_OPERATIONS or body.get("projectHash"):
            payload["projectHash"] = body["projectHash"]
        if body.get("cursor"):
            payload["cursor"] = body["cursor"]
        if body["operation"] in WRITE_OPERATIONS:
            payload.update(_change_fields(body))
        delivered = 0
        for item in query_connections(account_id, "bridge"):
            if device and item.get("deviceName", "") != device:
                continue
            if post_to_connection(endpoint, item["connectionId"], payload) is not False:
                delivered += 1
        if delivered == 0:
            post_to_connection(endpoint, connection_id, {
                "action": "project_files",
                "operation": body["operation"],
                "requestId": body["requestId"],
                "ok": False,
                "error": "Bridge offline",
            })
        return {"statusCode": 200}

    if role != "bridge":
        return {"statusCode": 200}
    reply_connection_id = body.get("replyConnectionId", "")
    if not reply_connection_id:
        return {"statusCode": 400}
    connection = connections_table.get_item(
        Key={"connectionId": reply_connection_id},
    ).get("Item")
    if not connection \
            or connection.get("role") != "app" \
            or connection.get("accountId") != account_id:
        return {"statusCode": 200}
    payload = dict(body)
    payload.pop("replyConnectionId", None)
    post_to_connection(endpoint, reply_connection_id, payload)
    return {"statusCode": 200}
