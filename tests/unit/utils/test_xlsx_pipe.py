from __future__ import annotations

import json
import subprocess
import sys
from datetime import datetime
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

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
    assert json.loads(reread.stdout)["sheets"][0]["rows"][3] == [
        "总计",
        {"formula": "SUM(B2:B3)", "value": 200},
    ]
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


def test_xlsx_recalculates_source_formulas_and_excludes_hidden_sheets() -> None:
    book = Workbook()
    book.calculation.calcMode = "manual"
    sheet = book.active
    assert sheet is not None
    sheet.title = "采购台账"
    sheet.append([125, 100, "=SUM(A1:B1)"])
    for state in ("hidden", "veryHidden"):
        private = book.create_sheet(f"内部备注-{state}")
        private["A1"] = "不发送"
        private.sheet_state = state
    original = BytesIO()
    book.save(original)
    stale = BytesIO()
    with ZipFile(original) as source, ZipFile(stale, "w") as target:
        for name in source.namelist():
            data = source.read(name)
            if name == "xl/worksheets/sheet1.xml":
                data = data.replace(b"<v></v>", b"<v>200</v>")
            target.writestr(name, data)
    assert load_workbook(stale, data_only=True)["采购台账"]["C1"].value == 200

    extracted = run_codec("xlsx-read", stale.getvalue())
    assert extracted.returncode == 0
    assert json.loads(extracted.stdout) == {
        "sheets": [
            {
                "name": "采购台账",
                "rows": [
                    [
                        125,
                        100,
                        {
                            "formula": "SUM(A1:B1)",
                            "value": 225,
                        },
                    ]
                ],
            }
        ],
    }


def test_xlsx_writes_editable_arithmetic_and_recalculates_formula_dependencies() -> None:
    formulas = ["A1+B1", "A1-B1", "A1*B1", "A1/B1", "-A1", "C1+B1*-(D1-6)"]
    rows = [[12, 3, *({"formula": formula} for formula in formulas)]]
    data = {"sheets": [{"name": "汇总", "rows": rows}]}
    result = run_codec("xlsx-write", json.dumps(data).encode())
    assert result.returncode == 0
    assert list(load_workbook(BytesIO(result.stdout))["汇总"].values) == [
        (12, 3, *(f"={formula}" for formula in formulas))
    ]
    reread = run_codec("xlsx-read", result.stdout)
    assert reread.returncode == 0
    cells = json.loads(reread.stdout)["sheets"][0]["rows"][0][2:]
    assert [cell["value"] for cell in cells] == [15, 9, 36, 4, -12, 6]


def test_xlsx_extraction_keeps_display_values_for_calculated_dates_and_codes() -> None:
    book = Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.append([datetime(2026, 11, 30), "=A1+7", 6, "=C1+1"])
    sheet["B1"].number_format = "yyyy-mm-dd"
    sheet["D1"].number_format = "0000"
    source = BytesIO()
    book.save(source)

    extracted = run_codec("xlsx-read", source.getvalue())
    assert extracted.returncode == 0
    assert json.loads(extracted.stdout)["sheets"][0]["rows"][0] == [
        "2026-11-30T00:00:00",
        {"formula": "A1+7", "value": "2026-12-07T00:00:00"},
        6,
        {"formula": "C1+1", "value": "0007"},
    ]


@pytest.mark.parametrize(
    ("formula", "inputs"),
    [
        ("AVERAGE(A1:B1)", ["甲", "乙"]),
        ("A1/B1", [10, 0]),
        ("A1+B1", ["甲", 1]),
        ("1/(A1-1)", [1.0000000000000002]),
    ],
)
def test_xlsx_refuses_calculation_errors(formula: str, inputs: list) -> None:
    data = {"sheets": [{"name": "汇总", "rows": [[*inputs, {"formula": formula}]]}]}
    result = run_codec("xlsx-write", json.dumps(data).encode())
    assert result.returncode == 2
    assert not result.stdout


@pytest.mark.parametrize(
    "formula",
    [
        'HYPERLINK("https://example.com")',
        "其他表!A1",
        "SUM(A10000:Z1)",
        "SUM(A1:A2)",
        "SUM(" + ",".join(["1"] * 256) + ")",
        "SUM(" * 65 + "1" + ")" * 65,
    ],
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
