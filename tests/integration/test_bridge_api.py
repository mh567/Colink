"""Integration smoke for Bridge connection management API."""

from __future__ import annotations

import asyncio
import json
import socket
from collections.abc import AsyncIterator
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from starlette.websockets import WebSocketDisconnect

from octop.infra.bridge.http_tunnel import encode_tunnel_response
from octop.infra.bridge.ids import PROTOCOL_VERSION
from octop.infra.bridge.transport import BridgeSession
from octop.infra.errors import ErrorCode, OctopError
from tests.support.auth import create_user, resolve_user_id
from tests.support.http import ws_connect, ws_token


@pytest.fixture
def bridge_chat_wire() -> tuple[asyncio.Queue[dict[str, Any]], asyncio.Queue[dict[str, Any]]]:
    return asyncio.Queue(), asyncio.Queue()


@pytest.fixture
async def employee_bridge(
    env: Any,
    bridge_chat_wire: tuple[asyncio.Queue[dict[str, Any]], asyncio.Queue[dict[str, Any]]],
) -> AsyncIterator[tuple[httpx.AsyncClient, dict[str, str], dict[str, str], str, str]]:
    client, server, admin = env
    employee = await create_user(client, admin, username="bridge_employee", permissions=["bridge"])
    owner_id = await resolve_user_id(client, admin, "bridge_employee")
    repos = server.services.repos
    group_id = repos.user_group_repo.create(
        name="Bridge recipients", description=None
    ).user_group_id
    row = repos.bridge_connection_repo.create(
        connection_id="EMPBRIDGE",
        owner_user_id=owner_id,
        peer_base_url="https://peer.example",
        peer_username="remote-employee",
        display_name="Employee Cloud",
        notes="Employee connection notes",
    )
    connection_id = row.connection_id
    manager = server.app_runtime.bridge_manager
    peer_requests, peer_frames = bridge_chat_wire

    async def peer_tunnel(request: dict[str, Any]) -> dict[str, Any]:
        path = request["path"]
        if path in {"/api/agents", "/api/providers/resolved", "/api/knowledge-bases"}:
            body: Any = [{"agent_id": "test-agent", "name": "Peer resource"}]
        else:
            body = {"peer": True}
        return encode_tunnel_response(
            status=200,
            headers={"content-type": "application/json"},
            body=json.dumps(body).encode(),
        )

    async def peer_browser(message: dict[str, Any]) -> None:
        async def send_frame(frame: dict[str, Any]) -> None:
            await peer.send_json(
                {"type": "browser.server", "request_id": message["request_id"], "frame": frame}
            )

        if message["type"] == "browser.start":
            await send_frame({"type": "frame"})
            await send_frame({"type": "session_update", "start": message["start"]})
        elif message["type"] == "browser.client":
            kind = message["message"]["type"]
            await send_frame({"type": kind})
            if kind == "stop":
                await peer.send_json({"type": "browser.end", "request_id": message["request_id"]})

    async def hub_browser(message: dict[str, Any]) -> None:
        await manager._handle_inbound_browser(connection_id, message)

    async def peer_turn(message: dict[str, Any]) -> None:
        await peer_requests.put(message)
        if message["type"] in {"turn.start", "turn.listen"}:
            for _ in range(2):
                await peer.send_json(
                    {
                        "type": "turn.chunk",
                        "request_id": message["request_id"],
                        "frame": await peer_frames.get(),
                    }
                )

    async def hub_turn(message: dict[str, Any]) -> None:
        await manager._handle_inbound_turn(connection_id, message)

    async def to_peer(raw: str) -> None:
        await peer.handle_message(raw)

    peer = BridgeSession(
        connection_id=connection_id,
        send_text=lambda raw: hub.handle_message(raw),
        on_tunnel_request=peer_tunnel,
        on_turn_frame=peer_turn,
        on_browser_frame=peer_browser,
    )
    hub = BridgeSession(
        connection_id=connection_id,
        send_text=to_peer,
        on_turn_frame=hub_turn,
        on_browser_frame=hub_browser,
    )
    await manager._register_session(connection_id, hub)
    try:
        yield client, admin, employee, connection_id, group_id
    finally:
        await manager._unregister_session(connection_id)
        await peer.close()


