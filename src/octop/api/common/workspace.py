"""Shared workspace helpers (not route handlers)."""

from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from octop_harness.backends.workspace import BackendWorkspace

from octop.api.common.agent import require_agent_owner_row
from octop.infra.agents.workspace.dir import SCOPED_WORKSPACE_DIRNAME, resolve_workspace_host_path
from octop.infra.errors import ErrorCode, OctopError
from octop.infra.utils.host_dirs import (
    is_host_filesystem_root,
    iter_local_backend_root_dirs,
    normalize_host_path,
)

if TYPE_CHECKING:
    from octop_harness import HarnessAgent

# deepagents.backends.utils.EMPTY_CONTENT_WARNING — shown to LLM tools, not humans.
_DEEPAGENTS_EMPTY_WARNING = "System reminder: File exists but has empty contents"


def coerce_read_content(content: Any) -> str:
    """Normalize backend read payloads for the dashboard file viewer."""
    if content is None:
        return ""
    if isinstance(content, list):
        content = "\n".join(str(line) for line in content)
    text = str(content)
    if text == _DEEPAGENTS_EMPTY_WARNING:
        return ""
    return text


def require_running_agent(server: Any, agent_id: str) -> HarnessAgent:
    """Return the live harness agent or raise not-running / not-found errors."""
    assert server.app_runtime is not None
    return cast("HarnessAgent", server.app_runtime.agent_registry.get_agent(agent_id))


async def require_running_workspace(
    agent_id: str,
    *,
    user: Any,
    as_user: int | None,
    server: Any,
    owner_only: bool = False,
) -> BackendWorkspace:
    """Auth-checked :class:`BackendWorkspace` for a running agent.

    PATCH /agents triggers a background ``arebuild_agent`` that briefly
    removes the live harness handle while the DB row still says ``running``.
    Workspace file I/O does not need the compiled graph, so during that
    window we fall back to :meth:`AgentManager.workspace_for_agent`.
    Stopped / failed agents still raise — the fallback is only for the
    rebuild gap, not a way to edit a stopped workspace through this helper.
    """
    checker = require_agent_owner_row
    row = checker(agent_id, user=user, as_user=as_user, server=server)
    try:
        return require_running_agent(server, agent_id).workspace
    except OctopError as exc:
        if exc.code is not ErrorCode.AGENT_NOT_RUNNING:
            raise
        state = str(getattr(row, "last_state", "") or "").strip().lower()
        if state != "running":
            raise
        assert server.app_runtime is not None
        fallback = server.app_runtime.agent_registry.workspace_for_agent(agent_id)
        if fallback is None:
            raise
        return cast("BackendWorkspace", fallback)


async def require_agent_workspace(
    agent_id: str,
    *,
    user: Any,
    server: Any,
    as_user: int | None = None,
    owner_only: bool = False,
) -> BackendWorkspace:
    """Auth-checked workspace even when the agent is stopped.

    Used for display files (e.g. expert avatar) that must work from the
    experts list without requiring a running harness handle, and for owner-only chat artifact preview/download.
    """
    checker = require_agent_owner_row
    checker(agent_id, user=user, as_user=as_user, server=server)
    assert server.app_runtime is not None
    workspace = server.app_runtime.agent_registry.workspace_for_agent(agent_id)
    if workspace is None:
        raise OctopError(ErrorCode.AGENT_NOT_FOUND, f"agent {agent_id!r} not found")
    return cast("BackendWorkspace", workspace)


def workspace_api_path(raw: str) -> str:
    """Map dashboard ``/`` / ``/foo`` paths to workspace-relative fragments for I/O."""
    text = raw.strip().replace("\\", "/")
    if not text or text == "/":
        return "."
    return text.lstrip("/")


def _within_host_path(path: Path, root: Path) -> bool:
    if path.is_relative_to(root):
        return True
    # macOS volumes may be case-insensitive without canonicalizing path spelling.
    prefix = path.parts[: len(root.parts)]
    if tuple(part.casefold() for part in prefix) == tuple(part.casefold() for part in root.parts):
        with suppress(OSError):
            return Path(*prefix).samefile(root)
    return False


def assert_workspace_host_path(
    path: Path, *, data_root: Path, agent_id: str | None, recursive: bool = False
) -> None:
    """Keep workspace requests out of server data and other managed workspaces."""
    try:
        path = path.expanduser().absolute()
        data_root = data_root.expanduser().absolute()
        resolved = normalize_host_path(str(path))
        resolved_root = normalize_host_path(str(data_root))
    except (OSError, RuntimeError, ValueError) as exc:
        raise OctopError(ErrorCode.FORBIDDEN, "workspace path not allowed") from exc

    for target, root in ((path, data_root), (resolved, resolved_root)):
        if _within_host_path(target, root):
            if agent_id and any(
                _within_host_path(target, root / parent / agent_id)
                for parent in ("agents", SCOPED_WORKSPACE_DIRNAME)
            ):
                continue
            raise OctopError(ErrorCode.FORBIDDEN, "workspace path not allowed")
        if recursive and _within_host_path(root, target):
            raise OctopError(ErrorCode.FORBIDDEN, "workspace path not allowed")


