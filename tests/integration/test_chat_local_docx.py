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
@pytest.mark.parametrize("extension", ["docx", "xlsx", "pptx", "pdf"])
async def test_local_document_uses_only_the_active_intranet_model(
    env, monkeypatch, outcome, extension
):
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
    source = (
        '[{"name":"采购.xlsx","workbook":{"sheets":[{"name":"采购","rows":[["金额",200]]}]}}]'
        if extension == "xlsx"
        else "会议讨论下周计划。"
    )
    generated = (
        '{"sheets":[{"name":"汇总","rows":[["总额",200]]}]}'
        if extension == "xlsx"
        else "整理后的中文正文"
    )
    if extension == "pptx":
        source = '[{"name":"验收记录.pptx","text":"[Slide 1]\\n本周完成 12 项验收。"}]'
        generated = '{"slides":[{"title":"验收进展","bullets":["本周完成 12 项"]}]}'

    async def generate(*args, **kwargs):
        if outcome == "disabled":
            response = await client.patch(
                f"/api/users/{employee_id}", headers=admin, json={"disabled": True}
            )
            response.raise_for_status()
        return generated

    model = AsyncMock(side_effect=generate)
    monkeypatch.setattr(
        server.app_runtime.agent_registry.host_models, "ainvoke_intranet_text", model
    )

    response = await client.post(
        f"/api/agents/{agent_id}/chat/local-{extension}",
        headers=admin if outcome == "other-user" else employee,
        json={
            "instruction": "整理会议记录",
            "text": source,
            "thread_id": thread.json()["thread_id"],
        },
    )

    if outcome == "success":
        assert response.status_code == 200, response.text
        assert response.json() == {"text": generated}
        assert source in model.call_args.args[1]
        if extension == "xlsx":
            assert '{"formula":"SUM(B2:B3)"}' in model.call_args.kwargs["system"]
        if extension == "pptx":
            assert '{"slides":[' in model.call_args.kwargs["system"]
        if extension == "pdf":
            assert "as plain text" in model.call_args.kwargs["system"]
        assert model.call_args.kwargs["pin_ip"] == "10.20.30.40"
        assert "tools" not in model.call_args.kwargs
        specification = await client.get("/api/openapi.json")
        route = specification.json()["paths"][f"/api/agents/{{agent_id}}/chat/local-{extension}"][
            "post"
        ]
        assert route["requestBody"]["required"]
        assert route["responses"]["200"]["content"]["application/json"]["schema"]
        assert (await client.get("/api/docs")).status_code == 200
    else:
        assert response.status_code == {"public": 500, "disabled": 403, "other-user": 403}[outcome]
        assert generated not in response.json().get("text", "")
        assert source not in response.text
        assert model.await_count == (1 if outcome == "disabled" else 0)


@pytest.mark.parametrize(
    ("locale", "accept_language", "message"),
    [
        ("zh", "en", "请求内容无效"),
        ("en", "zh", "Invalid request body"),
    ],
)
async def test_invalid_docx_request_uses_account_locale_without_echoing_text(
    env, locale, accept_language, message
):
    client, _server, admin = env
    employee = await create_user(client, admin, username="alice")
    agent_id = await create_agent(client, employee)
    updated = await client.patch("/api/auth/me", headers=employee, json={"locale": locale})
    updated.raise_for_status()

    response = await client.post(
        f"/api/agents/{agent_id}/chat/local-docx",
        headers={**employee, "Accept-Language": accept_language},
        json={"instruction": "整理会议记录", "text": "内部示例材料" * 10001},
    )

    assert response.status_code == 422
    assert response.json() == {"detail": [{"type": "value_error", "loc": ["body"], "msg": message}]}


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
    assert response.json() == {"detail": "客户端已断开连接"}
    assert stopped.is_set()
