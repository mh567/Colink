"""Authenticated WebSocket lifetime shared by the dashboard and control routes."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

from starlette.datastructures import Address, Headers
from starlette.types import Message
from starlette.websockets import WebSocket, WebSocketDisconnect, WebSocketState

from octop.infra.errors import ErrorCode
from octop.infra.gateway.ws.ws_hub import WebSocketHub


class UserWebSocket:
    def __init__(self, websocket: WebSocket, handler: asyncio.Task[object]) -> None:
        self._websocket = websocket
        self._handler = handler
        self._close_task: asyncio.Task[None] | None = None
        self._writes: set[asyncio.Task[None]] = set()

    @property
    def revoked(self) -> bool:
        return self._close_task is not None

    @property
    def application_state(self) -> WebSocketState:
        return WebSocketState.DISCONNECTED if self.revoked else self._websocket.application_state

    @property
    def client(self) -> Address | None:
        return self._websocket.client

    @property
    def headers(self) -> Headers:
        return self._websocket.headers

    async def accept(self) -> None:
        await self._websocket.accept()

    async def receive_text(self) -> str:
        if self.revoked:
            raise WebSocketDisconnect(4001)
        text = await self._websocket.receive_text()
        if self.revoked:
            raise WebSocketDisconnect(4001)
        return text

    async def receive(self) -> Message:
        if self.revoked:
            raise WebSocketDisconnect()
        message = await self._websocket.receive()
        if self.revoked:
            raise WebSocketDisconnect()
        return message

    async def send_text(self, data: str) -> None:
        await self._send(data)

    async def send_bytes(self, data: bytes) -> None:
        await self._send(data)

    async def _send(self, data: str | bytes) -> None:
        if self.application_state != WebSocketState.CONNECTED:
            return
        websocket = self._websocket
        # A gateway worker may be sending to this socket and other users.
        write = asyncio.create_task(
            websocket.send_text(data) if isinstance(data, str) else websocket.send_bytes(data)
        )
        self._writes.add(write)
        try:
            await write
        except asyncio.CancelledError:
            caller = asyncio.current_task()
            if not self.revoked or (caller is not None and caller.cancelling()):
                raise
        finally:
            self._writes.remove(write)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        if not self.revoked:
            await self._websocket.close(code=code, reason=reason)

    async def _send_close(self, code: int = 1000, reason: str | None = None) -> None:
        if self._websocket.application_state != WebSocketState.DISCONNECTED:
            with suppress(WebSocketDisconnect, OSError, RuntimeError):
                await self._websocket.close(code=code, reason=reason)

    def revoke(self, reason: ErrorCode) -> None:
        if not self.revoked:
            code = 4003 if reason is ErrorCode.FORBIDDEN else 4001
            self._close_task = asyncio.create_task(self._send_close(code, f"auth: {reason.value}"))
            for write in self._writes:
                write.cancel()
            self._handler.cancel()

    async def finish(self) -> None:
        if self._close_task is not None:
            await self._close_task
        elif self.application_state == WebSocketState.CONNECTED:
            await self._send_close()


@asynccontextmanager
async def user_socket(
    websocket: WebSocket, hub: WebSocketHub, user_id: int, *, permission: str | None = None
) -> AsyncIterator[UserWebSocket]:
    handler = asyncio.current_task()
    assert handler is not None  # noqa: S101
    socket = UserWebSocket(websocket, handler)
    with hub.track_user_socket(user_id, socket.revoke, permission=permission):
        try:
            yield socket
        except asyncio.CancelledError:
            if not socket.revoked or handler.uncancel():
                raise
        finally:
            await socket.finish()
