"""Fixed desktop codec. Inputs and outputs are bytes on local pipes."""

from __future__ import annotations

import json
import os
import site
import sys
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from io import BytesIO
from pathlib import Path
from stat import FILE_ATTRIBUTE_REPARSE_POINT
from typing import BinaryIO
from uuid import uuid4
from zipfile import ZipFile

_MAX_INPUT = 1024 * 1024
_MAX_TEXT = 60000


def _convert(mode: str, data: bytes) -> bytes:
    packages = str(Path(__file__).resolve().parents[1] / "packages")
    site.addsitedir(packages)
    sys.path.insert(0, packages)
    from octop.infra.utils.doc_edit import DocxDocConverter

    if mode == "write":
        text = data.decode()
        if not text.strip() or len(text) > _MAX_TEXT:
            raise ValueError("invalid document text")
        return DocxDocConverter.from_markdown(text)
    if mode != "read":
        raise ValueError("invalid operation")
    with ZipFile(BytesIO(data)) as package:
        members = package.infolist()
        if len(members) > 512 or sum(part.file_size for part in members) > 16 * _MAX_INPUT:
            raise ValueError("expanded document exceeds limit")
    text = DocxDocConverter.to_markdown(data)
    if not text.strip() or len(text) > _MAX_TEXT:
        raise ValueError("invalid document text")
    return text.encode()


@contextmanager
def _pinned_directory(path: Path) -> Iterator[int | None]:
    if os.name != "nt":
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            yield fd
        finally:
            os.close(fd)
        return

    # Keep every Windows ancestor open without delete sharing until publication.
    import ctypes
    from ctypes import wintypes

    kernel = vars(ctypes)["WinDLL"]("kernel32", use_last_error=True)
    open_dir = kernel.CreateFileW
    open_dir.argtypes = (
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    )
    open_dir.restype = wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes = (wintypes.HANDLE,)
    close.restype = wintypes.BOOL
    list_directory = 1
    share_read_write = 3
    open_existing = 3
    open_directory_without_following_reparse_point = 0x02200000
    with ExitStack() as stack:
        for directory in [*reversed(path.parents), path]:
            handle = open_dir(
                str(directory),
                list_directory,
                share_read_write,
                None,
                open_existing,
                open_directory_without_following_reparse_point,
                None,
            )
            if handle == ctypes.c_void_p(-1).value:
                raise OSError("unable to lock output directory")
            stack.callback(close, handle)
            stat = directory.lstat()
            if (
                not directory.is_dir()
                or getattr(stat, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT
            ):
                raise ValueError("directory is a reparse point")
        yield None


def _file_identity(info: os.stat_result) -> tuple[int, int]:
    if os.name == "nt":
        # Node's Windows stat exposes the low 32-bit volume ID and 64-bit file ID.
        return info.st_dev & 0xFFFFFFFF, info.st_ino & 0xFFFFFFFFFFFFFFFF
    return info.st_dev, info.st_ino


@contextmanager
def _staging_directory(directory: Path, parent_fd: int | None) -> Iterator[tuple[str, int | None]]:
    name = f".colink-{uuid4().hex}"
    staging = name if parent_fd is not None else str(directory / name)
    os.mkdir(staging, mode=0o700, dir_fd=parent_fd)
    fd = None
    try:
        if parent_fd is not None:
            fd = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
            stat = os.fstat(fd)
            if stat.st_mode & 0o077 or stat.st_uid != os.geteuid():
                raise ValueError("staging directory is not private")
        yield "document" if fd is not None else str(Path(staging) / "document"), fd
    finally:
        try:
            if fd is not None:
                pinned = os.fstat(fd)
                os.close(fd)
                current = os.stat(staging, dir_fd=parent_fd, follow_symlinks=False)
                if _file_identity(pinned) != _file_identity(current):
                    raise OSError("staging directory changed")
            os.rmdir(staging, dir_fd=parent_fd)
        except OSError:
            sys.stderr.write("DOCX staging directory cleanup failed\n")


def _publish(source: BinaryIO, status: BinaryIO) -> bytes:
    metadata = source.readline(_MAX_INPUT + 1)
    if not metadata.endswith(b"\n"):
        raise ValueError("invalid output grant")
    grant = json.loads(metadata)
    size = grant["size"]
    if type(size) is not int or not 0 < size <= _MAX_INPUT:
        raise ValueError("invalid document size")
    document = source.read(size)
    if len(document) != size:
        raise ValueError("invalid document")
    output = Path(grant["path"])
    directory = output.parent
    if not output.is_absolute() or output.suffix.lower() != ".docx" or ":" in output.name:
        raise ValueError("invalid output path")
    with _pinned_directory(directory) as fd:
        current = directory.lstat()
        pinned = os.fstat(fd) if fd is not None else current
        identity = (int(grant["dev"]), int(grant["ino"]))
        if directory.resolve(strict=True) != directory or any(
            _file_identity(stat) != identity for stat in (current, pinned)
        ):
            return b'{"error":"LOCAL_SCOPE_UNSAFE_PATH"}'

        destination = output.name if fd is not None else str(output)
        with _staging_directory(directory, fd) as (staged, staging_fd):
            file_fd = os.open(
                staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=staging_fd
            )
            try:
                with os.fdopen(file_fd, "wb") as stream:
                    stream.write(document)
                    stream.flush()
                    os.fsync(stream.fileno())
                    stat = os.fstat(stream.fileno())
                status.write(b"ready\n")
                status.flush()
                if source.read(1) != b"1":
                    return b'{"cancelled":true}'
                current = directory.lstat()
                if (
                    _file_identity(current) != identity
                    or directory.resolve(strict=True) != directory
                ):
                    return b'{"error":"LOCAL_SCOPE_UNSAFE_PATH"}'
                staged_stat = os.stat(staged, dir_fd=staging_fd, follow_symlinks=False)
                if _file_identity(staged_stat) != _file_identity(stat):
                    return b'{"error":"LOCAL_SCOPE_UNSAFE_PATH"}'
                if fd is None:
                    os.link(staged, destination)
                else:
                    os.link(
                        staged,
                        destination,
                        src_dir_fd=staging_fd,
                        dst_dir_fd=fd,
                        follow_symlinks=False,
                    )
            finally:
                try:
                    os.unlink(staged, dir_fd=staging_fd)
                except OSError:
                    sys.stderr.write("DOCX staging cleanup failed\n")
    dev, ino = _file_identity(stat)
    return json.dumps({"dev": str(dev), "ino": str(ino)}).encode()


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) == 2 else ""
    try:
        if mode == "publish":
            result = _publish(sys.stdin.buffer, sys.stdout.buffer)
        else:
            data = sys.stdin.buffer.read(_MAX_INPUT + 1)
            if not data or len(data) > _MAX_INPUT or not mode:
                return 2
            result = _convert(mode, data)
        if not result or len(result) > _MAX_INPUT:
            return 2
    except FileExistsError:
        if mode != "publish":
            return 2
        result = b'{"error":"LOCAL_DOCX_EXISTS"}'
    except Exception:
        # Document data and parser diagnostics never leave this process.
        return 2
    sys.stdout.buffer.write(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
