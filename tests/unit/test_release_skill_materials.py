"""Release staging removes restricted skills without changing other installed materials."""

from __future__ import annotations

import csv
import importlib.util
import os
import shutil
import subprocess
import sys
import zipfile
from importlib.metadata import distribution
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "strip_restricted_skills.py"
DIST_INFO = "octop_harness-1.0.7.dist-info"
COLINK_DIST_INFO = "colink_harness-1.0.7.post1.dist-info"
KEPT_RECORD = (
    "octop_harness/__init__.py,,\r\n"
    '"octop_harness/builtin/skills/en/keep,skill/SKILL.md",sha256=unchanged,17\r\n'
    "octop_harness/builtin/skills/en/powerpoint-extra/SKILL.md,,\r\n"
    f"{DIST_INFO}/METADATA,,\r\n"
    f"{DIST_INFO}/licenses/LICENSE,,\r\n"
    f"{DIST_INFO}/RECORD,,\r\n"
).encode()


def _installation(tmp_path: Path, dist_info: str = DIST_INFO) -> tuple[Path, dict[str, bytes]]:
    site_packages = tmp_path / "packages with spaces"
    retained = {
        "octop_harness/__init__.py": b"",
        "octop_harness/builtin/skills/en/keep,skill/SKILL.md": b"keep this skill\n",
        "octop_harness/builtin/skills/en/powerpoint-extra/SKILL.md": b"separate skill\n",
        f"{dist_info}/METADATA": b"Name: octop-harness\nVersion: 1.0.7\nLicense: MIT\n",
        f"{dist_info}/licenses/LICENSE": b"MIT license must remain\n",
        "another_component-1.0.dist-info/NOTICE": b"keep third-party notice\n",
    }
    restricted = {
        "octop_harness/builtin/skills/en/powerpoint/SKILL.md": b"prompt fixture\n",
        "octop_harness/builtin/skills/en/powerpoint/LICENSE.txt": b"restricted fixture\n",
        "octop_harness/builtin/skills/en/powerpoint/scripts/nested/tool.py": b"script fixture\n",
        "octop_harness/builtin/skills/en/powerpoint/assets/slide.xml": b"asset fixture\n",
        "octop_harness/builtin/skills/zh/powerpoint/SKILL.md": b"translated prompt fixture\n",
    }
    for relative, content in (retained | restricted).items():
        path = site_packages / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    record = site_packages / dist_info / "RECORD"
    kept_record = KEPT_RECORD.replace(DIST_INFO.encode(), dist_info.encode())
    record.write_bytes(kept_record + "".join(f"{path},,\r\n" for path in restricted).encode())
    retained[f"{dist_info}/RECORD"] = kept_record
    return site_packages, retained


