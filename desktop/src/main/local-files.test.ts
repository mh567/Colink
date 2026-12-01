import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, promises as fs, writeFileSync } from "node:fs";
import {
  access,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  documentCodec,
  documentRuntime,
  publishDocument,
  recognizePdf,
} from "./local-document.js";
import { LocalFiles, type ArtifactPublisher } from "./local-files.js";

const session = {
  accessToken: "test-token",
  agentId: "expert",
  conversationId: "draft:test",
  locale: "zh" as const,
};

const publishFixture: ArtifactPublisher = async (
  output,
  bytes,
  _signal,
  authorize,
) => {
  await authorize(() => {
    const parent = lstatSync(dirname(output.path), { bigint: true });
    if (parent.dev !== output.parent.dev || parent.ino !== output.parent.ino)
      throw new Error("LOCAL_SCOPE_UNSAFE_PATH");
    writeFileSync(output.path, bytes, { flag: "wx" });
  });
  return lstatSync(output.path, { bigint: true });
};

test("selected Chinese text is used once without changing or uploading its original", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "colink-files-")));
  try {
    const file = join(dir, "会议纪要.txt");
    await writeFile(file, "下周三提交报告。");
    const local = new LocalFiles(async () => 7);
    const scopes = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    assert.equal(scopes[0]?.name, "会议纪要.txt");
    const result = await local.consume({
      ...session,
      ids: scopes.map((s) => s.id),
    });
    assert.equal(result.text, "下周三提交报告。");
    assert.equal(result.sources[0]?.path, file);
    assert.equal(await readFile(file, "utf8"), "下周三提交报告。");
    await assert.rejects(
      local.consume({ ...session, ids: scopes.map((s) => s.id) }),
      /LOCAL_SCOPE_REVOKED/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DOCX generation only writes a new file at the picked destination", async () => {
  await fixture(async (file, dir) => {
    const other = join(dir, "其他资料.txt");
    const output = join(dir, "会议汇总.docx");
    await writeFile(other, "第二条会议决定");
    const local = new LocalFiles(async () => 7);
    const scopes = await local.select(
      { ...session, kind: "files" },
      async () => [file, other],
    );
    const request = {
      ...session,
      ids: scopes.map(({ id }) => id),
      instruction: "整理纪要",
    };
    const document = Buffer.from("test document bytes");
    const generate = async (text: string) => {
      assert.match(text, /仅在本机选择的文本/);
      assert.match(text, /第二条会议决定/);
      assert.ok(!text.includes(dir));
      assert.ok(!text.includes("资料.txt"));
      return document;
    };
    const result = await local.createArtifact(
      request,
      async () => output,
      generate,
      publishFixture,
    );
    assert.equal(result?.name, "会议汇总.docx");
    assert.deepEqual(await readFile(output), document);
    assert.equal(await readFile(file, "utf8"), "仅在本机选择的文本");
    assert.equal(await readFile(other, "utf8"), "第二条会议决定");
    let opened = "";
    await local.openArtifact({ ...session, id: result!.id }, async (path) => {
      opened = path;
      return "";
    });
    assert.equal(opened, output);
    await assert.rejects(
      local.createArtifact(
        request,
        async () => join(dir, "另外.docx"),
        generate,
        publishFixture,
      ),
      /LOCAL_SCOPE_REVOKED/,
    );
    const [newScope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    await assert.rejects(
      local.createArtifact(
        { ...request, ids: [newScope!.id] },
        async () => output,
        generate,
        publishFixture,
      ),
      /LOCAL_DOCX_EXISTS/,
    );
    assert.deepEqual(await readFile(output), document);
  });
});

test("XLSX generation rejects unselected and damaged sources without publishing", async () => {
  await fixture(async (_file, dir) => {
    const source = join(dir, "损坏台账.xlsx");
    const outside = join(dir, "未选择.xlsx");
    const output = join(dir, "采购汇总.xlsx");
    await writeFile(source, "damaged workbook");
    await writeFile(outside, "not authorized");
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [source],
    );
    const request = { ...session, instruction: "整理并核对金额" };
    const pick = async () => output;
    const generate = async () =>
      assert.fail("damaged input must not reach the model");
    const decode = async (bytes: Buffer) => {
      assert.equal(bytes.toString(), "damaged workbook");
      throw new Error("LOCAL_XLSX_INVALID_FILE");
    };

    await assert.rejects(
      local.createArtifact(
        { ...request, ids: [outside] },
        pick,
        generate,
        publishFixture,
        decode,
        "xlsx",
      ),
      /LOCAL_SCOPE_REVOKED/,
    );
    await assert.rejects(
      local.createArtifact(
        { ...request, ids: [scope!.id] },
        pick,
        generate,
        publishFixture,
        decode,
        "xlsx",
      ),
      /LOCAL_XLSX_INVALID_FILE/,
    );
    await assert.rejects(readFile(output), { code: "ENOENT" });
    assert.equal(await readFile(source, "utf8"), "damaged workbook");
    assert.equal(await readFile(outside, "utf8"), "not authorized");
  });
});