def assert_workspace_config_paths(
    config: dict[str, Any], *, data_root: Path, agent_id: str | None = None
) -> None:
    """Validate workspace roots before storing user-supplied configuration."""
    raw = config.get("workspace_dir")
    if isinstance(raw, str) and raw.strip():
        assert_workspace_host_path(Path(raw.strip()), data_root=data_root, agent_id=agent_id)
        try:
            host = resolve_workspace_host_path(raw, config)
        except (OSError, RuntimeError, ValueError) as exc:
            raise OctopError(ErrorCode.FORBIDDEN, "workspace path not allowed") from exc
        assert_workspace_host_path(host, data_root=data_root, agent_id=agent_id)
    for root in iter_local_backend_root_dirs(config.get("backend")):
        if not is_host_filesystem_root(root):
            assert_workspace_host_path(Path(root), data_root=data_root, agent_id=agent_id)


def _assert_workspace_io_paths(
    workspace: BackendWorkspace,
    paths: tuple[str, ...],
    *,
    server: Any,
    agent_id: str,
    recursive: bool,
) -> None:
    data_root = server.paths.root
    config = server.app_runtime.agent_registry.get_config(agent_id)
    assert_workspace_config_paths(config, data_root=data_root, agent_id=agent_id)
    assert_workspace_host_path(workspace.workspace_dir, data_root=data_root, agent_id=agent_id)

    configured_root = config.get("workspace_dir")
    workspace_root = (
        resolve_workspace_host_path(configured_root, config)
        if isinstance(configured_root, str) and configured_root.strip()
        else workspace.workspace_dir
    )
    backend_roots = [
        Path(root).expanduser()
        for root in iter_local_backend_root_dirs(config.get("backend"))
        if not is_host_filesystem_root(root)
    ]
    for path in paths:
        text = path.replace("\\", "/")
        fragment = text.lstrip("/")
        try:
            raw = Path(text).expanduser()
            mapped = Path(workspace.resolve_path(path))
        except (OSError, RuntimeError, ValueError) as exc:
            raise OctopError(ErrorCode.FORBIDDEN, "workspace path not allowed") from exc
        candidates: set[Path] = set()
        if mapped.parent != mapped or raw.is_absolute():
            candidates.add(mapped)
        if raw.is_absolute():
            candidates.add(raw)
        else:
            candidates.add(workspace_root / raw)
            candidates.add(workspace_root / workspace.system_rel(text))
        if raw.is_absolute() or not recursive:
            # File reads can probe the host mount before the workspace fallback.
            for root in backend_roots:
                candidates.add(root / fragment)
                candidates.add(root / workspace.system_rel(fragment))
        for candidate in candidates:
            assert_workspace_host_path(
                candidate, data_root=data_root, agent_id=agent_id, recursive=recursive
            )


async def assert_workspace_io_paths(
    workspace: BackendWorkspace,
    *paths: str,
    server: Any,
    agent_id: str,
    recursive: bool = False,
) -> None:
    await asyncio.to_thread(
        _assert_workspace_io_paths,
        workspace,
        paths,
        server=server,
        agent_id=agent_id,
        recursive=recursive,
    )


def reanchor_entry_path(entry_path: str, *, parent: str) -> str:
    """Anchor a single-level listing entry under *parent* (the requested dir).

    A directory listing only carries entry names, so the dashboard must get
    ``{requested}/{name}`` back — otherwise a backend that presents longer
    paths yields keys the workspace API cannot resolve on the next request.
    """
    name = entry_path.strip().replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
    base = parent.strip().replace("\\", "/").rstrip("/")
    if base in ("", "."):
        return name
    return f"{base}/{name}" if name else base


def file_info_to_dict(info: Any) -> dict[str, Any]:
    """Coerce a ``FileInfo`` TypedDict into a JSON-friendly dict."""
    if isinstance(info, dict):
        path = info.get("path")
        is_dir = info.get("is_dir")
        size = info.get("size")
        modified_at = info.get("modified_at")
    else:
        path = getattr(info, "path", None)
        is_dir = getattr(info, "is_dir", None)
        size = getattr(info, "size", None)
        modified_at = getattr(info, "modified_at", None)
    out: dict[str, Any] = {"path": path}
    if is_dir is not None:
        out["is_dir"] = bool(is_dir)
    if size is not None:
        out["size"] = int(size)
    if modified_at is not None:
        out["modified_at"] = modified_at
    return out
