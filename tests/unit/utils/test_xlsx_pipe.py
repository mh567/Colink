from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest
from openpyxl import Workbook, load_workbook

RUNNER = Path(__file__).resolve().parents[3] / "desktop" / "docx" / "runner.py"


def run_codec(mode: str, data: bytes) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [sys.executable, "-I", "-B", str(RUNNER), mode],
        input=data,
        capture_output=True,
        timeout=20,
        check=False,
    )


def test_chinese_xlsx_is_extracted_and_published_as_a_new_editable_workbook(tmp_path: Path) -> None:
    folder = tmp_path.resolve() / "采购资料"
    folder.mkdir()
    source = folder / "原始台账.xlsx"
    output = folder / "采购汇总.xlsx"
    book = Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.title = "台账"
    sheet.append(["货品", "金额", "编号"])
    sheet.append(["桌椅", 125.5, 7])
    sheet["C2"].number_format = "0000"
    sheet.append(["文具", 74.5, "=文本"])
    sheet["C3"].data_type = "s"
    book.save(source)
    original = source.read_bytes()

    extracted = run_codec("xlsx-read", original)
    assert extracted.returncode == 0, extracted.stderr
    data = json.loads(extracted.stdout)["sheets"][0]
    assert data["name"] == "台账"
    assert data["rows"][1:] == [["桌椅", 125.5, "0007"], ["文具", 74.5, "=文本"]]
    data["rows"].append(["总计", {"formula": "SUM(B2:B3)"}])

    generated = run_codec("xlsx-write", json.dumps({"sheets": [data]}).encode())
    assert generated.returncode == 0, generated.stderr
    info = folder.stat()
    metadata = json.dumps(
        {
            "path": str(output),
            "dev": str(info.st_dev),
            "ino": str(info.st_ino),
            "size": len(generated.stdout),
        }
    ).encode()
    payload = metadata + b"\n" + generated.stdout + b"1"
    published = run_codec("publish-xlsx", payload)
    assert published.returncode == 0, published.stderr
    assert published.stdout.startswith(b"ready\n")
    assert "error" not in json.loads(published.stdout.splitlines()[-1])
    assert source.read_bytes() == original

    result = load_workbook(output)["台账"]
    assert result["B2"].value == 125.5
    assert result["C3"].value == "=文本" and result["C3"].data_type == "s"
    assert result["B4"].value == "=SUM(B2:B3)"
    reread = run_codec("xlsx-read", output.read_bytes())
    assert reread.returncode == 0, reread.stderr
    assert json.loads(reread.stdout)["sheets"][0]["rows"][3] == ["总计", {"formula": "SUM(B2:B3)"}]
    assert json.loads(run_codec("publish-xlsx", payload).stdout.splitlines()[-1]) == {
        "error": "LOCAL_XLSX_EXISTS"
    }
    assert output.read_bytes() == generated.stdout

    folder.rename(folder.with_name("移走的目录"))
    folder.mkdir()
    assert json.loads(run_codec("publish-xlsx", payload).stdout) == {
        "error": "LOCAL_SCOPE_UNSAFE_PATH"
    }
    assert not output.exists()
    assert (folder.with_name("移走的目录") / output.name).read_bytes() == generated.stdout


@pytest.mark.parametrize(
    "formula",
    ['HYPERLINK("https://example.com")', "其他表!A1", "SUM(A10000:Z1)", "SUM(A1:A2)"],
)
def test_xlsx_refuses_unsupported_formulas(formula: str) -> None:
    data = {"sheets": [{"name": "汇总", "rows": [[{"formula": formula}]]}]}
    result = run_codec("xlsx-write", json.dumps(data).encode())
    assert result.returncode == 2
    assert not result.stdout


def test_corrupt_xlsx_produces_no_data() -> None:
    result = run_codec("xlsx-read", b"not a workbook")
    assert result.returncode == 2
    assert not result.stdout
