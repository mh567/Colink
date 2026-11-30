"""Private material questions stay out of normal chat and model fallback."""

from unittest.mock import AsyncMock

import pytest

from tests.integration.test_local_docx import seed_intranet_provider
from tests.support.auth import create_agent, create_user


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
