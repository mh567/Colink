"""Dashboard chat helpers: polish prompt and HITL resume (SSE)."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import Field

from octop.api.common.agent import assert_agent_access, require_agent_owner_row
from octop.api.common.private_body import PrivateBodyRoute
from octop.api.common.workspace import require_agent_workspace
from octop.api.deps import authenticate_request, current_user, get_server
from octop.api.routers.chat.history import _require_thread
from octop.api.routers.chat.models import (
    HitlResumeBody,
    LocalDocumentBody,
    LocalMaterialQuestion,
    LocalMaterialText,
    PolishBody,
)
from octop.api.routers.chat.sse import format_sse
from octop.api.routers.devices import BrowserFormSuggestBody, BrowserFormSuggestResult
from octop.i18n import error_message, tr
from octop.i18n.domains.slash import tr as slash_tr
from octop.i18n.domains.stream import format_stream_error
from octop.infra.agents.experts.catalog import (
    default_welcome_payload,
    display_task_examples_for_agent,
    parse_task_examples,
    read_workspace_manifest_data,
    welcome_payload_from_manifest_data,
    welcome_payload_has_content,
)
from octop.infra.agents.settings.profile import welcome_from_row
from octop.infra.agents.teams import is_team_agent
from octop.infra.agents.teams.welcome import team_host_welcome_payload
from octop.infra.control.devices import BROWSER_FORM_SYSTEM, parse_browser_form_suggestion
from octop.infra.control.intranet_model import (
    generate_chat_document_text,
    request_active_intranet_text,
)
from octop.infra.control.local_material import LOCAL_MATERIAL_SYSTEM, build_local_material_prompt
from octop.infra.errors import ErrorCode, OctopError
from octop.infra.gateway.hitl.coordinator import (
    HitlChannelCoordinator,
    HitlStreamContext,
    decision_rejection_reason,
)
from octop.infra.gateway.hitl.format import normalize_hitl_request
from octop.infra.gateway.hitl.store import HitlApprovalExpired, HitlPendingRecord
from octop.infra.server import OctopServer
from octop.infra.text_assist import require_host_models, run_text_assist
from octop.infra.utils.locale import normalize_locale, resolve_locale, resolve_request_locale

router = APIRouter()
private_body_router = APIRouter(route_class=PrivateBodyRoute)
logger = logging.getLogger(__name__)


class ChatBrowserFormBody(BrowserFormSuggestBody):
    thread_id: str | None = Field(default=None, min_length=1, max_length=128)


def _authorize_local_material(
    request: Request, server: Any, agent_id: str, thread_id: str | None
) -> Any:
    user = authenticate_request(request, server)
    if thread_id is None:
        assert_agent_access(server, agent_id, user)
    else:
        _require_thread(server, agent_id, thread_id, user, None)
    return user


async def _run_local_material(
    request: Request, user: Any, generate: Coroutine[Any, Any, str]
) -> LocalMaterialText:
    async def wait_for_disconnect() -> None:
        while (await request.receive())["type"] != "http.disconnect":
            pass

    generation = asyncio.create_task(generate)
    disconnected = asyncio.create_task(wait_for_disconnect())
    try:
        done, _ = await asyncio.wait(
            {generation, disconnected}, return_when=asyncio.FIRST_COMPLETED
        )
        if disconnected in done:
            locale = resolve_locale(
                user_locale=user.locale, explicit=resolve_request_locale(request)
            )
            raise HTTPException(
                status_code=499, detail=tr("private_requests.client_disconnected", locale)
            )
        return LocalMaterialText(text=generation.result())
    finally:
        generation.cancel()
        disconnected.cancel()
        await asyncio.gather(generation, disconnected, return_exceptions=True)


@private_body_router.post(
    "/agents/{agent_id}/chat/local-docx",
    summary="Generate DOCX text using the active enterprise model",
)
async def generate_local_docx(
    agent_id: str,
    body: LocalDocumentBody,
    request: Request,
    user: Any = Depends(current_user),
    server: Any = Depends(get_server),
) -> LocalMaterialText:
    """Accept extracted text only. The desktop owns the file selection and save."""
    return await _run_local_material(
        request,
        user,
        generate_chat_document_text(
            server.services,
            require_host_models(server),
            user,
            instruction=body.instruction,
            text=body.text,
            authorize=lambda: _authorize_local_material(request, server, agent_id, body.thread_id),
        ),
    )


@private_body_router.post(
    "/agents/{agent_id}/chat/local-xlsx",
    summary="Organize XLSX data using the active enterprise model",
)
async def generate_local_xlsx(
    agent_id: str,
    body: LocalDocumentBody,
    request: Request,
    user: Any = Depends(current_user),
    server: Any = Depends(get_server),
) -> LocalMaterialText:
    """Accept extracted cells only. The desktop validates and saves the workbook."""
    return await _run_local_material(
        request,
        user,
        generate_chat_document_text(
            server.services,
            require_host_models(server),
            user,
            instruction=body.instruction,
            text=body.text,
            authorize=lambda: _authorize_local_material(request, server, agent_id, body.thread_id),
            format="xlsx",
        ),
    )


@private_body_router.post(
    "/agents/{agent_id}/chat/local-pptx",
    summary="Compose editable presentation slides using the active enterprise model",
)
async def generate_local_pptx(
    agent_id: str,
    body: LocalDocumentBody,
    request: Request,
    user: Any = Depends(current_user),
    server: OctopServer = Depends(get_server),
) -> LocalMaterialText:
    """Accept extracted text only. The desktop validates and saves the presentation."""
    assert server.services is not None
    return await _run_local_material(
        request,
        user,
        generate_chat_document_text(
            server.services,
            require_host_models(server),
            user,
            instruction=body.instruction,
            text=body.text,
            authorize=lambda: _authorize_local_material(request, server, agent_id, body.thread_id),
            format="pptx",
        ),
    )


@private_body_router.post(
    "/agents/{agent_id}/chat/local-pdf",
    summary="Generate PDF text using the active enterprise model",
)
async def generate_local_pdf(
    agent_id: str,
    body: LocalDocumentBody,
    request: Request,
    user: Any = Depends(current_user),
    server: OctopServer = Depends(get_server),
) -> LocalMaterialText:
    """Accept extracted text only. The desktop generates and saves the PDF."""
    assert server.services is not None
    return await _run_local_material(
        request,
        user,
        generate_chat_document_text(
            server.services,
            require_host_models(server),
            user,
            instruction=body.instruction,
            text=body.text,
            authorize=lambda: _authorize_local_material(request, server, agent_id, body.thread_id),
            format="pdf",
        ),
    )


@private_body_router.post(
    "/agents/{agent_id}/chat/local-material",
    summary="Answer using local material and the active enterprise model",
)
async def answer_local_material(
    agent_id: str,
    body: LocalMaterialQuestion,
    request: Request,
    user: Any = Depends(current_user),
    server: Any = Depends(get_server),
) -> LocalMaterialText:
    def authorize() -> None:
        _authorize_local_material(request, server, agent_id, body.thread_id)
        if body.attachments:
            require_agent_owner_row(agent_id, user=user, as_user=None, server=server)

    async def answer() -> str:
        authorize()
        workspace = (
            await require_agent_workspace(agent_id, user=user, server=server)
            if body.attachments
            else None
        )
        prompt = await build_local_material_prompt(
            body.instruction, body.text, body.attachments, workspace
        )
        return await request_active_intranet_text(
            server.services,
            require_host_models(server),
            user,
            prompt=prompt,
            system=LOCAL_MATERIAL_SYSTEM,
            authorize=authorize,
            error_code=ErrorCode.LOCAL_MATERIAL_QUERY_FAILED,
            operation="local material question",
        )

    return await _run_local_material(request, user, answer())


@private_body_router.post(
    "/agents/{agent_id}/chat/local-browser-form",
    summary="Suggest values for selected local web form fields",
)
async def suggest_chat_browser_form(
    agent_id: str,
    body: ChatBrowserFormBody,
    request: Request,
    user: Any = Depends(current_user),
    server: OctopServer = Depends(get_server),
) -> BrowserFormSuggestResult:
    """Requires local browser permission and access to the agent and conversation."""
    assert server.services is not None

    def authorize() -> None:
        employee = _authorize_local_material(request, server, agent_id, body.thread_id)
        if "local_browser" not in employee.permissions:
            raise OctopError(ErrorCode.FORBIDDEN, "local browser operation not authorized")

    fields = [field.model_dump() for field in body.fields]
    result = await _run_local_material(
        request,
        user,
        request_active_intranet_text(
            server.services,
            require_host_models(server),
            user,
            prompt=json.dumps(
                {"instruction": body.instruction, "fields": fields}, ensure_ascii=False
            ),
            system=BROWSER_FORM_SYSTEM,
            authorize=authorize,
            error_code=ErrorCode.LOCAL_BROWSER_QUERY_FAILED,
            operation="browser form suggestion",
        ),
    )
    return BrowserFormSuggestResult(values=parse_browser_form_suggestion(result.text, fields))


router.include_router(private_body_router)


@router.get("/agents/{agent_id}/chat/welcome", summary="Chat welcome quick cards")
async def get_chat_welcome(
    agent_id: str,
    user: Any = Depends(current_user),
    server: Any = Depends(get_server),
) -> dict[str, Any]:
    """Welcome copy for the empty chat screen.

    Resolution order:
    1. Agent row ``welcome_message`` (instance-owned; set at create/edit).
    2. Agent workspace ``.octop/manifest.json`` (seeded at create; quick cards + fallback copy).
    3. Default quick cards (``general-assistant`` or a small built-in set).

    Team hosts keep the team intro and show members' own quick cards — the host
    is not turned into cards.
    """
    assert_agent_access(server, agent_id, user)
    assert server.app_runtime is not None
    registry = server.app_runtime.agent_registry
    catalog = server.expert_catalog
    row = registry.get_row(agent_id)
    if is_team_agent(row):
        team_payload = await team_host_welcome_payload(row, registry, catalog)
        return {**team_payload, "task_examples": None}

    workspace = registry.workspace_for_agent(agent_id)
    payload: dict[str, Any] | None = None
    parsed_examples = None
    if workspace is not None:
        manifest = await read_workspace_manifest_data(workspace)
        if manifest is not None:
            welcome = welcome_payload_from_manifest_data(manifest)
            if welcome_payload_has_content(welcome):
                payload = welcome
            parsed_examples = parse_task_examples(manifest)

    if payload is None:
        payload = default_welcome_payload(catalog)

    db_welcome = welcome_from_row(row) if row is not None else None
    if db_welcome is not None:
        payload = {**payload, "welcome_message": {"zh": db_welcome, "en": db_welcome}}
    task_examples = display_task_examples_for_agent(
        parsed=parsed_examples,
        catalog=catalog,
        row=row,
    )
    return {**payload, "task_examples": task_examples}


async def iter_dashboard_hitl_resume_sse(
    *,
    server: Any,
    processor: Any,
    hitl_coordinator: HitlChannelCoordinator,
    agent_id: str,
    thread_id: str,
    user_id: int,
    decisions: list[dict[str, Any]],
    pending: HitlPendingRecord | None,
    session_key: str,
    channel_type: str,
    locale: str,
    is_disconnected: Callable[[], Awaitable[bool]],
    hitl_policy: dict[str, Any] | None = None,
) -> AsyncIterator[str]:
    """Stream dashboard HITL resume chunks and persist any nested ``hitl_required``.

    Follow-up interrupts during resume must land in the pending store so history
    reload / refresh can reinject the approval card (same as the initial turn).
    """
    rejected = any(isinstance(d, dict) and d.get("type") == "reject" for d in decisions)
    if pending is not None and pending.resume_agent_id:
        if hitl_policy is not None:
            hitl_coordinator.session_policies.set(thread_id, hitl_policy)
        teams = getattr(processor, "teams", None)
        deliver = getattr(teams, "deliver_member_hitl", None) if teams is not None else None
        handed = hitl_coordinator.hand_member_pause(
            pending,
            decisions,
            deliver=deliver if callable(deliver) else None,
            rejected=rejected,
        )
        if handed:
            # The member job keeps streaming on the room socket. A normal
            # ``done`` makes the dashboard reload history immediately, which
            # drops the live member answer before fan-in has saved it.
            yield format_sse(
                "chunk",
                {"type": "done", "team_member_continuing": True},
            )
            return
        yield format_sse(
            "chunk",
            {"type": "error", "message": slash_tr("hitl.expired", normalize_locale(locale))},
        )
        return
    hitl_ctx = HitlStreamContext(
        thread_id=thread_id,
        agent_id=agent_id,
        user_id=user_id,
        session_key=session_key,
        channel_type=channel_type,
    )
    disconnected = False
    followup_pause = False

    def before_resume() -> None:
        # A new turn can expire the card while this request waits for the runtime lock.
        if pending is not None:
            store = hitl_coordinator.store
            if store.get(pending.pending_id) is not pending or pending.status != "pending":
                raise HitlApprovalExpired
            store.mark_resolved(pending.pending_id, "rejected" if rejected else "approved")
        if hitl_policy is not None:
            hitl_coordinator.session_policies.set(thread_id, hitl_policy)

    try:
        async for chunk in processor.iter_hitl_resume_chunks(
            agent_id=agent_id,
            thread_id=thread_id,
            user_id=user_id,
            decisions=decisions,
            before_resume=before_resume,
        ):
            if not disconnected:
                disconnected = await is_disconnected()
            if isinstance(chunk, dict) and chunk.get("type") == "hitl_required":
                followup_pause = True
                request_payload = chunk.get("request")
                if isinstance(request_payload, dict):
                    request_payload = normalize_hitl_request(request_payload)
                    record = hitl_coordinator.register_from_request(request_payload, ctx=hitl_ctx)
                    request_payload["pending_id"] = record.pending_id
                    chunk["request"] = request_payload
            if not disconnected:
                yield format_sse("chunk", chunk)
        # A new approval card is still pending. Draining now would start a
        # turn that expires that card. Keep the queue until a resume finishes
        # without another pause. A plain ``done`` would also make the
        # dashboard flush locally queued messages and reload history.
        if followup_pause:
            if not disconnected:
                yield format_sse("chunk", {"type": "done", "hitl_paused": True})
            return
        if not disconnected:
            yield format_sse("chunk", {"type": "done"})
        # Steers parked across the HITL pause drain at this
        # boundary and continue through a normal WS turn — also when the SSE
        # client disconnected, because the resume itself completed here.
        from octop.infra.gateway.ws.ws_channel import resume_parked_steers  # noqa: PLC0415

        try:
            await resume_parked_steers(
                server,
                agent_id=agent_id,
                thread_id=thread_id,
                session_key=session_key,
                channel_type=channel_type,
                user_id=user_id,
            )
        except Exception:
            logging.getLogger(__name__).exception("steer resume drain failed thread=%s", thread_id)
    except HitlApprovalExpired:
        yield format_sse(
            "chunk",
            {"type": "error", "message": slash_tr("hitl.expired", normalize_locale(locale))},
        )
    except Exception as exc:
        # Resume failed after we cleared the pause for reinject safety — do not
        # leave the record looking like a successful approve/reject.
        if pending is not None:
            hitl_coordinator.store.mark_resolved(pending.pending_id, "expired")
        yield format_sse(
            "chunk",
            {"type": "error", "message": format_stream_error(exc, locale)},
        )


@router.post("/agents/{agent_id}/chat/hitl/resume", summary="Resume HITL approval (SSE)")
async def resume_hitl(
    agent_id: str,
    body: HitlResumeBody,
    request: Request,
    user: Any = Depends(current_user),
    server: Any = Depends(get_server),
) -> StreamingResponse:
    """Resume a paused human-in-the-loop tool approval and stream subsequent chunks."""
    assert_agent_access(server, agent_id, user)
    processor = server.app_runtime.gateway.processor
    hitl_coordinator = processor.hitl_coordinator
    store = hitl_coordinator.store
    locale = resolve_request_locale(request)
    requested_id = (body.pending_id or "").strip()
    pending = (
        store.resolve_pending_for_thread(
            body.thread_id, agent_id=agent_id, user_id=user.id, pending_id=requested_id
        )
        if requested_id
        else None
    )
    if pending is not None and (reason := decision_rejection_reason(pending, body.decisions)):
        raise HTTPException(status_code=400, detail=reason)

    async def gen() -> AsyncIterator[str]:
        # A queued response can start after another request has consumed the card.
        if pending is None or store.get(requested_id) is not pending or pending.status != "pending":
            yield format_sse(
                "chunk",
                {"type": "error", "message": slash_tr("hitl.expired", normalize_locale(locale))},
            )
            return
        gateway = server.app_runtime.gateway
        row = gateway.thread_registry.get_thread(body.thread_id)
        if row is None or row.agent_id != agent_id or row.user_id != user.id:
            yield format_sse(
                "chunk",
                {
                    "type": "error",
                    "message": error_message(ErrorCode.THREAD_NOT_FOUND.value, locale),
                },
            )
            return
        hub = gateway.ws_hub
        if not hub.try_begin_turn(body.thread_id):
            yield format_sse(
                "chunk",
                {
                    "type": "error",
                    "message": error_message(ErrorCode.THREAD_TURN_ACTIVE.value, locale),
                },
            )
            return
        try:
            async for frame in iter_dashboard_hitl_resume_sse(
                server=server,
                processor=processor,
                hitl_coordinator=hitl_coordinator,
                agent_id=agent_id,
                thread_id=body.thread_id,
                user_id=user.id,
                decisions=body.decisions,
                pending=pending,
                session_key=pending.session_key,
                channel_type=pending.channel_type,
                locale=locale,
                is_disconnected=request.is_disconnected,
                hitl_policy=body.hitl_policy.model_dump() if body.hitl_policy is not None else None,
            ):
                yield frame
        finally:
            hub.mark_turn_idle(body.thread_id)

    return StreamingResponse(gen(), media_type="text/event-stream")


@router.post(
    "/agents/{agent_id}/chat/polish",
    summary="Polish prompt (compat)",
    deprecated=True,
)
async def polish_prompt(
    agent_id: str,
    body: PolishBody,
    request: Request,
    user: Any = Depends(current_user),
    server: Any = Depends(get_server),
) -> dict[str, str]:
    """Compat alias for ``POST /api/text/assist`` with ``kind=chat.prompt``."""
    assert_agent_access(server, agent_id, user)
    polished = await run_text_assist(
        models=require_host_models(server),
        kind="chat.prompt",
        text=body.text,
        locale=resolve_request_locale(request),
        default_model=body.default_model,
    )
    return {"text": polished}
