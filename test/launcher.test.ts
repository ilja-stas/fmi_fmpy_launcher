import { describe, it, before, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { candidates, describe as summary, findPython, fits, inspect, missingModules, NoPythonError } from "../src/python";
import { guiArgs, lastLine, launchGui, webAppArgs, WebApps } from "../src/fmpyProcesses";

/** An executable stand-in for python that has every module except the ones in `lacks`. */
function fakePython(dir: string, name: string, lacks: string[]): string {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "-c") { console.log(JSON.stringify(args.slice(2).filter((m) => ${JSON.stringify(lacks)}.includes(m)))); process.exit(0); }
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

describe("finding Python", () => {
  let dir: string;
  before(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmpylauncher-"))));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("tries the setting, venvs next to the FMU and above, the workspace, then PATH", () => {
    const venvs = new Set([
      path.join("/w/models/.venv/bin/python"),
      path.join("/w/.venv/bin/python"),
      path.join("/ws/venv/bin/python"),
    ]);
    const list = candidates({ setting: " /my/python ", fmu: "/w/models/a.fmu", workspaceFolders: ["/ws"], platform: "linux", exists: (f) => venvs.has(f) });
    assert.deepEqual(list, ["/my/python", "/w/models/.venv/bin/python", "/w/.venv/bin/python", "/ws/venv/bin/python", "python3", "python"]);
  });

  it("uses Scripts\\python.exe and python first on Windows", () => {
    const list = candidates({ fmu: "/w/a.fmu", workspaceFolders: [], platform: "win32", exists: (f) => f === path.join("/w/.venv/Scripts/python.exe") });
    assert.deepEqual(list, [path.join("/w/.venv/Scripts/python.exe"), "python", "python3", "py"]);
  });

  it("reports missing modules", async () => {
    const noQt = fakePython(dir, "noqt", ["PySide6", "pyqtgraph"]);
    assert.deepEqual(await missingModules(noQt, ["fmpy", "PySide6", "pyqtgraph"]), ["PySide6", "pyqtgraph"]);
    await assert.rejects(missingModules(path.join(dir, "missing"), ["fmpy"]), /not found/);
    const old = path.join(dir, "python2");
    fs.writeFileSync(old, `#!${process.execPath}\nconsole.log("null");\n`);
    fs.chmodSync(old, 0o755);
    await assert.rejects(missingModules(old, ["fmpy"]), /older than 3\.10/);
    const broken = path.join(dir, "broken");
    fs.writeFileSync(broken, `#!${process.execPath}\nconsole.error("Traceback ...\\nImportError: boom"); process.exit(1);\n`);
    fs.chmodSync(broken, 0o755);
    await assert.rejects(missingModules(broken, ["fmpy"]), (e: Error) => e.message === "ImportError: boom");
  });

  it("takes the first Python that has what the feature needs", async () => {
    const noQt = fakePython(dir, "noqt2", ["PySide6"]);
    const full = fakePython(dir, "full", []);
    assert.equal(await findPython("gui", [path.join(dir, "missing"), noQt, full]), full);
    assert.equal(await findPython("webapp", [noQt, full]), noQt);
  });

  it("explains what is missing where", async () => {
    const noQt = fakePython(dir, "noqt3", ["PySide6"]);
    await assert.rejects(findPython("gui", [path.join(dir, "missing"), noQt]), (err: Error) => {
      assert.ok(err instanceof NoPythonError);
      assert.match(err.message, /pip install "fmpy\[gui\]"/);
      assert.match(err.message, /Set Python Environment/);
      assert.match(err.message, /noqt3: missing PySide6/);
      assert.doesNotMatch(err.message, /missing:/);
      return true;
    });
  });
});

describe("start-up search", () => {
  let dir: string;
  before(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmpylauncher-"))));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("without an FMU looks only at the setting, the workspace and PATH", () => {
    const list = candidates({ workspaceFolders: ["/ws"], platform: "linux", exists: (f) => f === path.join("/ws/.venv/bin/python") });
    assert.deepEqual(list, ["/ws/.venv/bin/python", "python3", "python"]);
  });

  it("checks each interpreter once and summarizes both features", async () => {
    const full = fakePython(dir, "all", []);
    const webOnly = fakePython(dir, "web", ["PySide6", "pyqtgraph"]);
    const found = await inspect([path.join(dir, "missing"), full, webOnly]);
    assert.deepEqual(found.map((i) => i.python), [full, webOnly]);
    assert.equal(fits(found[0], "gui"), true);
    assert.equal(fits(found[1], "gui"), false);
    assert.equal(fits(found[1], "webapp"), true);
    assert.equal(summary(found[0]), "GUI ✓ · web app ✓");
    assert.equal(summary(found[1]), "GUI ✗ (PySide6, pyqtgraph) · web app ✓");
  });
});

describe("FMPy processes", () => {
  let dir: string;
  let fake: string;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmpylauncher-"));
    // stands in for python: "-m fmpy.gui <fmu>" and "-m fmpy.webapp <fmu> --host H --port P"
    fake = path.join(dir, "fakepython");
    fs.writeFileSync(
      fake,
      `#!${process.execPath}
const [, , , mod, fmu, ...rest] = process.argv;
if (fmu.includes("broken")) { console.error("Traceback ...\\nModuleNotFoundError: No module named 'PySide6'"); process.exit(1); }
if (mod === "fmpy.gui") setTimeout(() => {}, 60000);
if (mod === "fmpy.webapp") require("http").createServer((q, r) => r.end("ok")).listen(Number(rest[3]), rest[1]);
`,
    );
    fs.chmodSync(fake, 0o755);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("builds the FMPy command lines", () => {
    assert.deepEqual(guiArgs("/x/a.fmu"), ["-m", "fmpy.gui", "/x/a.fmu"]);
    assert.deepEqual(webAppArgs("/x/a.fmu", 8050), ["-m", "fmpy.webapp", "/x/a.fmu", "--host", "127.0.0.1", "--port", "8050"]);
    assert.equal(lastLine("a\nb\n\n"), "b");
  });

  it("resolves when the GUI keeps running and rejects with the error when it fails", async () => {
    const lines: string[] = [];
    await launchGui(fake, path.join(dir, "ok.fmu"), (l) => lines.push(l), 500);
    assert.match(lines[0], /-m fmpy\.gui/);
    await assert.rejects(launchGui(fake, path.join(dir, "broken.fmu"), () => {}, 5000), /No module named 'PySide6'/);
    await assert.rejects(launchGui(path.join(dir, "missing"), path.join(dir, "ok.fmu"), () => {}, 5000), /could not start/);
    // the detached fake GUI would keep the test process alive
    for (const pid of fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
      try {
        if (fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(path.join(dir, "ok.fmu"))) process.kill(Number(pid));
      } catch {}
    }
  });

  it("starts one web app per FMU, reuses it and reports failures", async () => {
    const apps = new WebApps(() => {});
    try {
      const fmu = path.join(dir, "ok.fmu");
      const port = await apps.start(fake, fmu, 10_000);
      const body = await new Promise<string>((resolve, reject) =>
        http.get(`http://127.0.0.1:${port}/`, (r) => r.on("data", (d) => resolve(String(d)))).on("error", reject),
      );
      assert.equal(body, "ok");
      assert.equal(await apps.start(fake, fmu, 10_000), port);
      await assert.rejects(apps.start(fake, path.join(dir, "broken.fmu"), 10_000), /No module named 'PySide6'/);
    } finally {
      apps.stopAll();
    }
  });
});
