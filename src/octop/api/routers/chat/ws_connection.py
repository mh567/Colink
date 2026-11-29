"""Account revocation for authenticated dashboard WebSocket connections."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from typing import Any

from starlette.websockets import WebSocket, WebSocketDisconnect, WebSocketState

from octop.api.routers.chat.sse import json_chunk_default
from octop.infra.errors import ErrorCode
from octop.infra.gateway.ws.ws_hub import SendFn, WebSocketHub


@asynccontextmanager
async def dashboard_socket(
    websocket: WebSocket, hub: WebSocketHub, user_id: int
) -> AsyncIterator[SendFn]:
    handler = asyncio.current_task()
    assert handler is not None  # noqa: S101
    close_task: asyncio.Task[None] | None = None
    writes: set[asyncio.Task[None]] = set()

    async def send_frame(frame: dict[str, Any]) -> None:
        if close_task is not None or websocket.application_state != WebSocketState.CONNECTED:
            return
        # Cancel stalled writes without cancelling a gateway worker or another subscriber.
        write = asyncio.create_task(
            websocket.send_text(
                json.dumps(frame, ensure_ascii=False, default=json_chunk_default),
            ),
        )
        writes.add(write)
        try:
            await write
        except asyncio.CancelledError:
            caller = asyncio.current_task()
            if close_task is None or (caller is not None and caller.cancelling()):
                raise
        finally:
            writes.remove(write)

    async def close(code: int = 1000, reason: str | None = None) -> None:
        if websocket.application_state != WebSocketState.DISCONNECTED:
            with suppress(WebSocketDisconnect, OSError, RuntimeError):
                await websocket.close(code=code, reason=reason)

    def revoke(reason: ErrorCode) -> None:
        nonlocal close_task
        if close_task is None:
            for write in writes:
                write.cancel()
            handler.cancel()
            # A Bridge relay can still be cleaning up while the dashboard closes.
            close_task = asyncio.create_task(close(4001, f"auth: {reason.value}"))

    # Register before accept can yield to a concurrent account update.
    with hub.track_user_socket(user_id, revoke):
        try:
            yield send_frame
        except asyncio.CancelledError:
            if close_task is None or handler.uncancel():
                raise
        finally:
            if close_task is not None:
                await close_task
            elif websocket.application_state == WebSocketState.CONNECTED:
                await close()