@pytest.mark.parametrize("shared_with_group", [False, True], ids=["private", "ungranted-group"])
async def test_bridge_hides_employee_connection_data_from_ungranted_admin(
    employee_bridge: tuple[httpx.AsyncClient, dict[str, str], dict[str, str], str, str],
    shared_with_group: bool,
) -> None:
    client, admin, employee, connection_id, group_id = employee_bridge
    base = f"/api/bridge/connections/{connection_id}"
    if shared_with_group:
        response = await client.patch(
            base, headers=employee, json={"visibility": "groups", "group_ids": [group_id]}
        )
        assert response.status_code == 200, response.text

    routes = (
        "",
        "/agents",
        "/providers/resolved",
        "/providers/active-model",
        "/knowledge-bases",
        "/knowledge-bases/capability",
        "/browser/env-status",
        "/browser/harness-sessions",
    )
    responses = {suffix: await client.get(f"{base}{suffix}", headers=admin) for suffix in routes}
    responses["handoff"] = await client.post(
        f"{base}/browser/sessions/session/handoff", headers=admin, json={"target": "user"}
    )
    responses["proxied"] = await client.get(
        f"/api/agents/bridge:{connection_id}:test-agent/threads", headers=admin
    )
    assert {
        suffix: response.status_code for suffix, response in responses.items()
    } == dict.fromkeys(responses, 404)

    listed = await client.get("/api/bridge/connections", headers=admin)
    assert listed.json() == []
    groups = await client.get("/api/user-groups", headers=admin)
    assert groups.status_code == 200
    [summary] = [
        item
        for group in groups.json()
        for item in group["access"]["bridges"]
        if item["key"] == connection_id
    ]
    assert set(summary) == {"key", "label", "missing", "audience"}


async def test_bridge_private_browser_stream_rejects_admin(
    employee_bridge: tuple[httpx.AsyncClient, dict[str, str], dict[str, str], str, str],
) -> None:
    client, admin, _, connection_id, _ = employee_bridge
    path = f"/api/bridge/connections/{connection_id}/browser-stream/ws?token={ws_token(admin)}"
    with pytest.raises(WebSocketDisconnect) as rejected:
        async with ws_connect(client._octop_app, path):
            pytest.fail("private Bridge browser stream was accepted")
    assert rejected.value.reason == "BRIDGE_NOT_FOUND"


@pytest.mark.parametrize("surface", ["browser", "peer"])
async def test_bridge_active_connection_closes_when_account_is_disabled(
    employee_bridge: tuple[httpx.AsyncClient, dict[str, str], dict[str, str], str, str],
    surface: str,
) -> None:
    client, admin, employee, connection_id, _ = employee_bridge
    owner_id = await resolve_user_id(client, admin, "bridge_employee")
    if surface == "browser":
        path = f"/api/bridge/connections/{connection_id}/browser-stream/ws"
        hello = {"type": "start"}
        reply = "frame"
    else:
        path = "/api/bridge/ws"
        hello = {
            "type": "hello",
            "connection_id": "INBOUND-TEST",
            "protocol_version": PROTOCOL_VERSION,
        }
        reply = "hello_ack"

    async with ws_connect(client._octop_app, f"{path}?token={ws_token(employee)}") as ws:
        await ws.send_json(hello)
        assert (await ws.receive_json())["type"] == reply
        disabled = await client.patch(
            f"/api/users/{owner_id}", headers=admin, json={"disabled": True}
        )
        assert disabled.status_code == 200
        with pytest.raises(WebSocketDisconnect) as closed:
            async with asyncio.timeout(1):
                while True:
                    await ws.receive_json()
        assert closed.value.code == 4001


