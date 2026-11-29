"""Chat frame serialization for authenticated dashboard WebSockets."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from starlette.websockets import WebSocket, WebSocketState

from octop.api.common.user_socket import user_socket
from octop.api.routers.chat.sse import json_chunk_default
from octop.infra.gateway.ws.ws_hub import SendFn, WebSocketHub


@asynccontextmanager
async def dashboard_socket(
    websocket: WebSocket, hub: WebSocketHub, user_id: int
) -> AsyncIterator[SendFn]:
    async with user_socket(websocket, hub, user_id) as socket:

        async def send_frame(frame: dict[str, Any]) -> None:
            if socket.application_state == WebSocketState.CONNECTED:
                await socket.send_text(
                    json.dumps(frame, ensure_ascii=False, default=json_chunk_default)
                )

        yield send_frame