test("XLSX uses selected workbook names without exposing their paths", async () => {
  await fixture(async (_file, dir) => {
    const paths = [join(dir, "一月.xlsx"), join(dir, "二月.xlsx")];
    await Promise.all(
      paths.map((path, index) => writeFile(path, String(index + 1))),
    );
    const local = new LocalFiles(async () => 7);
    const scopes = await local.select(
      { ...session, kind: "files" },
      async () => paths,
    );
    assert.deepEqual(
      scopes.map(({ actions }) => actions),
      [["xlsx"], ["xlsx"]],
    );
    const workbook = (amount: number) => ({
      sheets: [{ name: "台账", rows: [[amount]] }],
    });
    const artifact = await local.createArtifact(
      { ...session, ids: scopes.map(({ id }) => id), instruction: "汇总二月" },
      async () => join(dir, "汇总.xlsx"),
      async (text) => {
        assert.deepEqual(JSON.parse(text), [
          { name: "一月.xlsx", workbook: workbook(1) },
          { name: "二月.xlsx", workbook: workbook(2) },
        ]);
        return Buffer.from("new workbook");
      },
      publishFixture,
      async (bytes) => JSON.stringify(workbook(Number(bytes.toString()))),
      "xlsx",
    );
    assert.equal(artifact?.name, "汇总.xlsx");
    assert.equal(await readFile(paths[0]!, "utf8"), "1");
    assert.equal(await readFile(paths[1]!, "utf8"), "2");
  });
});

test("PPTX uses mixed selected documents and opens only the chosen output", async () => {
  await fixture(async (textFile, dir) => {
    const pptx = join(dir, "项目进展.pptx");
    const docx = join(dir, "会议决定.docx");
    const output = join(dir, "项目汇报.pptx");
    await writeFile(pptx, "已完成十二项");
    await writeFile(docx, "下周验收");
    const local = new LocalFiles(async () => 7);
    const select = () =>
      local.select({ ...session, kind: "files" }, async () => [
        pptx,
        docx,
        textFile,
      ]);
    const scopes = await select();
    assert.deepEqual(
      scopes.map(({ actions }) => actions),
      [["pptx"], ["docx", "pptx"], ["ask", "docx", "pptx"]],
    );
    const request = {
      ...session,
      ids: scopes.map(({ id }) => id),
      instruction: "整理进展",
    };
    const artifact = await local.createArtifact(
      request,
      async () => output,
      async (text) => {
        assert.deepEqual(JSON.parse(text), [
          { name: "项目进展.pptx", text: "已完成十二项" },
          { name: "会议决定.docx", text: "下周验收" },
          { name: "资料.txt", text: "仅在本机选择的文本" },
        ]);
        return Buffer.from("editable slides");
      },
      publishFixture,
      async (bytes, _, format) => {
        assert.equal(format, bytes.toString() === "下周验收" ? "docx" : "pptx");
        return bytes.toString();
      },
      "pptx",
    );
    assert.equal(artifact?.name, "项目汇报.pptx");
    await local.openArtifact({ ...session, id: artifact!.id }, async (path) => {
      assert.equal(path, output);
      return "";
    });
    assert.equal(await readFile(pptx, "utf8"), "已完成十二项");
    assert.equal(await readFile(docx, "utf8"), "下周验收");
    const fresh = await select();
    await assert.rejects(
      local.createArtifact(
        { ...request, ids: fresh.map(({ id }) => id) },
        async () => output,
        async () => assert.fail("an existing output must not reach the model"),
        publishFixture,
        undefined,
        "pptx",
      ),
      /LOCAL_PPTX_EXISTS/,
    );
    assert.equal(await readFile(output, "utf8"), "editable slides");
    const blank = join(dir, "空白.txt");
    await writeFile(blank, "  \n ");
    const [blankScope] = await local.select(
      { ...session, kind: "files" },
      async () => [blank],
    );
    await assert.rejects(
      local.createArtifact(
        { ...request, ids: [blankScope!.id] },
        async () => join(dir, "空白汇报.pptx"),
        async () => assert.fail("blank material must not reach the model"),
        publishFixture,
        async () => assert.fail("plain text does not need a decoder"),
        "pptx",
      ),
      /LOCAL_SCOPE_EMPTY/,
    );
  });
});

test("PPTX rejects malformed CSV before contacting the model or saving", async () => {
  await fixture(async (_textFile, dir) => {
    const name = "验收.csv";
    const input = join(dir, name);
    const output = join(dir, "验收汇报.pptx");
    const local = new LocalFiles(async () => 7);
    for (const content of [
      '项目,数量\n"验收,12',
      '项目,"数量"备注',
      '验"收,12',
    ]) {
      await writeFile(input, content);
      const [scope] = await local.select(
        { ...session, kind: "files" },
        async () => [input],
      );
      await assert.rejects(
        local.createArtifact(
          { ...session, ids: [scope!.id], instruction: "整理验收" },
          async () => output,
          async () => assert.fail("malformed CSV must not reach the model"),
          publishFixture,
          undefined,
          "pptx",
        ),
        { message: "LOCAL_PPTX_INVALID_CSV", fileName: name },
      );
      assert.equal(await readFile(input, "utf8"), content);
      await assert.rejects(access(output), { code: "ENOENT" });
    }
  });
});

