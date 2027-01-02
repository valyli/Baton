import uuid

MAX_QUERY_CHARS = 200


def _valid_search(body):
    try:
        uuid.UUID(body.get("requestId", ""))
    except (ValueError, TypeError, AttributeError):
        return False
    query = body.get("query")
    if not isinstance(query, str) or not query.strip() or len(query) > MAX_QUERY_CHARS:
        return False
    if body.get("role", "") not in ("", "user", "assistant"):
        return False
    device = body.get("device", "")
    session_id = body.get("sessionId", "")
    if not isinstance(device, str) or not isinstance(session_id, str):
        return False
    if session_id:
        try:
            uuid.UUID(session_id.removeprefix("codex:"))
        except ValueError:
            return False
        return bool(device)
    return True


# One search goes to every online Bridge (or the one device asked for); each answers for itself.
def handle_session_search(body, role, connection_id, account_id, endpoint, *,
                          query_connections, post_to_connection, connections_table,
                          bridge_device=""):
    if role == "app":
        if not _valid_search(body):
            post_to_connection(endpoint, connection_id, {
                "action": "session_search", "requestId": body.get("requestId"),
                "ok": False, "error": "Invalid search request.",
            })
            return {"statusCode": 400}
        payload = {
            "action": "session_search", "requestId": body["requestId"],
            "query": body["query"], "role": body.get("role", ""),
            "replyConnectionId": connection_id,
        }
        if body.get("sessionId"):
            payload["sessionId"] = body["sessionId"]
        device = body.get("device", "")
        bridges = {}
        for bridge in query_connections(account_id, "bridge"):
            name = bridge.get("deviceName", "")
            if name and (not device or name == device):
                bridges.setdefault(name, bridge)
        post_to_connection(endpoint, connection_id, {
            "action": "session_search", "requestId": body["requestId"],
            "dispatch": True, "devices": sorted(bridges),
        })
        for name, bridge in bridges.items():
            # A Bridge from before search would never answer.
            if bridge.get("sessionSearch") != 1:
                post_to_connection(endpoint, connection_id, {
                    "action": "session_search", "requestId": body["requestId"],
                    "device": name, "ok": False, "error": "Bridge update needed.", "outdated": True,
                })
                continue
            if post_to_connection(endpoint, bridge["connectionId"], payload) is False:
                post_to_connection(endpoint, connection_id, {
                    "action": "session_search", "requestId": body["requestId"],
                    "device": name, "ok": False, "error": "Device is offline.",
                })
        return {"statusCode": 200}

    if role != "bridge":
        return {"statusCode": 403}
    reply_id = body.get("replyConnectionId")
    if not reply_id:
        return {"statusCode": 400}
    target = connections_table.get_item(Key={"connectionId": reply_id}).get("Item", {})
    if target.get("role") != "app" or target.get("accountId") != account_id:
        return {"statusCode": 403}
    payload = {key: value for key, value in body.items()
               if key not in ("replyConnectionId", "dispatch", "devices")}
    payload["device"] = bridge_device
    post_to_connection(endpoint, reply_id, payload)
    return {"statusCode": 200}
