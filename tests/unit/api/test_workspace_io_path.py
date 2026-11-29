"""Workspace I/O path resolution for download / file APIs."""

from __future__ import annotations

import getpass
import os
from pathlib import Path

import pytest

from octop.api.common import workspace
from octop.api.routers.workspace import _workspace_io_path
from octop.infra.errors import ErrorCode, OctopError


def test_from_workspace_false_slash_is_host_absolute() -> None:
    abs_path = "/Users/jubaoliang/Desktop/IronMan_PPT/钢铁侠.pptx"
    assert _workspace_io_path(abs_path, from_workspace=False) == abs_path
    assert _workspace_io_path("/logo.png", from_workspace=False) == "/logo.png"


def test_from_workspace_true_slash_is_workspace_relative() -> None:
    assert _workspace_io_path("/logo.png", from_workspace=True) == "logo.png"
    assert _workspace_io_path("/outbound/a.pptx", from_workspace=True) == "outbound/a.pptx"
    assert _workspace_io_path("/", from_workspace=True) == "."


def test_relative_without_slash_always_workspace() -> None:
    assert (
        _workspace_io_path("generated/water-ppt/a.pptx", from_workspace=False)
        == "generated/water-ppt/a.pptx"
    )
    assert (
        _workspace_io_path("generated/water-ppt/a.pptx", from_workspace=True)
        == "generated/water-ppt/a.pptx"
    )


def test_file_url_always_host_absolute() -> None:
    assert (
        _workspace_io_path("file:///Users/me/report.pptx", from_workspace=False)
        == "/Users/me/report.pptx"
    )
    assert (
        _workspace_io_path("file:///Users/me/report.pptx", from_workspace=True)
        == "/Users/me/report.pptx"
    )


def test_default_from_workspace_is_false() -> None:
    assert _workspace_io_path("/Users/me/a.pptx") == "/Users/me/a.pptx"


def test_workspace_policy_separates_managed_data_from_owner_files(tmp_path: Path) -> None:
    data_root = tmp_path / "service-data"
    own_file = data_root / "agents" / "owner" / "notes.txt"
    external_file = tmp_path / "project" / "notes.txt"
    service_file = data_root / "service-records" / "example.txt"

    for path in (own_file, external_file):
        workspace.assert_workspace_host_path(path, data_root=data_root, agent_id="owner")

    with pytest.raises(OctopError) as forbidden:
        workspace.assert_workspace_host_path(service_file, data_root=data_root, agent_id="owner")
    assert forbidden.value.code is ErrorCode.FORBIDDEN


def test_configured_workspaces_keep_explicit_external_root(tmp_path: Path) -> None:
    data_root = tmp_path / "service-data"
    external_root = tmp_path / "project"
    config = {"backend": {"type": "filesystem", "root_dir": str(external_root)}}

    workspace.assert_workspace_config_paths(
        {**config, "workspace_dir": str(external_root / "work")}, data_root=data_root
    )
    with pytest.raises(OctopError) as forbidden:
        workspace.assert_workspace_config_paths(
            {**config, "workspace_dir": str(data_root)}, data_root=data_root
        )
    assert forbidden.value.code is ErrorCode.FORBIDDEN


@pytest.mark.skipif(os.name != "posix", reason="Named home expansion is OS-specific")
def test_workspace_policy_allows_current_home_without_resolving_named_homes(tmp_path: Path) -> None:
    data_root = tmp_path / "service-data"
    workspace.assert_workspace_host_path(Path("~/notes.txt"), data_root=data_root, agent_id="owner")

    with pytest.raises(OctopError) as forbidden:
        workspace.assert_workspace_host_path(
            Path(f"~{getpass.getuser()}/notes.txt"), data_root=data_root, agent_id="owner"
        )
    assert forbidden.value.code is ErrorCode.FORBIDDEN


@pytest.mark.skipif(os.name != "posix", reason="POSIX symlink fixture")
def test_workspace_policy_recognizes_symlinked_data_root(tmp_path: Path) -> None:
    real_root = tmp_path / "actual-data"
    real_root.mkdir()
    data_root = tmp_path / "configured-data"
    data_root.symlink_to(real_root, target_is_directory=True)
    own_dir = real_root / "agents" / "owner"
    own_dir.mkdir(parents=True)
    other_dir = real_root / "agents" / "other"
    other_dir.mkdir()
    alias = own_dir / "alias"
    alias.symlink_to(other_dir, target_is_directory=True)

    workspace.assert_workspace_host_path(
        own_dir / "notes.txt", data_root=data_root, agent_id="owner"
    )
    with pytest.raises(OctopError) as forbidden:
        workspace.assert_workspace_host_path(
            alias / "example.txt", data_root=data_root, agent_id="owner"
        )
    assert forbidden.value.code is ErrorCode.FORBIDDEN