test("PPTX reads valid CSV without changing quotes, multiline cells or rows", async () => {
  await fixture(async (_textFile, dir) => {
    const name = "验收.csv";
    const input = join(dir, name);
    const content =
      '项目,备注,\r\n"现场,验收","原话：""通过""\n复核",\r\n普通行,,\n';
    await writeFile(input, content);
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [input],
    );
    const artifact = await local.createArtifact(
      { ...session, ids: [scope!.id], instruction: "整理验收" },
      async () => join(dir, "验收汇报.pptx"),
      async (text) => {
        assert.deepEqual(JSON.parse(text), [{ name, text: content }]);
        return Buffer.from("editable slides");
      },
      publishFixture,
      undefined,
      "pptx",
    );
    assert.equal(artifact?.name, "验收汇报.pptx");
  });
});

async function testPortableRoot(t: TestContext) {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const portable =
    process.env.COLINK_TEST_PORTABLE ??
    join(__dirname, "../../../portable/release", `Octop-${platform}-${arch}`);
  try {
    await access(portable);
  } catch (error) {
    if (process.env.COLINK_TEST_PORTABLE) throw error;
    t.skip("requires a built portable runtime or COLINK_TEST_PORTABLE");
    return;
  }
  return portable;
}

test("a selected PDF offers local scan recognition without making it chat input", async () =>
  fixture(async (_file, dir) => {
    const path = join(dir, "扫描件.pdf");
    await writeFile(path, "%PDF-1.7\n");
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [path],
    );
    assert.ok(scope?.actions?.includes("ocr"));
    await assert.rejects(
      local.consume({ ...session, ids: [scope.id] }),
      /LOCAL_SCOPE_UNSUPPORTED_FILE/,
    );
  }));

test("OCR rejects multiple files and directories before asking where to save", async () =>
  fixture(async (_file, dir) => {
    const sources = [join(dir, "first.pdf"), join(dir, "second.pdf")];
    await Promise.all(sources.map((path) => writeFile(path, "%PDF-1.7\n")));
    const local = new LocalFiles(async () => 7);
    for (const kind of ["files", "directory"] as const) {
      const scopes = await local.select({ ...session, kind }, async () =>
        kind === "files" ? sources : [dir],
      );
      await assert.rejects(
        recognizePdf(
          local,
          dir,
          {
            ...session,
            ids: scopes.map(({ id }) => id),
          },
          async () => assert.fail("unexpected save dialog"),
        ),
        /LOCAL_SCOPE_UNSUPPORTED_FILE/,
      );
    }
  }));

