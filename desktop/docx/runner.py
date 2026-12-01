"""Fixed desktop codec. Inputs and outputs are bytes on local pipes."""

from __future__ import annotations

import ast
import json
import math
import operator
import os
import re
import site
import sys
from collections.abc import Iterator
from contextlib import ExitStack, closing, contextmanager
from datetime import date, time, timedelta
from graphlib import TopologicalSorter
from io import BytesIO
from pathlib import Path
from stat import FILE_ATTRIBUTE_REPARSE_POINT
from typing import BinaryIO
from uuid import uuid4
from zipfile import ZipFile

_MAX_INPUT = 1024 * 1024
_MAX_PDF_OUTPUT = 20 * _MAX_INPUT
_MAX_TEXT = 60000
_MAX_CELLS = 10000
_MAX_SHEETS = 10
_MAX_REFERENCES = 100_000
_MAX_FUNCTION_ARGUMENTS = 255
_MAX_FUNCTION_DEPTH = 64
_FUNCTIONS = {"SUM(", "AVERAGE(", "MIN(", "MAX(", "COUNT("}
_REFERENCE = re.compile(r"\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,4})")
_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?")
_ARITHMETIC = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.UAdd: operator.pos,
    ast.USub: operator.neg,
}

type _Position = tuple[int, int]
type _Range = tuple[int, int, int, int]
type _Formula = tuple[ast.expr, list[_Range]]
type _CellValue = str | float | int | bool | None


def _parse_formula(formula: str) -> _Formula:
    from openpyxl.formula import Tokenizer
    from openpyxl.formula.tokenizer import Token
    from openpyxl.utils import column_index_from_string

    if not 0 < len(formula) <= 1000 or formula.startswith("="):
        raise ValueError("invalid formula")
    parts: list[str] = []
    groups: list[str] = []
    ranges: list[_Range] = []
    expect_operand = True
    for token in Tokenizer(f"={formula}").items:
        kind = (token.type, token.subtype)
        part = token.value
        if token.type == Token.WSPACE:
            continue
        if expect_operand and kind in {(Token.FUNC, Token.OPEN), (Token.PAREN, Token.OPEN)}:
            part = part.upper()
            if token.type == Token.FUNC:
                if part not in _FUNCTIONS:
                    raise ValueError("unsupported function")
                if groups.count(Token.FUNC) >= _MAX_FUNCTION_DEPTH:
                    raise ValueError("too many nested functions")
            groups.append(token.type)
        elif expect_operand and token.type == Token.OP_PRE and part in {"+", "-"}:
            pass
        elif expect_operand and kind == (Token.OPERAND, Token.NUMBER):
            part = str(_number(part))
            expect_operand = False
        elif expect_operand and kind == (Token.OPERAND, Token.RANGE):
            references = part.split(":")
            if len(references) > 2:
                raise ValueError("invalid formula range")
            positions = []
            for reference in references:
                match = _REFERENCE.fullmatch(reference)
                if not match:
                    raise ValueError("formula reference out of bounds")
                positions.append((int(match[2]), column_index_from_string(match[1])))
            first_row, first_col = positions[0]
            last_row, last_col = positions[-1]
            top, bottom = sorted((first_row, last_row))
            left, right = sorted((first_col, last_col))
            if bottom * right > _MAX_CELLS:
                raise ValueError("formula reference out of bounds")
            part = f"r{len(ranges)}"
            ranges.append((top, bottom, left, right))
            expect_operand = False
        elif not expect_operand and groups and kind == (groups[-1], Token.CLOSE):
            groups.pop()
        elif not expect_operand and (
            (token.type == Token.OP_IN and part in {"+", "-", "*", "/"})
            or (groups and groups[-1] == Token.FUNC and kind == (Token.SEP, Token.ARG))
        ):
            expect_operand = True
        else:
            raise ValueError("unsupported formula")
        parts.append(part)
    if groups or expect_operand:
        raise ValueError("incomplete formula")
    # The allowlisted tokens become an expression tree for precedence, never executable code.
    return ast.parse(" ".join(parts), mode="eval").body, ranges


def _number(value: _CellValue) -> float:
    if isinstance(value, str) and not _NUMBER.fullmatch(value.strip()):
        raise ValueError("formula cannot use a non-numeric operand")
    number = float(value) if value is not None else 0.0
    if not math.isfinite(number):
        raise ValueError("non-finite formula result")
    return number


def _positions(reference: _Range) -> Iterator[_Position]:
    top, bottom, left, right = reference
    for row in range(top, bottom + 1):
        for col in range(left, right + 1):
            yield row, col


