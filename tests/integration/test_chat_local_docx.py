from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest

from tests.integration.test_local_docx import seed_intranet_provider
from tests.support.auth import create_agent, create_user, resolve_user_id


@pytest.fixture(autouse=True)
def _enable_api_docs(monkeypatch):
    monkeypatch.setenv("OCTOP_ENABLE_API_DOCS", "1")


@pytest.mark.parametrize("outcome", ["success", "public", "disabled", "other-user"])
async def test_local_docx_uses_only_the_active_intranet_model(env, monkeypatch, outcome):
    client, server, admin = env
    await seed_intranet_provider(
        client, admin, "https://8.8.8.8/v1" if outcome == "public" else "http://10.20.30.40/v1"
    )
    server.services.settings_repo.set_active_model("openai", "gpt-4o")
    employee = await create_user(client, admin, username="alice")
    agent_id = await create_agent(client, employee)
    employee_id = await resolve_user_id(client, admin, "alice")
    thread = await client.post(f"/api/agents/{agent_id}/threads", headers=employee)
    thread.raise_for_status()

    async def generate(*args, **kwargs):
        if outcome == "disabled":
            response = await client.patch(
                f"/api/users/{employee_id}", headers=admin, json={"disabled": True}
            )
            response.raise_for_status()
        return "整理后的中文正文"

    model = AsyncMock(side_effect=generate)
    monkeypatch.setattr(
        server.app_runtime.agent_registry.host_models, "ainvoke_intranet_text", model
    )

    response = await client.post(
        f"/api/agents/{agent_id}/chat/local-docx",
        headers=admin if outcome == "other-user" else employee,
        json={
            "instruction": "整理会议记录",
            "text": "会议讨论下周计划。",
            "thread_id": thread.json()["thread_id"],
        },
    )

    if outcome == "success":
        assert response.status_code == 200, response.text
        assert response.json() == {"text": "整理后的中文正文"}
        assert "会议讨论下周计划。" in model.call_args.args[1]
        assert model.call_args.kwargs["pin_ip"] == "10.20.30.40"
        assert "tools" not in model.call_args.kwargs
        invalid = await client.post(
            f"/api/agents/{agent_id}/chat/local-docx",
            headers=employee,
            json={"instruction": "整理会议记录", "text": "内部示例材料" * 10001},
        )
        assert invalid.status_code == 422
        assert "内部示例材料" not in str(invalid.json())
        specification = await client.get("/api/openapi.json")
        route = specification.json()["paths"]["/api/agents/{agent_id}/chat/local-docx"]["post"]
        assert route["requestBody"]["required"]
        assert route["responses"]["200"]["content"]["application/json"]["schema"]
        assert (await client.get("/api/docs")).status_code == 200
    else:
        assert response.status_code == {"public": 500, "disabled": 403, "other-user": 403}[outcome]
        assert "整理后的中文正文" not in response.text
        assert "会议讨论下周计划。" not in response.text
        assert model.await_count == (1 if outcome == "disabled" else 0)


async def test_disconnecting_docx_request_stops_waiting_for_the_model(env, monkeypatch):
    client, server, admin = env
    await seed_intranet_provider(client, admin)
    server.services.settings_repo.set_active_model("openai", "gpt-4o")
    employee = await create_user(client, admin, username="alice")
    agent_id = await create_agent(client, employee)
    started = asyncio.Event()
    stopped = asyncio.Event()

    async def generate(*args, **kwargs):
        started.set()
        try:
            await asyncio.Future()
        finally:
            stopped.set()

    monkeypatch.setattr(
        server.app_runtime.agent_registry.host_models, "ainvoke_intranet_text", generate
    )

    async def disconnecting_app(scope, receive, send):
        body_complete = False

        async def disconnect_after_start():
            nonlocal body_complete
            if body_complete:
                await started.wait()
                return {"type": "http.disconnect"}
            event = await receive()
            body_complete = event["type"] == "http.request" and not event.get("more_body")
            return event

        await client._octop_app(scope, disconnect_after_start, send)

    transport = httpx.ASGITransport(app=disconnecting_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as native:
        response = await asyncio.wait_for(
            native.post(
                f"/api/agents/{agent_id}/chat/local-docx",
                headers=employee,
                json={"instruction": "整理会议记录", "text": "会议讨论下周计划。"},
            ),
            5,
        )
    assert response.status_code == 499
    assert stopped.is_set()