test(
  "portable OCR uses a minimal environment, handles a missing model and stops on cancellation",
  { timeout: 30_000 },
  async (t) => {
    const portable = await testPortableRoot(t);
    if (!portable) return;
    if (
      !["darwin-arm64", "linux-arm64", "linux-x64", "win32-x64"].includes(
        `${process.platform}-${process.arch}`,
      )
    ) {
      t.skip("portable OCR is not shipped for this platform");
      return;
    }
    await fixture(async (_file, dir) => {
      const root = join(dir, "portable");
      const ocr = join(root, "ocr");
      const models = join(ocr, "models");
      const runner = join(ocr, "runner.py");
      await mkdir(models, { recursive: true });
      await mkdir(join(root, "docx"));
      await mkdir(join(root, "packages"));
      await cp(join(portable, "runtime"), join(root, "runtime"), {
        recursive: true,
        verbatimSymlinks: true,
      });
      await copyFile(join(portable, "launch.py"), join(root, "launch.py"));
      await copyFile(
        join(portable, "docx", "runner.py"),
        join(root, "docx", "runner.py"),
      );
      await copyFile(join(portable, "ocr", "runner.py"), runner);
      for (const name of [
        "PP-OCRv6_det_small.onnx",
        "ch_ppocr_mobile_v2.0_cls_mobile.onnx",
      ]) {
        await copyFile(
          join(portable, "ocr", "models", name),
          join(models, name),
        );
      }

      const source = join(dir, "scan.pdf");
      const output = join(dir, "recognized.txt");
      await copyFile(
        join(__dirname, "../../../../tests/fixtures/ocr/scanned.pdf"),
        source,
      );
      const local = new LocalFiles(async () => 7);
      const recognize = async () => {
        const [scope] = await local.select(
          { ...session, kind: "files" },
          async () => [source],
        );
        return recognizePdf(
          local,
          root,
          { ...session, ids: [scope!.id] },
          async () => output,
        );
      };
      await assert.rejects(recognize(), /LOCAL_OCR_RUNTIME_MISSING/);
      await assert.rejects(access(output), { code: "ENOENT" });

      const parentOnly = "COLINK_TEST_OCR_PARENT_ONLY";
      const previous = process.env[parentOnly];
      process.env[parentOnly] = "test";
      t.after(() => {
        if (previous === undefined) delete process.env[parentOnly];
        else process.env[parentOnly] = previous;
      });
      // A controlled worker lets the test cancel while recognition is active.
      await writeFile(
        runner,
        `
import json, os, sys, time
from pathlib import Path
sys.stdin.buffer.read()
if os.getenv("${parentOnly}") is not None or os.getenv("PYTHONUTF8") != "1":
    print(json.dumps({"error": "unexpected environment"}))
    sys.exit(1)
Path("recognition-started").touch()
time.sleep(15)
print(json.dumps({"text": "recognized text"}))
`,
      );
      const pending = recognize();
      const started = (async () => {
        for (let attempt = 0; attempt < 100; attempt++) {
          try {
            await access(join(root, "recognition-started"));
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          await delay(25);
        }
        return false;
      })();
      try {
        assert.equal(
          await Promise.race([started, pending.then(() => false)]),
          true,
        );
        local.clearScopes();
        assert.equal(await pending, null);
        await assert.rejects(access(output), { code: "ENOENT" });
      } finally {
        local.clearScopes();
        await Promise.allSettled([started, pending]);
      }
    });
  },
);

test("portable OCR saves both pages of the scan as a conversation artifact", async (t) => {
  const portable = await testPortableRoot(t);
  if (!portable) return;
  if (
    !["darwin-arm64", "linux-arm64", "linux-x64", "win32-x64"].includes(
      `${process.platform}-${process.arch}`,
    )
  ) {
    t.skip("portable OCR is not shipped for this platform");
    return;
  }
  const original = await readFile(
    join(__dirname, "../../../../tests/fixtures/ocr/scanned.pdf"),
  );
  const runtime = await documentRuntime(portable, "ocr");
  const emptyPdf = (encrypted: boolean) =>
    execFileSync(runtime.executable, ["-I", "-B", "-c", `
import io, sys
sys.path.insert(0, "packages")
from pypdf import PdfWriter
pdf = PdfWriter()
pdf.add_blank_page(width=300, height=300)
if sys.argv[1] == "encrypted":
    pdf.encrypt("test-password")
buffer = io.BytesIO()
pdf.write(buffer)
sys.stdout.buffer.write(buffer.getvalue())
`, encrypted ? "encrypted" : "blank"], {
      cwd: runtime.cwd,
      timeout: 15_000,
      windowsHide: true,
    });
  await fixture(async (_file, dir) => {
    const source = join(dir, "扫描件.pdf");
    const output = join(dir, "识别结果.txt");
    await writeFile(source, original);
    const local = new LocalFiles(async () => 7);
    const select = async (path = source) => {
      const [scope] = await local.select(
        { ...session, kind: "files" },
        async () => [path],
      );
      return { ...session, ids: [scope!.id] };
    };
    const run = async (path = source) =>
      recognizePdf(local, portable, await select(path), async () => output);

    const damaged = join(dir, "损坏.pdf");
    await writeFile(damaged, "%PDF-1.7\ntruncated");
    await assert.rejects(run(damaged), /LOCAL_OCR_INVALID_FILE/);
    const encrypted = join(dir, "加密.pdf");
    await writeFile(encrypted, emptyPdf(true));
    await assert.rejects(run(encrypted), /LOCAL_OCR_ENCRYPTED_FILE/);
    const blank = join(dir, "空白.pdf");
    await writeFile(blank, emptyPdf(false));
    await assert.rejects(run(blank), /LOCAL_OCR_NO_TEXT/);
    let promptedForSave = false;
    await assert.rejects(
      recognizePdf(local, dir, await select(), async () => {
        promptedForSave = true;
        return output;
      }),
      /LOCAL_OCR_RUNTIME_MISSING/,
    );
    assert.equal(promptedForSave, false);
    await assert.rejects(readFile(output), { code: "ENOENT" });

    const artifact = await run();
    assert.equal(artifact?.name, "识别结果.txt");
    const text = await readFile(output, "utf8");
    const pages = text.split(/^--- 第 [12] 页 ---\n/m);
    assert.match(text, /^--- 第 1 页 ---\n[\s\S]+\n--- 第 2 页 ---\n/);
    assert.equal(pages.length, 3);
    assert.match(pages[1]!, /^采购会议记录$/m);
    assert.match(pages[1]!, /^项目编号[:：]\s*CL2026$/m);
    assert.match(pages[1]!, /^预算金额[:：]\s*12500\s*元$/m);
    assert.match(pages[2]!, /^负责人[:：]\s*张三$/m);
    assert.match(pages[2]!, /^交付日期[:：]\s*2026年11月20日$/m);
    await local.openArtifact({ ...session, id: artifact!.id }, async (path) => {
      assert.equal(path, output);
      return "";
    });
    await assert.rejects(run(), /LOCAL_OCR_EXISTS/);
    assert.deepEqual(await readFile(source), original);
    assert.equal(await readFile(output, "utf8"), text);
  });
});

test("portable PPTX processing saves editable content and rejects slides with charts", async (t) => {
  const portable = await testPortableRoot(t);
  if (!portable) return;
  const runtime = await documentRuntime(portable, "pptx");
  const slide = { title: "验收进展", bullets: ["本周完成 12 项"] };
  const report = Buffer.from(JSON.stringify({ slides: [slide] }));
  const signal = new AbortController().signal;
  await assert.rejects(
    documentCodec(runtime, "write", Buffer.from('{"slides":[]}'), signal),
    /LOCAL_PPTX_INVALID_REPORT/,
  );
  const original = await documentCodec(runtime, "write", report, signal);
  const notes = await documentCodec(
    runtime,
    "write",
    Buffer.from("下周复核"),
    signal,
    "docx",
  );
  const chart = execFileSync(
    runtime.executable,
    [
      "-I",
      "-B",
      "-c",
      `
import sys
sys.path.insert(0, "packages")
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches
deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[5])
data = CategoryChartData()
data.categories = ["Q1"]
data.add_series("Accepted", [12])
slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(1), Inches(4), Inches(3), data)
deck.save(sys.stdout.buffer)
`,
    ],
    { cwd: runtime.cwd, timeout: 15_000, windowsHide: true },
  );

  await fixture(async (_file, dir) => {
    const source = join(dir, "原始进展.pptx");
    const notesFile = join(dir, "复核记录.docx");
    const withChart = join(dir, "原始图表.pptx");
    const output = join(dir, "验收汇报.pptx");
    await writeFile(source, original);
    await writeFile(notesFile, notes);
    await writeFile(withChart, chart);
    const local = new LocalFiles(async () => 7);
    const generate = async (input: string, signal: AbortSignal) => {
      assert.deepEqual(JSON.parse(input), [
        { name: "原始进展.pptx", text: "[Slide 1]\n验收进展\n本周完成 12 项" },
        { name: "复核记录.docx", text: "下周复核" },
      ]);
      return documentCodec(runtime, "write", report, signal);
    };
    const create = async (...paths: string[]) => {
      const scopes = await local.select(
        { ...session, kind: "files" },
        async () => paths,
      );
      return local.createArtifact(
        {
          ...session,
          ids: scopes.map(({ id }) => id),
          instruction: "整理验收进展",
        },
        async () => output,
        generate,
        (...args) => publishDocument(runtime, ...args),
        async (bytes, signal, format) =>
          (
            await documentCodec(runtime, "read", bytes, signal, format)
          ).toString(),
        "pptx",
      );
    };
    await assert.rejects(create(withChart), /LOCAL_PPTX_UNSUPPORTED_CHART/);
    await assert.rejects(readFile(output), { code: "ENOENT" });
    assert.equal((await create(source, notesFile))?.name, "验收汇报.pptx");
    const extracted = await documentCodec(
      runtime,
      "read",
      await readFile(output),
      signal,
    );
    assert.match(extracted.toString(), /验收进展\n本周完成 12 项/);
    assert.deepEqual(await readFile(source), original);
    assert.deepEqual(await readFile(notesFile), notes);
    assert.deepEqual(await readFile(withChart), chart);
    assert.deepEqual(
      (await readdir(dir)).sort(),
      [
        "原始图表.pptx",
        "原始进展.pptx",
        "复核记录.docx",
        "资料.txt",
        "验收汇报.pptx",
      ].sort(),
    );
  });
});

test("portable PDF processing reads and saves Chinese text within the selected scope", async (t) => {
  const portable = await testPortableRoot(t);
  if (!portable) return;
  const runtime = await documentRuntime(portable, "pdf");
  const runPython = (script: string, input?: Buffer) =>
    execFileSync(runtime.executable, ["-I", "-B", "-c", script], {
      cwd: runtime.cwd,
      input,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
  const original = runPython(`
import sys
sys.path.insert(0, "packages")
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen import canvas
pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
pdf = canvas.Canvas(sys.stdout.buffer, invariant=1)
pdf.setSubject("x" * 1024 * 1024)
pdf.setFont("STSong-Light", 11)
pdf.drawString(50, 700, "验收记录")
pdf.drawString(50, 680, "本周完成 12 项。")
pdf.save()
`);
  assert.ok(original.length > 1024 * 1024);
  const tooManyPages = runPython(`
import io, sys
sys.path.insert(0, "packages")
from pypdf import PdfWriter
pdf = PdfWriter()
for _ in range(21):
    pdf.add_blank_page(width=595, height=842)
output = io.BytesIO()
pdf.write(output)
sys.stdout.buffer.write(output.getvalue())
`);
  await fixture(async (_file, dir) => {
    const source = join(dir, "原始记录.pdf");
    const damaged = join(dir, "损坏记录.pdf");
    const oversized = join(dir, "超大资料.pdf");
    const long = join(dir, "超页资料.pdf");
    const output = join(dir, "验收摘要.pdf");
    const invalid = Buffer.from("%PDF-1.4\ntruncated");
    await writeFile(source, original);
    await writeFile(damaged, invalid);
    await writeFile(oversized, "");
    await truncate(oversized, 20 * 1024 * 1024 + 1);
    await writeFile(long, tooManyPages);
    const local = new LocalFiles(async () => 7);
    let modelCalls = 0;
    const create = (
      ids: string[],
      destination = output,
      beforeSave?: () => Promise<void>,
    ) =>
      local.createArtifact(
        { ...session, ids, instruction: "汇总验收数量" },
        async () => destination,
        async (text, taskSignal) => {
          modelCalls++;
          assert.equal(text, "验收记录\n本周完成 12 项。");
          await beforeSave?.();
          return documentCodec(
            runtime,
            "write",
            Buffer.from("验收摘要：12 项。"),
            taskSignal,
          );
        },
        (...args) => publishDocument(runtime, ...args),
        async (bytes, taskSignal, format) =>
          (
            await documentCodec(runtime, "read", bytes, taskSignal, format)
          ).toString(),
        "pdf",
      );
    const select = async (path: string) => {
      const scopes = await local.select({ ...session, kind: "files" }, async () => [
        path,
      ]);
      assert.deepEqual(scopes[0]?.actions, ["pdf", "ocr"]);
      return [scopes[0]!.id];
    };

    await assert.rejects(create(["unselected"]), /LOCAL_SCOPE_REVOKED/);
    await assert.rejects(create(await select(damaged)), /LOCAL_PDF_INVALID_FILE/);
    await assert.rejects(
      create(await select(oversized)),
      /LOCAL_PDF_SOURCE_LIMIT/,
    );
    await assert.rejects(create(await select(long)), /LOCAL_PDF_SOURCE_LIMIT/);
    await assert.rejects(create(await select(source), source), /LOCAL_PDF_EXISTS/);
    assert.equal(modelCalls, 0);
    await assert.rejects(readFile(output), { code: "ENOENT" });

    const ids = await select(source);
    const artifact = await create(ids);
    assert.equal(artifact?.name, "验收摘要.pdf");
    await local.openArtifact({ ...session, id: artifact!.id }, async (path) => {
      assert.equal(path, output);
      return "";
    });
    const saved = await readFile(output);
    assert.equal(
      runPython(
        `
import io, sys
sys.path.insert(0, "packages")
from pypdf import PdfReader
page, = PdfReader(io.BytesIO(sys.stdin.buffer.read()), strict=True).pages
fonts = page["/Resources"]["/Font"].values()
assert any("/FontFile2" in font.get_object().get("/FontDescriptor", {}) for font in fonts)
sys.stdout.buffer.write(page.extract_text().strip().encode("utf-8"))
`,
        saved,
      ).toString(),
      "验收摘要：12 项。",
    );
    await assert.rejects(create(ids), /LOCAL_SCOPE_REVOKED/);
    await assert.rejects(create(await select(source)), /LOCAL_PDF_EXISTS/);
    assert.equal(modelCalls, 1);
    assert.deepEqual(await readFile(source), original);
    assert.deepEqual(await readFile(damaged), invalid);
    assert.deepEqual(await readFile(output), saved);

    const raced = join(dir, "同时创建.pdf");
    await assert.rejects(
      create(await select(source), raced, () => writeFile(raced, original)),
      /LOCAL_PDF_EXISTS/,
    );
    assert.deepEqual(await readFile(raced), original);

    const chosenDir = join(dir, "选定目录");
    await mkdir(chosenDir);
    const escaped = join(chosenDir, "范围外.pdf");
    await assert.rejects(
      create(await select(source), escaped, async () => {
        await rename(chosenDir, join(dir, "原选定目录"));
        await mkdir(chosenDir);
      }),
      /LOCAL_SCOPE_UNSAFE_PATH/,
    );
    await assert.rejects(readFile(escaped), { code: "ENOENT" });
    assert.deepEqual(await readdir(join(dir, "原选定目录")), []);
  });
});

test("DOCX save is blocked when authority is lost, the directory changes, or the task is cancelled", async () => {
  await fixture(async (file, dir) => {
    for (const cause of ["account", "directory", "cancel"] as const) {
      let authorized = true;
      const local = new LocalFiles(async () => {
        if (!authorized) throw new Error("disabled account");
        return 7;
      });
      const folder = join(dir, cause);
      await mkdir(folder);
      const path = join(folder, "成果.docx");
      const [scope] = await local.select(
        { ...session, kind: "files" },
        async () => [file],
      );
      await assert.rejects(
        local.createArtifact(
          { ...session, ids: [scope!.id], instruction: "整理资料" },
          async () => path,
          async () => {
            if (cause === "account") authorized = false;
            if (cause === "cancel") local.clear();
            if (cause === "directory") {
              await rename(folder, `${folder}-original`);
              await mkdir(folder);
            }
            return Buffer.from("document");
          },
          publishFixture,
        ),
        /LOCAL_SCOPE_AUTH_FAILED|LOCAL_SCOPE_UNSAFE_PATH|LOCAL_SCOPE_REVOKED/,
      );
      await assert.rejects(readFile(path), { code: "ENOENT" });
    }
  });
});

test("scope cancellation before publication leaves the previous DOCX available", async () => {
  await fixture(async (file, dir) => {
    const local = new LocalFiles(async () => 7);
    const select = async () =>
      local.select({ ...session, kind: "files" }, async () => [file]);
    const generate = async () => Buffer.from("test document");
    const [first] = await select();
    const firstPath = join(dir, "一.docx");
    const saved = await local.createArtifact(
      { ...session, ids: [first!.id], instruction: "整理资料" },
      async () => firstPath,
      generate,
      publishFixture,
    );

    const [second] = await select();
    const secondPath = join(dir, "二.docx");
    const cancelled = await local.createArtifact(
      { ...session, ids: [second!.id], instruction: "整理资料" },
      async () => secondPath,
      generate,
      (...args) => {
        local.clearScopes();
        return publishFixture(...args);
      },
    );

    assert.equal(cancelled, null);
    await assert.rejects(readFile(secondPath), { code: "ENOENT" });
    await local.openArtifact({ ...session, id: saved!.id }, async (path) => {
      assert.equal(path, firstPath);
      return "";
    });
    local.clearScopes();
    await assert.rejects(
      local.openArtifact(
        { ...session, conversationId: "another-conversation", id: saved!.id },
        async () => assert.fail("opened in another conversation"),
      ),
      /LOCAL_SCOPE_REVOKED/,
    );
  });
});

test("a scope cancellation after publication returns the saved DOCX", async () => {
  await fixture(async (file, dir) => {
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    const path = join(dir, "已保存.docx");
    const saved = await local.createArtifact(
      { ...session, ids: [scope!.id], instruction: "整理资料" },
      async () => path,
      async () => Buffer.from("test document"),
      async (...args) => {
        const stat = await publishFixture(...args);
        local.clearScopes();
        return stat;
      },
    );

    assert.equal(saved?.name, "已保存.docx");
    assert.equal(await readFile(path, "utf8"), "test document");
    await local.openArtifact({ ...session, id: saved!.id }, async (opened) => {
      assert.equal(opened, path);
      return "";
    });
  });
});

test("an account switch cannot open a DOCX made by the previous employee", async () => {
  await fixture(async (file, dir) => {
    const local = new LocalFiles(async ({ accessToken }) =>
      accessToken === "test-token" ? 7 : 8,
    );
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    const result = await local.createArtifact(
      { ...session, ids: [scope!.id], instruction: "整理资料" },
      async () => join(dir, "成果.docx"),
      async () => Buffer.from("complete"),
      publishFixture,
    );
    await assert.rejects(
      local.openArtifact(
        { ...session, accessToken: "other-token", id: result!.id },
        async () => {
          assert.fail(
            "the desktop must not dispatch the previous employee's file",
          );
        },
      ),
      /LOCAL_SCOPE_IDENTITY_CHANGED/,
    );
    assert.equal(await readFile(join(dir, "成果.docx"), "utf8"), "complete");
  });
});

async function fixture(
  run: (file: string, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "colink-scopes-")));
  try {
    const file = join(dir, "资料.txt");
    await writeFile(file, "仅在本机选择的文本");
    await run(file, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an unauthenticated caller cannot open the picker", async () => {
  let opened = false;
  const local = new LocalFiles(async () => {
    throw new Error("unauthorized");
  });
  await assert.rejects(
    local.select({ ...session, kind: "files" }, async () => {
      opened = true;
      return [];
    }),
    /LOCAL_SCOPE_AUTH_FAILED/,
  );
  assert.equal(opened, false);
});

test("a different verified account cannot consume the previous account's selection", async () =>
  fixture(async (file) => {
    let userId = 7;
    const local = new LocalFiles(async () => userId);
    const scopes = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    userId = 8;
    await assert.rejects(
      local.consume({ ...session, ids: [scopes[0]!.id] }),
      /LOCAL_SCOPE_IDENTITY_CHANGED/,
    );
    userId = 7;
    await assert.rejects(
      local.consume({ ...session, ids: [scopes[0]!.id] }),
      /LOCAL_SCOPE_REVOKED/,
    );
  }));

test("changing the agent or conversation revokes old selections", async () =>
  fixture(async (file) => {
    for (const changed of [
      { agentId: "other-agent" },
      { conversationId: "draft:other" },
    ]) {
      const local = new LocalFiles(async () => 7);
      const [scope] = await local.select(
        { ...session, kind: "files" },
        async () => [file],
      );
      await assert.rejects(
        local.consume({ ...session, ...changed, ids: [scope!.id] }),
        /LOCAL_SCOPE_IDENTITY_CHANGED/,
      );
    }
  }));

test("concurrent selections cannot mix different accounts, agents or conversations", async () =>
  fixture(async (file) => {
    for (const changed of [
      { accessToken: "other-account" },
      { agentId: "other-agent" },
      { conversationId: "draft:other" },
    ]) {
      const other = { ...session, ...changed };
      const local = new LocalFiles(async (identity) =>
        identity.accessToken === "other-account" ? 8 : 7,
      );
      const results = await Promise.allSettled([
        local.select({ ...session, kind: "files" }, async () => [file]),
        local.select({ ...other, kind: "files" }, async () => [file]),
      ]);
      assert.ok(results.some((result) => result.status === "rejected"));
      for (const [index, result] of results.entries()) {
        if (result.status !== "fulfilled") continue;
        await assert.rejects(
          local.consume({
            ...(index === 0 ? other : session),
            ids: result.value.map((scope) => scope.id),
          }),
          /LOCAL_SCOPE_(IDENTITY_CHANGED|REVOKED)/,
        );
      }
    }
  }));

test("concurrent selections for the same session remain usable together", async () =>
  fixture(async (file, dir) => {
    const second = join(dir, "第二份.txt");
    await writeFile(second, "同一会话的另一份资料");
    const local = new LocalFiles(async () => 7);
    const selections = await Promise.all([
      local.select({ ...session, kind: "files" }, async () => [file]),
      local.select({ ...session, kind: "files" }, async () => [second]),
    ]);
    const context = await local.consume({
      ...session,
      ids: selections.flat().map((scope) => scope.id),
    });
    assert.match(context.text, /仅在本机选择的文本/);
    assert.match(context.text, /同一会话的另一份资料/);
    assert.equal(context.sources.length, 2);
  }));

test("disconnecting revokes scopes even after the server becomes reachable again", async () =>
  fixture(async (file) => {
    let connected = true;
    const local = new LocalFiles(async () => {
      if (!connected) throw new Error("offline");
      return 7;
    });
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    connected = false;
    await assert.rejects(
      local.consume({ ...session, ids: [scope!.id] }),
      /LOCAL_SCOPE_AUTH_FAILED/,
    );
    connected = true;
    await assert.rejects(
      local.consume({ ...session, ids: [scope!.id] }),
      /LOCAL_SCOPE_REVOKED/,
    );
  }));

test("removed selections cannot be read", async () =>
  fixture(async (file) => {
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    local.remove(scope!.id);
    await assert.rejects(
      local.consume({ ...session, ids: [scope!.id] }),
      /LOCAL_SCOPE_REVOKED/,
    );
  }));

test("an account change while the native picker is open cannot grant the chosen file", async () =>
  fixture(async (file) => {
    let userId = 7;
    const local = new LocalFiles(async () => userId);
    await assert.rejects(
      local.select({ ...session, kind: "files" }, async () => {
        userId = 8;
        return [file];
      }),
      /LOCAL_SCOPE_IDENTITY_CHANGED/,
    );
  }));

test("clearing while the native picker is open cannot restore a revoked grant", async () =>
  fixture(async (file) => {
    const local = new LocalFiles(async () => 7);
    await assert.rejects(
      local.select({ ...session, kind: "files" }, async () => {
        local.clear();
        return [file];
      }),
      /LOCAL_SCOPE_REVOKED/,
    );
  }));

test("a directory with 21 files fails explicitly instead of returning the first 20", async () =>
  fixture(async (_file, dir) => {
    const folder = join(dir, "selected");
    await mkdir(folder);
    await Promise.all(
      Array.from({ length: 21 }, (_, i) =>
        writeFile(join(folder, `${i}.txt`), `${i}`),
      ),
    );
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "directory" },
      async () => [folder],
    );
    await assert.rejects(
      local.consume({ ...session, ids: [scope!.id] }),
      /LOCAL_SCOPE_LIMIT/,
    );
  }));