def _evaluate_formula(formula: _Formula, values: dict[_Position, _CellValue]) -> _CellValue:
    expression, ranges = formula

    def reference(node: ast.Name) -> Iterator[_CellValue]:
        return (values.get(position) for position in _positions(ranges[int(node.id[1:])]))

    def evaluate(node: ast.expr) -> _CellValue:
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            items = reference(node)
            value = next(items)
            if next(items, ...) is not ...:
                raise ValueError("formula range requires an aggregate function")
            return 0 if value is None else value
        if isinstance(node, ast.BinOp):
            return _number(
                _ARITHMETIC[type(node.op)](
                    _number(evaluate(node.left)), _number(evaluate(node.right))
                )
            )
        if isinstance(node, ast.UnaryOp):
            return _number(_ARITHMETIC[type(node.op)](_number(evaluate(node.operand))))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if len(node.args) > _MAX_FUNCTION_ARGUMENTS:
                raise ValueError("too many function arguments")
            numbers = [
                _number(value)
                for arg in node.args
                for value in (reference(arg) if isinstance(arg, ast.Name) else [evaluate(arg)])
                if type(value) in {int, float}
            ]
            match node.func.id:
                case "SUM":
                    return math.fsum(numbers)
                case "AVERAGE":
                    return math.fsum(numbers) / len(numbers)
                case "MIN":
                    return min(numbers, default=0)
                case "MAX":
                    return max(numbers, default=0)
                case "COUNT":
                    return len(numbers)
        raise ValueError("unsupported formula expression")

    return evaluate(expression)


def _calculate_sheet(
    formulas: dict[_Position, _Formula],
    values: dict[_Position, _CellValue],
    remaining_references: int,
) -> int:
    graph: TopologicalSorter[_Position] = TopologicalSorter()
    for position, (_, ranges) in formulas.items():
        remaining_references -= sum(
            (bottom - top + 1) * (right - left + 1) for top, bottom, left, right in ranges
        )
        if remaining_references < 0:
            raise ValueError("workbook exceeds formula reference limit")
        graph.add(
            position,
            *(cell for span in ranges for cell in _positions(span) if cell in formulas),
        )
    for position in graph.static_order():
        values[position] = _evaluate_formula(formulas[position], values)
    return remaining_references


def _display_value(
    value: _CellValue | date | time | timedelta, number_format: str | None
) -> _CellValue:
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, timedelta):
        return str(value)
    if (
        type(value) in {int, float}
        and number_format
        and re.fullmatch(r"0{2,32}", number_format)
        and math.isfinite(value)
        and value == int(value)
    ):
        return f"{int(value):0{len(number_format)}d}"
    return value


def _read_workbook(data: bytes) -> bytes:
    from openpyxl import load_workbook
    from openpyxl.styles.numbers import is_date_format, is_timedelta_format
    from openpyxl.utils.datetime import from_excel, to_excel

    with ZipFile(BytesIO(data)) as package:
        members = package.infolist()
        if (
            len(members) > 512
            or len(set(package.namelist())) != len(members)
            or sum(part.file_size for part in members) > 16 * _MAX_INPUT
            or any(
                part.filename.startswith("xl/externalLinks/")
                or part.filename.endswith("vbaProject.bin")
                for part in members
            )
        ):
            raise ValueError("unsupported workbook archive")
    sheets = []
    cells = 0
    remaining_references = _MAX_REFERENCES
    with closing(load_workbook(BytesIO(data), read_only=True, keep_links=False)) as book:
        if not 0 < len(book.worksheets) <= _MAX_SHEETS:
            raise ValueError("invalid sheet count")
        for sheet in book.worksheets:
            if sheet.sheet_state != "visible":
                continue
            # The XLSX dimension hint may understate the actual used area.
            sheet.reset_dimensions()
            rows = []
            formulas: dict[_Position, _Formula] = {}
            formula_formats: dict[_Position, str] = {}
            values: dict[_Position, _CellValue] = {}
            width = 1
            for row_index, row in enumerate(sheet.rows, start=1):
                width = max(width, len(row))
                if cells + row_index * width > _MAX_CELLS:
                    raise ValueError("workbook exceeds cell limit")
                display_row = []
                for col_index, cell in enumerate(row, start=1):
                    position = (row_index, col_index)
                    value = cell.value
                    if cell.data_type == "e":
                        raise ValueError("source cell contains a calculation error")
                    if cell.data_type == "f":
                        if not isinstance(value, str) or not value.startswith("="):
                            raise ValueError("unsupported source formula")
                        formula = value[1:]
                        formulas[position] = _parse_formula(formula)
                        formula_formats[position] = cell.number_format
                        display_row.append({"formula": formula})
                        continue
                    if isinstance(value, (date, time, timedelta)):
                        values[position] = to_excel(value, book.epoch)
                    elif value is not None:
                        values[position] = value
                    display_row.append(_display_value(value, cell.number_format))
                rows.append(display_row)
            remaining_references = _calculate_sheet(formulas, values, remaining_references)
            for (row_index, col_index), number_format in formula_formats.items():
                value = values[row_index, col_index]
                if type(value) in {int, float} and is_date_format(number_format):
                    value = from_excel(
                        value, book.epoch, timedelta=is_timedelta_format(number_format)
                    )
                rows[row_index - 1][col_index - 1]["value"] = _display_value(value, number_format)
            cells += len(rows) * width
            sheets.append({"name": sheet.title, "rows": rows})
    if not any(value is not None for sheet in sheets for row in sheet["rows"] for value in row):
        raise ValueError("empty workbook")
    result = json.dumps({"sheets": sheets}, ensure_ascii=False, allow_nan=False)
    if len(result) > _MAX_TEXT:
        raise ValueError("workbook exceeds text limit")
    return result.encode()


