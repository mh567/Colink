"""Private material questions stay out of normal chat and model fallback."""

import json
from unittest.mock import AsyncMock

import pytest

from tests.integration.test_local_docx import seed_intranet_provider
from tests.support.auth import create_agent, create_user


@pytest.fixture(autouse=True)
def _enable_api_docs(monkeypatch):
    monkeypatch.setenv("OCTOP_ENABLE_API_DOCS", "1")


async def test_local_browser_form_only_suggests_values_for_authorized_chat(env, monkeypatch):
    client, server, admin = env
    await seed_intranet_provider(client, admin, "http://10.20.30.40/v1")
    server.services.settings_repo.set_active_model("openai", "gpt-4o")
    employee = await create_user(client, admin, username="alice", permissions=["local_browser"])
    other = await create_user(client, admin, username="bob")
    agent_id = await create_agent(client, employee)
    other_agent = await create_agent(client, other)
    model = AsyncMock(return_value='{"values":{"c1":"4"}}')
    monkeypatch.setattr(
        server.app_runtime.agent_registry.host_models, "ainvoke_intranet_text", model
    )
    body = {
        "instruction": "Set quantity to 4",
        "fields": [{"id": "c1", "label": "Quantity", "type": "text", "value": "1", "options": []}],
    }
    path = f"/api/agents/{agent_id}/chat/local-browser-form"
    assert (await client.get("/api/docs")).status_code == 200
    schema = (await client.get("/api/openapi.json")).json()
    route = schema["paths"]["/api/agents/{agent_id}/chat/local-browser-form"]["post"]
    assert route["requestBody"]["required"]
    assert route["responses"]["200"]["content"]["application/json"]["schema"]
    denied = await client.post(
        f"/api/agents/{other_agent}/chat/local-browser-form", headers=other, json=body
    )
    assert denied.status_code == 403
    rejected = await client.post(path, headers=employee, json={**body, "url": "secret-target"})
    assert rejected.status_code == 422
    assert "secret-target" not in rejected.text
    model.assert_not_awaited()
    accepted = await client.post(path, headers=employee, json=body)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json() == {"values": {"c1": "4"}}
    assert json.loads(model.call_args.args[1]) == body
    model.return_value = '{"values":{"unknown":"4"}}'
    invalid = await client.post(path, headers=employee, json=body)
    assert invalid.status_code == 500


@pytest.mark.parametrize("intranet", [True, False])
async def test_local_material_uses_only_the_active_intranet_model(env, monkeypatch, intranet):
    client, server, admin = env
    await seed_intranet_provider(
        client, admin, "http://10.20.30.40/v1" if intranet else "https://8.8.8.8/v1"
    )
    server.services.settings_repo.set_active_model("openai", "gpt-4o")
    employee = await create_user(client, admin, username="alice")
    agent_id = await create_agent(client, employee)
    uploaded = await client.post(
        f"/api/agents/{agent_id}/upload",
        headers=employee,
        files={"file": ("agenda.txt", b"Uploaded agenda", "text/plain")},
    )
    uploaded.raise_for_status()
    model = AsyncMock(return_value="Answer from the enterprise model")
    monkeypatch.setattr(
        server.app_runtime.agent_registry.host_models, "ainvoke_intranet_text", model
    )

    response = await client.post(
        f"/api/agents/{agent_id}/chat/local-material",
        headers=employee,
        json={
            "instruction": "Compare these materials",
            "text": "Local meeting notes",
            "attachments": [uploaded.json()["workspace_path"]],
        },
    )

    if intranet:
        assert response.status_code == 200, response.text
        assert response.json() == {"text": "Answer from the enterprise model"}
        prompt = model.call_args.args[1]
        assert "Local meeting notes" in prompt
        assert "Uploaded agenda" in prompt
        assert model.call_args.kwargs["pin_ip"] == "10.20.30.40"
        assert "tools" not in model.call_args.kwargs
    else:
        assert response.status_code == 500, response.text
        model.assert_not_awaited()
    assert "Local meeting notes" not in response.text
    threads = await client.get(f"/api/agents/{agent_id}/threads", headers=employee)
    assert threads.json() == []


async def test_local_material_rejects_a_path_outside_uploaded_attachments(env_with_agent):
    client, _server, employee, agent_id = env_with_agent
    response = await client.post(
        f"/api/agents/{agent_id}/chat/local-material",
        headers=employee,
        json={"text": "Local meeting notes", "attachments": ["inbound/../private.txt"]},
    )
    assert response.status_code == 422, response.text
    assert "private.txt" not in response.text
    assert "Local meeting notes" not in response.text