test("clearing while a read awaits verification prevents the text from returning", async () =>
  fixture(async (file) => {
    let pause: Promise<void> = Promise.resolve();
    const local = new LocalFiles(async () => {
      await pause;
      return 7;
    });
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    let release!: () => void;
    pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reading = local.consume({ ...session, ids: [scope!.id] });
    local.clear();
    release();
    await assert.rejects(reading, /LOCAL_SCOPE_REVOKED/);
  }));

test("a cancelled selection never starts reading content after checking file metadata", async (t) =>
  fixture(async (file) => {
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    const openFile = fs.open;
    let reads = 0;
    t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await openFile(...args);
      const statFile = handle.stat.bind(handle);
      t.mock.method(handle, "stat", async () => {
        const stat = await statFile();
        local.clearScopes();
        return stat;
      });
      t.mock.method(handle, "read", () => {
        reads++;
        throw new Error("unexpected file content read");
      });
      return handle;
    });

    await assert.rejects(
      local.consume({ ...session, ids: [scope!.id] }),
      /LOCAL_SCOPE_REVOKED/,
    );
    assert.equal(reads, 0);
  }));

test("a stale authentication failure leaves the new conversation selection usable", async () =>
  fixture(async (file) => {
    let rejectOld!: (error: Error) => void;
    const local = new LocalFiles(async (request) => {
      if (request.conversationId === "old")
        return new Promise<number>((_, reject) => {
          rejectOld = reject;
        });
      return 7;
    });
    const oldSelection = assert.rejects(
      local.select(
        { ...session, conversationId: "old", kind: "files" },
        async () => [file],
      ),
    );
    local.clear();
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    rejectOld(new Error("unauthorized"));
    await oldSelection;
    const context = await local.consume({ ...session, ids: [scope!.id] });
    assert.match(context.text, /仅在本机选择的文本/);
  }));