def _write_workbook(text: str) -> bytes:
    from openpyxl import Workbook
    from openpyxl.compat import safe_string

    data = json.loads(text)
    if not isinstance(data, dict) or set(data) != {"sheets"}:
        raise ValueError("invalid workbook data")
    sheets = data["sheets"]
    if not isinstance(sheets, list) or not 0 < len(sheets) <= _MAX_SHEETS:
        raise ValueError("invalid sheet count")
    book = Workbook()
    book.remove(book.worksheets[0])
    cells = 0
    remaining_references = _MAX_REFERENCES
    populated = False
    for sheet in sheets:
        if not isinstance(sheet, dict) or set(sheet) != {"name", "rows"}:
            raise ValueError("invalid sheet")
        name, rows = sheet["name"], sheet["rows"]
        if (
            not isinstance(name, str)
            or not name.strip()
            or len(name) > 31
            or name.startswith("'")
            or name.endswith("'")
            or name.casefold() in {existing.casefold() for existing in book.sheetnames}
            or not isinstance(rows, list)
            or any(not isinstance(row, list) for row in rows)
        ):
            raise ValueError("invalid sheet name or rows")
        width = max((len(row) for row in rows), default=0)
        cells += len(rows) * width
        if cells > _MAX_CELLS:
            raise ValueError("workbook exceeds cell limit")
        target = book.create_sheet(name)
        formulas: dict[_Position, _Formula] = {}
        values: dict[_Position, _CellValue] = {}
        for row_index, row in enumerate(rows, start=1):
            for col_index, value in enumerate(row, start=1):
                if value is None:
                    continue
                populated = True
                cell = target.cell(row_index, col_index)
                if isinstance(value, str) and len(value) <= 32767:
                    cell.value = value
                    cell.data_type = "s"
                    values[row_index, col_index] = value
                elif type(value) in {int, float, bool} and math.isfinite(value):
                    cell.value = value
                    # Recalculate the serialized number, which can round a tiny denominator to zero.
                    values[row_index, col_index] = (
                        value if isinstance(value, bool) else float(safe_string(value))
                    )
                elif (
                    isinstance(value, dict)
                    and set(value) == {"formula"}
                    and isinstance(value["formula"], str)
                ):
                    formulas[row_index, col_index] = _parse_formula(value["formula"])
                    cell.value = f"={value['formula']}"
                else:
                    raise ValueError("invalid cell data")
        remaining_references = _calculate_sheet(formulas, values, remaining_references)
    if not populated:
        raise ValueError("empty workbook")
    output = BytesIO()
    book.save(output)
    return output.getvalue()


def _convert(mode: str, data: bytes) -> bytes:
    packages = str(Path(__file__).resolve().parents[1] / "packages")
    site.addsitedir(packages)
    sys.path.insert(0, packages)
    if mode == "xlsx-read":
        return _read_workbook(data)
    if mode == "xlsx-write":
        text = data.decode()
        if len(text) > _MAX_TEXT:
            raise ValueError("workbook exceeds text limit")
        return _write_workbook(text)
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


def _publish(source: BinaryIO, status: BinaryIO, extension: str) -> bytes:
    metadata = source.readline(_MAX_INPUT + 1)
    if not metadata.endswith(b"\n"):
        raise ValueError("invalid output grant")
    grant = json.loads(metadata)
    size = grant["size"]
    limit = _MAX_PDF_OUTPUT if extension == ".pdf" else _MAX_INPUT
    if type(size) is not int or not 0 < size <= limit:
        raise ValueError("invalid document size")
    document = source.read(size)
    if len(document) != size:
        raise ValueError("invalid document")
    output = Path(grant["path"])
    directory = output.parent
    if not output.is_absolute() or output.suffix.lower() != extension or ":" in output.name:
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
    extension = {
        "publish": ".docx",
        "publish-xlsx": ".xlsx",
        "publish-pptx": ".pptx",
        "publish-pdf": ".pdf",
        "publish-ocr": ".txt",
    }.get(mode)
    try:
        if extension:
            result = _publish(sys.stdin.buffer, sys.stdout.buffer, extension)
        else:
            data = sys.stdin.buffer.read(_MAX_INPUT + 1)
            if not data or len(data) > _MAX_INPUT or not mode:
                return 2
            result = _convert(mode, data)
        if not result or len(result) > _MAX_INPUT:
            return 2
    except FileExistsError:
        if not extension:
            return 2
        format_name = "OCR" if extension == ".txt" else extension[1:].upper()
        code = f"LOCAL_{format_name}_EXISTS"
        result = json.dumps({"error": code}).encode()
    except Exception:
        # Document data and parser diagnostics never leave this process.
        return 2
    sys.stdout.buffer.write(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
