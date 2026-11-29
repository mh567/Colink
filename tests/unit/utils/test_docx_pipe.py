from __future__ import annotations

import json
import subprocess
import sys
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from docx import Document


def run_codec(mode: str, data: bytes) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [sys.executable, "-B", "-m", "octop.infra.utils.docx_pipe", mode],
        input=data,
        capture_output=True,
        timeout=20,
        check=False,
    )


def test_codec_round_trip_produces_an_editable_chinese_document() -> None:
    result = run_codec("write", "# 会议汇总\n\n星期五提交报告。".encode())
    assert result.returncode == 0, result.stderr
    document = Document(BytesIO(result.stdout))
    assert document.paragraphs[0].style.name == "Heading 1"
    document.paragraphs[1].add_run("负责人：张三。")
    edited = BytesIO()
    document.save(edited)

    extracted = run_codec("read", edited.getvalue())
    assert extracted.returncode == 0, extracted.stderr
    assert "星期五提交报告。负责人：张三。" in extracted.stdout.decode()


def test_codec_refuses_an_oversized_expanded_document() -> None:
    archive = BytesIO()
    with ZipFile(archive, "w", compression=8) as package:
        package.writestr("word/document.xml", b" " * (16 * 1024 * 1024 + 1))
    result = run_codec("read", archive.getvalue())
    assert result.returncode == 2
    assert not result.stdout


def test_publish_creates_a_new_editable_docx_only_in_the_picked_directory(tmp_path: Path) -> None:
    folder = tmp_path.resolve() / "会议资料"
    folder.mkdir()
    output = folder / "会议汇总.docx"
    info = folder.stat()
    metadata = json.dumps(
        {"path": str(output), "dev": str(info.st_dev), "ino": str(info.st_ino)}
    ).encode()
    document = run_codec("write", "# 会议汇总\n\n产物正文。".encode()).stdout
    data = metadata + b"\n" + document

    result = run_codec("publish", data)
    assert result.returncode == 0, result.stderr
    assert not json.loads(result.stdout).get("error")
    assert Document(output).paragraphs[1].text == "产物正文。"

    assert json.loads(run_codec("publish", data).stdout) == {"error": "LOCAL_DOCX_EXISTS"}
    assert output.read_bytes() == document

    folder.rename(folder.with_name("旧目录"))
    folder.mkdir()
    assert json.loads(run_codec("publish", data).stdout) == {"error": "LOCAL_SCOPE_UNSAFE_PATH"}
    assert not output.exists()