async def test_bridge_shared_browser_viewer_keeps_read_only_access(
    employee_bridge: tuple[httpx.AsyncClient, dict[str, str], dict[str, str], str, str],
    env: Any,
) -> None:
    client, admin, employee, connection_id, group_id = employee_bridge
    _, server, _ = env
    base = f"/api/bridge/connections/{connection_id}"
    response = await client.patch(
        base, headers=employee, json={"visibility": "groups", "group_ids": [group_id]}
    )
    assert response.status_code == 200, response.text
    admin_id = await resolve_user_id(client, admin, "admin")
    server.services.repos.user_group_member_repo.add(group_id, admin_id)

    listed = await client.get(f"{base}/agents", headers=admin)
    assert listed.status_code == 200, listed.text
    assert listed.json()[0]["name"] == "Peer resource"

    handoff = f"{base}/browser/sessions/session/handoff"
    responses = [
        await client.post(handoff, headers=auth, json={"target": "user"})
        for auth in (employee, admin)
    ]
    browser_events = []
    for auth in (employee, admin):
        path = f"{base}/browser-stream/ws?token={ws_token(auth)}"
        async with ws_connect(client._octop_app, path) as ws:
            await ws.send_json({"type": "start", "url": "https://example.invalid"})
            await ws.send_json({"type": "click", "x": 0, "y": 0})
            await ws.send_json({"type": "stop"})
            events = []
            while (frame := await ws.receive_json())["type"] != "stop":
                events.append(frame)
            browser_events.append(events)
    assert ([response.status_code for response in responses], browser_events) == (
        [200, 403],
        [
            [
                {"type": "frame"},
                {
                    "type": "session_update",
                    "start": {"type": "start", "url": "https://example.invalid"},
                },
                {"type": "click"},
            ],
            [{"type": "session_update", "start": {"type": "start"}}],
        ],
    )


async def test_withdrawing_browser_share_stops_live_viewer(employee_bridge, env: Any) -> None:
    client, admin, owner, connection_id, group_id = employee_bridge
    _, server, _ = env
    admin_id = await resolve_user_id(client, admin, "admin")
    server.services.repos.user_group_member_repo.add(group_id, admin_id)
    base = f"/api/bridge/connections/{connection_id}"
    response = await client.patch(
        base, headers=owner, json={"visibility": "groups", "group_ids": [group_id]}
    )
    assert response.status_code == 200, response.text

    async with ws_connect(
        client._octop_app, f"{base}/browser-stream/ws?token={ws_token(admin)}"
    ) as ws:
        await ws.send_json({"type": "start"})
        assert (await ws.receive_json())["type"] == "session_update"
        response = await client.patch(base, headers=owner, json={"visibility": "owner"})
        assert response.status_code == 200, response.text
        await ws.send_json({"type": "stop"})
        with pytest.raises(WebSocketDisconnect) as closed:
            await ws.receive_json(timeout=1)
        assert closed.value.code == 4003


@pytest.mark.parametrize(
    ("request_frame", "peer_type"),
    [
        ({"type": "user_turn", "text": "hello", "thread_id": "room"}, "turn.start"),
        ({"type": "subscribe", "thread_id": "room"}, "turn.listen"),
    ],
    ids=["reply", "subscription"],
)
async def test_withdrawing_bridge_share_ends_chat_relay(
    employee_bridge, bridge_chat_wire, env: Any, request_frame: dict[str, Any], peer_type: str
) -> None:
    client, admin, owner, connection_id, group_id = employee_bridge
    _, server, _ = env
    admin_id = await resolve_user_id(client, admin, "admin")
    server.services.repos.user_group_member_repo.add(group_id, admin_id)
    base = f"/api/bridge/connections/{connection_id}"
    response = await client.patch(
        base, headers=owner, json={"visibility": "groups", "group_ids": [group_id]}
    )
    assert response.status_code == 200, response.text

    requests, frames = bridge_chat_wire
    path = f"/api/agents/bridge:{connection_id}:test-agent/chat/ws?token={ws_token(admin)}"
    async with ws_connect(client._octop_app, path) as ws:
        await ws.send_json(request_frame)
        request = await asyncio.wait_for(requests.get(), timeout=2)
        assert request["type"] == peer_type
        await frames.put({"type": "token", "content": "while shared"})
        assert (await ws.receive_json())["content"] == "while shared"

        response = await client.patch(base, headers=owner, json={"visibility": "owner"})
        assert response.status_code == 200, response.text
        await frames.put({"type": "token", "content": "after withdrawal"})

        blocked = await ws.receive_json(timeout=2)
        assert (blocked["type"], blocked["code"]) == ("error", "BRIDGE_NOT_FOUND")
        assert await asyncio.wait_for(requests.get(), timeout=2) == {
            "type": "turn.unlisten",
            "request_id": request["request_id"],
        }


