"""Account and feature authorization at the legacy control WebSocket entry points."""

from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from starlette.websockets import WebSocketDisconnect

from octop.api.routers import terminal
from octop.api.routers.browser import stream as browser
from octop.api.routers.desktop import stream as desktop
from octop.api.routers.mobile import shell_ws as adb
from octop.api.routers.mobile import stream as mobile
from tests.support.auth import auth_header, create_agent, create_user, resolve_user_id
from tests.support.http import ws_connect, ws_token


async def test_browser_stream_requires_browser_permission(env):
    client, _, admin = env
    employee = await create_user(client, admin, username="employee", permissions=["local_browser"])
    with pytest.raises(WebSocketDisconnect) as closed:
        async with ws_connect(
            client._octop_app, f"/api/browser-stream/ws?token={ws_token(employee)}"
        ):
            pytest.fail("the browser stream accepted a user without browser permission")
    assert closed.value.code == 4003


@pytest.mark.parametrize("route", ["browser", "desktop", "mobile", "adb"])
@pytest.mark.parametrize("change,code", [({"disabled": True}, 4001), ({"permissions": []}, 4003)])
async def test_control_stream_closes_after_account_revocation(
    env, monkeypatch, route, change, code
):
    client, _, admin = env
    permission = "mobile" if route == "adb" else route
    employee = await create_user(client, admin, username="employee", permissions=[permission])
    user_id = await resolve_user_id(client, admin, "employee")
    stream_ended = asyncio.Event()
    proc = Mock()
    proc.poll.return_value = 0

    async def stream(ws, *args, **kwargs):
        try:
            await ws.send_text('{"type":"ready"}')
            await asyncio.Future()
        finally:
            stream_ended.set()

    if route == "browser":
        path = "/api/browser-stream/ws?listen_only=1"
        monkeypatch.setattr(browser, "resolve_harness_session", AsyncMock(return_value=None))
    elif route == "desktop":
        path = "/api/desktop-stream/ws?"
        monkeypatch.setattr(
            desktop, "desktop_status", lambda **_: SimpleNamespace(setup_state="ready", ok=True)
        )
        monkeypatch.setattr(desktop, "_resolve_display", lambda: None)
        monkeypatch.setattr(desktop, "acquire_session", AsyncMock(return_value=object()))
        monkeypatch.setattr(desktop, "release_session", AsyncMock())
        monkeypatch.setattr(desktop, "_stream_loop", stream)
    elif route == "mobile":
        path = "/api/mobile-stream/ws?"
        monkeypatch.setattr(
            mobile,
            "mobile_status",
            lambda *_, **__: SimpleNamespace(
                setup_state="ready", ok=True, selected_device="test-device"
            ),
        )
        monkeypatch.setattr(mobile, "set_mobile_agent_control", Mock())
        monkeypatch.setattr(mobile, "clear_mobile_agent_control_if_device", Mock())
        monkeypatch.setattr(mobile, "_stream_frames", stream)
    else:
        if os.name != "posix":
            pytest.skip("ADB PTY route requires POSIX")
        path = "/api/mobile/adb/shell/ws?serial=test-device"
        monkeypatch.setattr(adb, "find_adb", lambda: "test-adb")
        monkeypatch.setattr(adb, "list_devices", lambda: ["test-device"])
        monkeypatch.setattr(adb.posix_compat, "openpty", os.pipe)
        monkeypatch.setattr(adb, "_set_winsize", Mock())
        monkeypatch.setattr(adb, "subprocess", SimpleNamespace(Popen=Mock(return_value=proc)))
        monkeypatch.setattr(adb, "_read_nonblock", Mock(side_effect=[b"ready", b""]))

    async with ws_connect(client._octop_app, f"{path}&token={ws_token(employee)}") as ws:
        if route != "adb":
            await ws.send_json({"type": "start"})
        if route == "browser":
            assert (await ws.receive_json())["type"] == "status"
        expected = {"browser": "session_update", "adb": "output"}.get(route, "ready")
        assert (await ws.receive_json())["type"] == expected
        if route == "browser":
            assert (await ws.receive_json())["type"] == "tabs"
        response = await client.patch(f"/api/users/{user_id}", headers=admin, json=change)
        assert response.status_code == 200
        with pytest.raises(WebSocketDisconnect) as closed:
            await ws.receive_json(timeout=1)
        assert closed.value.code == code
    if route in {"desktop", "mobile"}:
        assert stream_ended.is_set()


@pytest.mark.parametrize("detached", [False, True])
@pytest.mark.parametrize(
    "reset_password", [False, True], ids=["permission-removed", "password-reset"]
)
async def test_terminal_revocation_ends_old_persistent_shell(
    env_with_provider, monkeypatch, detached, reset_password
):
    client, _, admin = env_with_provider
    employee = await create_user(
        client, admin, username="employee", permissions=["experts", "terminal"]
    )
    user_id = await resolve_user_id(client, admin, "employee")
    agent_id = await create_agent(client, employee)
    sessions = []
    proc = Mock()
    proc.poll.return_value = 0

    def spawn(sid, agent_id, user_id, _workspace_dir, cols, rows, persistent):
        session = terminal._PtySession(
            sid, agent_id, user_id, proc, os.open(os.devnull, os.O_RDWR), cols, rows, persistent
        )
        sessions.append(session)
        return session

    monkeypatch.setattr(terminal, "terminal_supported", lambda: (True, ""))
    monkeypatch.setattr(terminal, "_spawn_pty_session", spawn)
    monkeypatch.setattr(terminal, "_start_session_pump", Mock())
    monkeypatch.setattr(terminal, "_set_winsize", Mock())

    def connect(auth):
        return ws_connect(
            client._octop_app,
            f"/api/agents/{agent_id}/terminal/ws?session_id=resume&token={ws_token(auth)}",
        )

    async def revoke():
        if reset_password:
            response = await client.post(
                f"/api/users/{user_id}/reset-password",
                headers=admin,
                json={"new_password": "NewPass345"},
            )
            assert response.status_code == 204
        else:
            response = await client.patch(
                f"/api/users/{user_id}", headers=admin, json={"permissions": ["experts"]}
            )
            assert response.status_code == 200

    try:
        async with connect(employee) as ws:
            assert (await ws.receive_json())["type"] == "session"
        async with connect(employee) as ws:
            assert (await ws.receive_json())["type"] == "session"
            assert len(sessions) == 1
            if not detached:
                await revoke()
                with pytest.raises(WebSocketDisconnect) as closed:
                    await ws.receive_json(timeout=1)
                assert closed.value.code == (4001 if reset_password else 4003)
        if detached:
            await revoke()
        if reset_password:
            fresh = await auth_header(client, username="employee", password="NewPass345")
        else:
            response = await client.patch(
                f"/api/users/{user_id}",
                headers=admin,
                json={"permissions": ["experts", "terminal"]},
            )
            assert response.status_code == 200
            fresh = employee
        async with connect(fresh) as ws:
            assert (await ws.receive_json())["type"] == "session"
            assert len(sessions) == 2
            assert sessions[0].closed
            await ws.send_json({"type": "close"})
    finally:
        for session in sessions:
            await terminal._destroy_session(session, cancel_pump=True)