def _run(site_packages: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-B", str(SCRIPT), str(site_packages)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


@pytest.mark.parametrize("dist_info", [DIST_INFO, COLINK_DIST_INFO])
def test_cli_removes_complete_trees_and_preserves_other_materials(
    tmp_path: Path, dist_info: str
) -> None:
    site_packages, retained = _installation(tmp_path, dist_info)

    for _ in range(2):
        result = _run(site_packages)
        assert result.returncode == 0, result.stderr
        actual = {
            path.relative_to(site_packages).as_posix(): path.read_bytes()
            for path in site_packages.rglob("*")
            if path.is_file()
        }
        assert actual == retained
        assert not (site_packages / "octop_harness/builtin/skills/en/powerpoint").exists()
        assert not (site_packages / "octop_harness/builtin/skills/zh/powerpoint").exists()
        with (site_packages / dist_info / "RECORD").open(encoding="utf-8", newline="") as stream:
            assert all((site_packages / row[0]).is_file() for row in csv.reader(stream))


@pytest.mark.skipif(os.name != "posix", reason="POSIX-only hardlink semantics")
def test_cli_does_not_change_a_shared_cache_record(tmp_path: Path) -> None:
    site_packages, _ = _installation(tmp_path)
    record = site_packages / DIST_INFO / "RECORD"
    cached_record = tmp_path / "cached-RECORD"
    cached_record.hardlink_to(record)
    original = cached_record.read_bytes()

    result = _run(site_packages)

    assert result.returncode == 0, result.stderr
    assert cached_record.read_bytes() == original
    assert record.read_bytes() == KEPT_RECORD


@pytest.mark.parametrize(
    ("missing", "message"),
    [
        ("tree", "SITE_PACKAGES is not a directory"),
        ("package", "octop_harness installation is missing"),
        ("metadata", "Expected one Harness dist-info, found 0"),
        ("unique-metadata", "Expected one Harness dist-info, found 2"),
        ("mixed-metadata", "Expected one Harness dist-info, found 2"),
        ("record", "RECORD"),
    ],
)
def test_cli_rejects_incomplete_or_ambiguous_installations(
    tmp_path: Path, missing: str, message: str
) -> None:
    site_packages, _ = _installation(tmp_path)
    if missing == "tree":
        shutil.rmtree(site_packages)
    elif missing == "package":
        shutil.rmtree(site_packages / "octop_harness")
    elif missing == "metadata":
        shutil.rmtree(site_packages / DIST_INFO)
    elif missing == "unique-metadata":
        (site_packages / "octop_harness-9.0.dist-info").mkdir()
    elif missing == "mixed-metadata":
        (site_packages / COLINK_DIST_INFO).mkdir()
    else:
        (site_packages / DIST_INFO / "RECORD").unlink()
    before = {path: path.read_bytes() for path in site_packages.rglob("*") if path.is_file()}

    result = _run(site_packages)

    assert result.returncode != 0
    assert "error:" in result.stderr
    assert message in result.stderr
    assert {
        path: path.read_bytes() for path in site_packages.rglob("*") if path.is_file()
    } == before


def _copy_document_runtime(packages: Path) -> None:
    source = SCRIPT.parent.parent / "src"
    for filename in (
        "octop/__init__.py",
        "octop/infra/__init__.py",
        "octop/infra/utils/__init__.py",
        "octop/infra/utils/arm64_compat.py",
        "octop/infra/utils/doc_edit.py",
        "octop/infra/utils/httpx_proxy.py",
    ):
        target = packages / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / filename, target)
    for name in ("python-docx", "lxml", "typing_extensions", "openpyxl", "et-xmlfile"):
        dist = distribution(name)
        for filename in dist.files or ():
            if ".." in filename.parts or "__pycache__" in filename.parts:
                continue
            target = packages / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(filename.locate(), target)