async def test_bridge_list_empty(env: Any) -> None:
    client, _srv, auth = env
    r = await client.get("/api/bridge/connections", headers=auth)
    assert r.status_code == 200
    assert r.json() == []


async def test_bridge_probe_returns_expert_list(env: Any) -> None:
    client, _srv, auth = env
    peer_agents = [
        {
            "agent_id": "01REMOTE",
            "id": 3,
            "name": "Remote Expert",
            "description": "Cloud helper",
            "icon_url": "/experts/avatars/scene-healthcare.svg",
            "color": "#112233",
            "state": "idle",
            "kind": "expert",
        }
    ]
    fake_resp = MagicMock()
    fake_resp.status_code = 200
    fake_resp.json.return_value = peer_agents
    fake_resp.text = "[]"

    mock_client = MagicMock()
    mock_client.get = AsyncMock(return_value=fake_resp)
    mock_client.__aenter__ = AsyncMock(return_value=mock_client)
    mock_client.__aexit__ = AsyncMock(return_value=None)

    with (
        patch(
            "octop.infra.bridge.peer_auth.socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))],
        ),
        patch(
            "octop.infra.bridge.manager.login_peer",
            new=AsyncMock(
                return_value={
                    "access_token": "peer-token",
                    "user": {"username": "peer", "display_name": "Peer User"},
                }
            ),
        ),
        patch("octop.infra.bridge.manager.httpx.AsyncClient", return_value=mock_client),
    ):
        r = await client.post(
            "/api/bridge/probe",
            headers=auth,
            json={
                "peer_base_url": "https://demo.octop.chat",
                "peer_username": "peer",
                "password": "secret",
            },
        )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["peer_display_name"] == "Peer User"
    assert body["agent_count"] == 1
    assert body["agents"][0]["agent_id"] == "01REMOTE"
    assert body["agents"][0]["name"] == "Remote Expert"
    assert body["agents"][0]["description"] == "Cloud helper"
    assert body["agents"][0]["icon_url"] == "/experts/avatars/scene-healthcare.svg"

    # Probe must not create a persisted connection.
    listed = await client.get("/api/bridge/connections", headers=auth)
    assert listed.json() == []


async def test_bridge_probe_peer_rejection_stays_logged_in(env: Any) -> None:
    """Peer credential failure is 400, so the dashboard does not clear the local session."""
    client, _srv, auth = env
    with (
        patch(
            "octop.infra.bridge.peer_auth.socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))],
        ),
        patch(
            "octop.infra.bridge.manager.login_peer",
            new=AsyncMock(
                side_effect=OctopError(ErrorCode.BRIDGE_AUTH_FAILED, "peer rejected credentials")
            ),
        ),
    ):
        r = await client.post(
            "/api/bridge/probe",
            headers=auth,
            json={
                "peer_base_url": "https://demo.octop.chat",
                "peer_username": "peer",
                "password": "secret",
            },
        )
    assert r.status_code == 400, r.text
    assert r.json()["error"]["code"] == "BRIDGE_AUTH_FAILED"


async def test_bridge_probe_validation(env: Any) -> None:
    client, _srv, auth = env
    r = await client.post(
        "/api/bridge/probe",
        headers=auth,
        json={"peer_base_url": "https://demo.octop.chat", "peer_username": "", "password": "x"},
    )
    assert r.status_code == 422