test("a replaced file cannot reuse the prior selection", async () =>
  fixture(async (file, dir) => {
    const local = new LocalFiles(async () => 7);
    const [scope] = await local.select(
      { ...session, kind: "files" },
      async () => [file],
    );
    await rename(file, join(dir, "original.txt"));
    await writeFile(file, "another file");
    await assert.rejects(
      local.consume({ ...session, ids: [scope!.id] }),
      /LOCAL_SCOPE_UNSAFE_PATH/,
    );
  }));

test(
  "a selected directory never follows a symbolic link outside its scope",
  { skip: process.platform === "win32" },
  async () =>
    fixture(async (file, dir) => {
      const folder = join(dir, "selected");
      await mkdir(folder);
      await symlink(file, join(folder, "linked.txt"));
      const local = new LocalFiles(async () => 7);
      const [scope] = await local.select(
        { ...session, kind: "directory" },
        async () => [folder],
      );
      await assert.rejects(
        local.consume({ ...session, ids: [scope!.id] }),
        /LOCAL_SCOPE_UNSAFE_PATH/,
      );
    }),
);

test("unsupported formats and oversized text fail without partial text", async () =>
  fixture(async (_file, dir) => {
    for (const [name, content, error] of [
      ["office.docx", "zip", /LOCAL_SCOPE_UNSUPPORTED_FILE/],
      ["large.txt", "x".repeat(60_001), /LOCAL_SCOPE_LIMIT/],
      ["binary.txt", "\0binary", /LOCAL_SCOPE_UNSUPPORTED_FILE/],
    ] as const) {
      const path = join(dir, name);
      await writeFile(path, content);
      const local = new LocalFiles(async () => 7);
      const [scope] = await local.select(
        { ...session, kind: "files" },
        async () => [path],
      );
      await assert.rejects(
        local.consume({ ...session, ids: [scope!.id] }),
        error,
      );
    }
  }));