@pytest.mark.skipif(os.name != "posix", reason="POSIX-only packaging shell script")
def test_offline_portable_packaging_reuses_its_python(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    uv = shutil.which("uv")
    if uv is None:
        pytest.skip("uv is required for interpreter discovery")
    repo = SCRIPT.parent.parent
    checkout = tmp_path / "checkout with spaces"
    portable = checkout / "desktop" / "portable"
    portable.mkdir(parents=True)
    for name in ("package.sh", "_common.sh"):
        shutil.copyfile(repo / "desktop" / "portable" / name, portable / name)
    shutil.copytree(repo / "desktop" / "portable" / "templates", portable / "templates")
    for worker in ("pptx", "browser", "docx"):
        source = repo / "desktop" / worker
        target = checkout / "desktop" / worker
        target.mkdir()
        shutil.copyfile(source / "runner.py", target / "runner.py")
    shutil.copytree(repo / "desktop" / "pdf", checkout / "desktop" / "pdf")
    ocr = checkout / "desktop" / "ocr"
    ocr.mkdir()
    # The model boundary is stubbed here; real OCR is exercised by test_local_ocr_runner.
    (ocr / "prepare.py").write_text(
        """import os
import sys
from pathlib import Path
root = Path(sys.argv[1])
assert sys.argv[2:] == []
assert os.environ.get("TEST_BUNDLED_PYTHON") == "1"
(root / "ocr").mkdir()
(root / "ocr/fixture-marker.txt").write_text("bundled-python", encoding="utf-8")
""",
        encoding="utf-8",
    )
    (checkout / "scripts").mkdir()
    shutil.copyfile(SCRIPT, checkout / "scripts" / SCRIPT.name)
    (checkout / "pyproject.toml").write_text('version = "1.0.3b3"\n', encoding="utf-8")

    green = tmp_path / "green"
    runtime = green / "runtimes" / "linux-amd64" / "bin"
    runtime.mkdir(parents=True)
    python = runtime / "python3"
    python.write_text(
        '#!/bin/sh\nTEST_BUNDLED_PYTHON=1 exec "$TEST_PYTHON" "$@"\n', encoding="utf-8"
    )
    python.chmod(0o755)
    wheels = green / "wheels" / "linux-amd64"
    wheels.mkdir(parents=True)
    for name in [*(f"cached-{index}.whl" for index in range(10)), "uv-0.12.22-test.whl"]:
        (wheels / name).touch()
    site_packages, _ = _installation(tmp_path)
    _copy_document_runtime(site_packages)

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    installer = bin_dir / "uv"
    # Keep Python discovery real; only replace downloads and dependency installation.
    installer.write_text(
        """#!/bin/sh
exec "$TEST_PYTHON" - "$@" <<'PY'
import os
from pathlib import Path
import shutil
import sys
args = sys.argv[1:]
assert os.environ.get("UV_OFFLINE") == "1"
if args[0] == "build":
    output = Path(args[args.index("--out-dir") + 1])
    output.mkdir(parents=True, exist_ok=True)
    (output / "octop-1.0.3b3-py3-none-any.whl").touch()
elif args[0] == "export":
    Path(args[args.index("-o") + 1]).touch()
elif args[:2] == ["pip", "install"]:
    target = Path(args[args.index("--target") + 1])
    shutil.copytree(os.environ["TEST_PACKAGES"], target, dirs_exist_ok=True)
elif args[0] == "run":
    os.execv(os.environ["REAL_UV"], [os.environ["REAL_UV"], *args])
else:
    raise SystemExit("Unexpected uv command: " + str(args))
PY
""",
        encoding="utf-8",
    )
    installer.chmod(0o755)
    env = dict(os.environ)
    for key in ("VIRTUAL_ENV", "CONDA_PREFIX"):
        env.pop(key, None)
    env.update(
        PATH=f"{bin_dir}{os.pathsep}{env.get('PATH', '')}",
        TEST_PYTHON=sys.executable,
        TEST_PACKAGES=str(site_packages),
        REAL_UV=uv,
        GREEN_ROOT=str(green),
        GREEN_HOST_PLAT="linux-amd64",
        OCTOP_GREEN_OFFLINE="1",
        UV_CACHE_DIR=str(tmp_path / "uv-cache"),
        UV_PYTHON=sys.executable,
        UV_PYTHON_INSTALL_DIR=str(tmp_path / "no-managed-python"),
        UV_PYTHON_PREFERENCE="only-managed",
        UV_PYTHON_DOWNLOADS="never",
    )

    result = subprocess.run(
        ["bash", str(portable / "package.sh"), "linux-amd64"],
        cwd=checkout,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    archive = green / "release" / "Octop-portable-linux-amd64-1.0.3b3.zip"
    with zipfile.ZipFile(archive) as packed:
        assert packed.read("Octop-linux-amd64/ocr/fixture-marker.txt") == b"bundled-python"
        assert packed.read("Octop-linux-amd64/PORTABLE-REVISION.txt") == b"5\n"
        for worker in ("pptx", "browser", "docx"):
            assert (
                packed.read(f"Octop-linux-amd64/{worker}/runner.py")
                == (repo / "desktop" / worker / "runner.py").read_bytes()
            )
        for name in ("runner.py", "NotoSansSC-Regular.ttf", "OFL.txt"):
            assert (
                packed.read(f"Octop-linux-amd64/pdf/{name}")
                == (repo / "desktop/pdf" / name).read_bytes()
            )
        assert not any("/powerpoint/" in name for name in packed.namelist())
        assert packed.read(f"Octop-linux-amd64/packages/{DIST_INFO}/licenses/LICENSE") == (
            b"MIT license must remain\n"
        )
        packed.extractall(tmp_path / "extracted release")
    root = tmp_path / "extracted release/Octop-linux-amd64"
    packaged_python = root / "runtime/bin/python3"
    packaged_python.chmod(0o755)
    monkeypatch.setenv("TEST_PYTHON", sys.executable)
    spec = importlib.util.spec_from_file_location(
        "verify_docx_smoke", repo / "desktop/portable/verify_imports.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module._verify_docx_worker(packaged_python, root)
    assert module._verify_docx_worker(packaged_python, root, xlsx=True)
    (root / "docx/runner.py").unlink()
    assert not module._verify_docx_worker(packaged_python, root)


@pytest.mark.skipif(os.name != "posix", reason="POSIX packaging fixture")
@pytest.mark.parametrize(
    ("worker", "runner", "alias", "missing"),
    [
        *(
            (worker, runner, alias, None)
            for worker in ("pptx", "browser")
            for runner, alias in (
                (None, None),
                (b"stale runner", None),
                (b"current runner", None),
                (b"current runner", "stale-root/pptx/runner.py"),
                (b"current runner", "Octop-linux-amd64/pptx/./runner.py"),
                (b"current runner", "Octop-linux-amd64/pptx/runner.py. "),
            )
        ),
        *(
            ("browser", b"current runner", None, missing)
            for missing in (
                "docx/runner.py",
                "pdf/runner.py",
                "pdf/NotoSansSC-Regular.ttf",
                "pdf/OFL.txt",
                "packages/reportlab/__init__.py",
                "packages/pypdf/__init__.py",
                "packages/PIL/__init__.py",
                "packages/charset_normalizer/__init__.py",
                "PORTABLE-REVISION.txt",
            )
        ),
    ],
)
def test_desktop_release_validates_the_reused_portable_archive(
    tmp_path: Path, worker: str, runner: bytes | None, alias: str | None, missing: str | None
) -> None:
    repo = SCRIPT.parent.parent
    desktop = tmp_path / "desktop"
    portable = desktop / "portable"
    portable.mkdir(parents=True)
    for name in ("_common.sh", "verify_imports.py"):
        shutil.copyfile(repo / "desktop" / "portable" / name, portable / name)
    shutil.copytree(repo / "desktop/portable/templates", portable / "templates")
    shutil.copyfile(repo / "desktop" / "package-release.sh", desktop / "package-release.sh")
    (tmp_path / "pyproject.toml").write_text('version = "1.0.3b3"\n', encoding="utf-8")
    (portable / "requirements-linux-amd64.txt").write_text(
        "reportlab==4.4.9\npypdf==6.0\npillow==13.0\ncharset-normalizer==3.0\n"
        f"python-docx=={distribution('python-docx').version}\n"
        f"openpyxl=={distribution('openpyxl').version}\n"
    )

    shutil.copytree(repo / "desktop" / "pdf", desktop / "pdf")
    # This packaging fixture checks invocation; the real worker has a separate roundtrip test.
    (desktop / "pdf/runner.py").write_text(
        "import base64,json,sys\n"
        'payload = {"document": base64.b64encode(b"%PDF-fixture").decode()} '
        'if sys.argv[1] == "create" else {"text": "便携 PDF 中文测试"}\n'
        "print(json.dumps(payload))\n"
    )
    current_runner = b"current runner"
    staging = portable / "release/Octop-linux-amd64"
    for name in ("pptx", "browser"):
        (desktop / name).mkdir()
        (desktop / name / "runner.py").write_bytes(current_runner)
        (staging / name).mkdir(parents=True)
        (staging / name / "runner.py").write_bytes(current_runner)
    shutil.copytree(desktop / "pdf", staging / "pdf")
    shutil.copytree(repo / "desktop/docx", desktop / "docx")
    shutil.copytree(desktop / "docx", staging / "docx")
    (staging / "PORTABLE-REVISION.txt").write_text("5\n")
    for name in ("launch.py", "start.sh", "bin/octop", "bin/octop.cmd"):
        (staging / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(portable / "templates" / name, staging / name)
    (staging / "bin/octop").chmod(0o755)
    runtime = staging / "runtime/bin"
    runtime.mkdir(parents=True)
    (runtime / "python3").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
    (runtime / "python3").chmod(0o755)
    packages = staging / "packages"
    packages.mkdir()
    for name in ("fastapi", "langchain_core", "langchain_openai", "pptx", "octop_browser"):
        (packages / f"{name}.py").touch()
    if runner == current_runner and alias is None and missing is None:
        _copy_document_runtime(packages)
    else:
        (packages / "octop").mkdir()
        (packages / "octop/__init__.py").touch()
    for name, version in (
        ("reportlab", "4.4.9"),
        ("pypdf", "6.0"),
        ("PIL", "13.0"),
        ("charset_normalizer", "3.0"),
    ):
        (packages / name).mkdir()
        (packages / name / "__init__.py").touch()
        dist = "pillow" if name == "PIL" else name
        metadata = packages / f"{dist}-{version}.dist-info"
        metadata.mkdir()
        (metadata / "METADATA").write_text(f"Name: {name}\nVersion: {version}\n")
        modules = (
            ["_reader.py"]
            if name == "pypdf"
            else (
                [
                    "pdfbase/__init__.py",
                    "pdfbase/ttfonts.py",
                    "pdfgen/__init__.py",
                    "pdfgen/canvas.py",
                ]
                if name == "reportlab"
                else []
            )
        )
        for module in modules:
            file = packages / name / module
            file.parent.mkdir(parents=True, exist_ok=True)
            file.touch()
        paths = [
            f"{name}/__init__.py",
            *[f"{name}/{module}" for module in modules],
            f"{metadata.name}/METADATA",
            f"{metadata.name}/RECORD",
        ]
        (metadata / "RECORD").write_text("".join(f"{path},,\n" for path in paths))
    (packages / "cryptography").mkdir()
    (packages / "cryptography/__init__.py").touch()
    (packages / "cryptography/fernet.py").touch()

    with zipfile.ZipFile(
        portable / "release/Octop-portable-linux-amd64-1.0.3b3.zip", "w"
    ) as archive:
        archive.writestr("Octop-linux-amd64/VERSION.txt", "octop_version=1.0.3b3\n")
        if missing != "PORTABLE-REVISION.txt":
            archive.write(
                staging / "PORTABLE-REVISION.txt", "Octop-linux-amd64/PORTABLE-REVISION.txt"
            )
        for name in ("launch.py", "start.sh", "bin/octop", "bin/octop.cmd"):
            archive.write(staging / name, f"Octop-linux-amd64/{name}")
        archive.write(runtime / "python3", "Octop-linux-amd64/runtime/bin/python3")
        if missing != "docx/runner.py":
            archive.write(staging / "docx/runner.py", "Octop-linux-amd64/docx/runner.py")
        for path in (staging / "pdf").iterdir():
            if missing != f"pdf/{path.name}":
                archive.write(path, f"Octop-linux-amd64/pdf/{path.name}")
        for path in packages.rglob("*"):
            if path.is_file() and missing != f"packages/{path.relative_to(packages).as_posix()}":
                archive.write(
                    path, f"Octop-linux-amd64/packages/{path.relative_to(packages).as_posix()}"
                )
        for name in ("pptx", "browser"):
            data = runner if name == worker else current_runner
            if data is not None:
                entry = zipfile.ZipInfo.from_file(
                    staging / name / "runner.py", f"Octop-linux-amd64/{name}/runner.py"
                )
                archive.writestr(entry, data)
        if alias is not None:
            archive.writestr(alias.replace("/pptx/", f"/{worker}/"), b"stale runner")

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    artifact = "release/Colink-desktop-linux-amd64-1.0.3b3.deb"
    for name, body in (
        ("make", "exit 0"),
        (
            "npm",
            'case "$*" in\n'
            "ci) exit 0 ;;\n"
            '"run package -- --linux --x64") '
            f"mkdir -p release; printf '%s' fixture > {artifact} ;;\n"
            "*) exit 2 ;;\n"
            "esac",
        ),
    ):
        executable = bin_dir / name
        executable.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
        executable.chmod(0o755)
    (desktop / "src").mkdir()
    result = subprocess.run(
        ["bash", str(desktop / "package-release.sh"), "linux-amd64", "--reuse-portable"],
        cwd=tmp_path,
        env={
            **os.environ,
            "GREEN_HOST_PLAT": "linux-amd64",
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
        },
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )

    if runner == current_runner and alias is None and missing is None:
        assert result.returncode == 0, result.stdout + result.stderr
        assert (desktop / "src" / artifact).is_file()
    else:
        assert result.returncode != 0, result.stdout + result.stderr
        assert "Rebuild the portable package without --reuse-portable." in result.stderr
        assert not (desktop / "src" / artifact).exists()


@pytest.fixture
def portable_integrity_fixture(tmp_path):
    repo = SCRIPT.parent.parent
    spec = importlib.util.spec_from_file_location(
        "verify_portable_test", repo / "desktop/portable/verify_imports.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    root = tmp_path / "Octop-test"
    for relative, data in {
        "runtime/bin/python3": b"python runtime",
        "packages/octop/__init__.py": b"core dependency",
        **{
            name: (repo / "desktop/portable/templates" / name).read_bytes()
            for name in ("launch.py", "start.sh", "bin/octop", "bin/octop.cmd")
        },
        "PORTABLE-REVISION.txt": b"5\n",
        "browser/runner.py": (repo / "desktop/browser/runner.py").read_bytes(),
        "docx/runner.py": (repo / "desktop/docx/runner.py").read_bytes(),
        "pptx/runner.py": (repo / "desktop/pptx/runner.py").read_bytes(),
        "pdf/runner.py": (repo / "desktop/pdf/runner.py").read_bytes(),
        "pdf/OFL.txt": (repo / "desktop/pdf/OFL.txt").read_bytes(),
        "pdf/NotoSansSC-Regular.ttf": (repo / "desktop/pdf/NotoSansSC-Regular.ttf").read_bytes(),
    }.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    for dist in ("pypdf", "reportlab", "pillow", "charset_normalizer"):
        metadata = root / f"packages/{dist}-1.dist-info"
        metadata.mkdir()
        (metadata / "RECORD").write_text(f"{dist}-1.dist-info/RECORD,,\n")
    (root / "runtime/bin/python3").chmod(0o755)
    (root / "bin/octop").chmod(0o755)
    return module, root, tmp_path / "bundle.zip"


def write_integrity_archive(root, archive, omit=None, extra=None):
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as result:
        for path in root.rglob("*"):
            relative = path.relative_to(root).as_posix()
            if relative == omit:
                continue
            name = f"{root.name}/{relative}"
            if path.is_symlink():
                info = zipfile.ZipInfo(name)
                info.create_system = 3
                info.external_attr = 0o120777 << 16
                result.writestr(info, os.readlink(path))
            elif path.is_file():
                result.write(path, name)
            elif path.is_dir():
                result.write(path, name + "/")
        if extra:
            result.writestr(*extra)


def test_reused_archive_accepts_current_browser_and_pdf_resources(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    write_integrity_archive(root, archive)
    assert module._has_current_resources(archive, root.name, root / "packages")


@pytest.mark.parametrize(("platform", "accepted"), [("linux-arm64", True), ("darwin-arm64", False)])
def test_reused_archive_distinguishes_case_for_linux_only(
    portable_integrity_fixture, platform, accepted
):
    module, root, archive = portable_integrity_fixture
    target = root.with_name(f"Octop-{platform}")
    root.rename(target)
    write_integrity_archive(target, archive)
    with zipfile.ZipFile(archive, "a") as result:
        for name in ("Q", "q"):
            result.writestr(f"{target.name}/share/terminfo/{name}/", b"")
    assert module._has_current_resources(archive, target.name, target / "packages") is accepted


def test_reused_archive_rejects_matching_stale_launcher(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    (root / "launch.py").write_text("# stale launcher\n", encoding="utf-8")
    write_integrity_archive(root, archive)
    assert not module._has_current_resources(archive, root.name, root / "packages")


@pytest.mark.parametrize(
    "omitted",
    [
        "runtime/bin/python3",
        "launch.py",
        "bin/octop",
        "bin/octop.cmd",
        "packages/octop/__init__.py",
        "browser/runner.py",
    ],
)
def test_reused_archive_requires_runtime_launcher_and_core_files(
    portable_integrity_fixture, omitted
):
    module, root, archive = portable_integrity_fixture
    write_integrity_archive(root, archive, omit=omitted)
    assert not module._has_current_resources(archive, root.name, root / "packages")


@pytest.mark.parametrize(
    "name", ["runtime/bin/python3. ", "packages/../launch.py", "packages/octop/../../escape"]
)
def test_reused_archive_rejects_aliases_and_traversal(portable_integrity_fixture, name):
    module, root, archive = portable_integrity_fixture
    write_integrity_archive(root, archive, extra=(f"{root.name}/{name}", b"bad"))
    assert not module._has_current_resources(archive, root.name, root / "packages")


@pytest.mark.skipif(os.name != "posix", reason="POSIX symlink fixture")
def test_reused_archive_checks_safe_links(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    (root / "runtime/bin/python").symlink_to("python3")
    write_integrity_archive(root, archive)
    assert module._has_current_resources(archive, root.name, root / "packages")
    (root / "runtime/bin/python").unlink()
    (root / "runtime/bin/python").symlink_to("../../../outside")
    write_integrity_archive(root, archive)
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_accepts_only_matching_staging(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    write_integrity_archive(root, archive)
    assert module._has_current_resources(archive, root.name, root / "packages")
    (root / "packages/octop/__init__.py").write_text("changed")
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_pdf_smoke_executes_real_worker_with_chinese(tmp_path):
    repo = SCRIPT.parent.parent
    spec = importlib.util.spec_from_file_location(
        "verify_pdf_smoke", repo / "desktop/portable/verify_imports.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    shutil.copytree(repo / "desktop/pdf", tmp_path / "pdf")
    python = Path(os.environ.get("PDF_TEST_PYTHON", sys.executable))
    assert module._verify_pdf_worker(python, tmp_path)
    (tmp_path / "pdf/NotoSansSC-Regular.ttf").unlink()
    assert not module._verify_pdf_worker(python, tmp_path)


@pytest.mark.skipif(os.name != "posix", reason="POSIX symlink fixture")
def test_reused_archive_rejects_windows_absolute_link(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    (root / "runtime/bin/python").symlink_to("C:/outside")
    write_integrity_archive(root, archive)
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_rejects_extra_file_and_wrong_mode(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    write_integrity_archive(root, archive, extra=(f"{root.name}/packages/injected.py", b"bad"))
    assert not module._has_current_resources(archive, root.name, root / "packages")
    write_integrity_archive(root, archive)
    (root / "runtime/bin/python3").chmod(0o644)
    if os.name == "posix":
        assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_allows_post_build_bytecode_cache(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    write_integrity_archive(root, archive)
    cache = root / "packages/octop/__pycache__"
    cache.mkdir()
    (cache / "__init__.cpython-312.pyc").write_bytes(b"local cache")
    assert module._has_current_resources(archive, root.name, root / "packages")


@pytest.mark.skipif(os.name != "posix", reason="POSIX symlink fixture")
def test_reused_archive_requires_directory_symlink(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    (root / "runtime/python-links").symlink_to("bin", target_is_directory=True)
    write_integrity_archive(root, archive, omit="runtime/python-links")
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_accepts_windows_zip_without_posix_modes(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as result:
        for path in root.rglob("*"):
            name = f"{root.name}/{path.relative_to(root).as_posix()}"
            if path.is_dir():
                name += "/"
            info = zipfile.ZipInfo(name)
            info.create_system = 0
            result.writestr(info, path.read_bytes() if path.is_file() else b"")
    assert module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_requires_noncache_bytecode(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    (root / "packages/octop/plugin.pyc").write_bytes(b"bytecode")
    write_integrity_archive(root, archive, omit="packages/octop/plugin.pyc")
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_requires_empty_directory(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    (root / "packages/octop/empty_required").mkdir()
    write_integrity_archive(root, archive, omit="packages/octop/empty_required")
    assert not module._has_current_resources(archive, root.name, root / "packages")


@pytest.mark.parametrize("missing", ["ocr/runner.py", "ocr/models/model.onnx"])
def test_reused_archive_requires_shipped_ocr(portable_integrity_fixture, missing):
    module, root, archive = portable_integrity_fixture
    (root / "ocr/models").mkdir(parents=True)
    (root / "ocr/runner.py").write_bytes(b"worker")
    (root / "ocr/models/model.onnx").write_bytes(b"model")
    write_integrity_archive(root, archive, omit=missing)
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_rejects_unsafe_outside_scope_link(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    info = zipfile.ZipInfo(f"{root.name}/other/link")
    info.create_system = 3
    info.external_attr = 0o120777 << 16
    write_integrity_archive(root, archive, extra=(info, "/tmp/outside"))
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_rejects_unsupported_outside_scope_type(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    info = zipfile.ZipInfo(f"{root.name}/other/pipe")
    info.create_system = 3
    info.external_attr = 0o010644 << 16
    write_integrity_archive(root, archive, extra=(info, b""))
    assert not module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_accepts_implicit_parent_directory(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    write_integrity_archive(root, archive, omit="packages/octop")
    assert module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_accepts_safe_outside_scope_link(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    info = zipfile.ZipInfo(f"{root.name}/other/link")
    info.create_system = 3
    info.external_attr = 0o120777 << 16
    write_integrity_archive(root, archive, extra=(info, "missing"))
    assert module._has_current_resources(archive, root.name, root / "packages")


def test_reused_archive_rejects_outside_scope_link_cycle(portable_integrity_fixture):
    module, root, archive = portable_integrity_fixture
    info = zipfile.ZipInfo(f"{root.name}/other/link")
    info.create_system = 3
    info.external_attr = 0o120777 << 16
    write_integrity_archive(root, archive, extra=(info, "link"))
    assert not module._has_current_resources(archive, root.name, root / "packages")
