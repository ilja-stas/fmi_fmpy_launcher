/**
 * Finds a Python that has FMPy and the packages the GUI or the web app needs. No vscode import, so tests can load it.
 */
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export type Feature = "gui" | "webapp";

/** Python modules each feature imports, and the pip command that installs them. */
export const REQUIREMENTS: Record<Feature, { modules: string[]; install: string }> = {
  gui: { modules: ["fmpy", "PySide6", "pyqtgraph"], install: 'pip install "fmpy[gui]"' },
  webapp: { modules: ["fmpy", "dash", "dash_bootstrap_components", "plotly"], install: 'pip install "fmpy[webapp,plot]"' },
};

const VENV_NAMES = [".venv", "venv", "env"];

function venvInterpreter(venv: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python");
}

/**
 * Interpreters to try, best first: the setting, virtual environments in the FMU's folder and its parents (if an FMU
 * is given), in the workspace folders, then python3 / python from PATH.
 */
export function candidates(opts: {
  setting?: string;
  fmu?: string;
  workspaceFolders: string[];
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
}): string[] {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;
  const found: string[] = [];
  const add = (p: string) => {
    if (!found.includes(p)) found.push(p);
  };
  if (opts.setting?.trim()) add(opts.setting.trim());

  const dirs: string[] = [];
  for (let dir = opts.fmu ? path.dirname(path.resolve(opts.fmu)) : undefined; dir; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (path.dirname(dir) === dir) break;
  }
  dirs.push(...opts.workspaceFolders);
  for (const dir of dirs) {
    for (const name of VENV_NAMES) {
      const python = venvInterpreter(path.join(dir, name), platform);
      if (exists(python)) add(python);
    }
  }
  for (const name of platform === "win32" ? ["python", "python3", "py"] : ["python3", "python"]) add(name);
  return found;
}

// Runs on Python 2 as well, so that an old "python" on PATH is reported as too old instead of with a traceback.
const CHECK =
  "import sys, json; print(json.dumps(None if sys.version_info < (3, 10) else " +
  "[m for m in sys.argv[1:] if not __import__('importlib.util').util.find_spec(m)]))";

/** The modules the interpreter lacks ([] = all there); throws if it cannot be run. */
export function missingModules(python: string, modules: string[], timeoutMs = 20_000): Promise<string[]> {
  return new Promise((resolve, reject) => {
    cp.execFile(python, ["-c", CHECK, ...modules], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return reject(new Error("not found"));
        const last = String(stderr).trim().split(/\r?\n/).pop();
        return reject(new Error(last || err.message));
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        return reject(new Error(`unexpected output: ${stdout.trim().slice(0, 200)}`));
      }
      if (parsed === null) reject(new Error("Python older than 3.10"));
      else resolve(parsed as string[]);
    });
  });
}

export class NoPythonError extends Error {}

/** What one interpreter lacks: `missing` = module names, or `error` if it could not be run. */
export interface Inspection {
  python: string;
  missing?: string[];
  error?: string;
}

const ALL_MODULES = [...new Set(Object.values(REQUIREMENTS).flatMap((r) => r.modules))];

/** Checks every interpreter once for all modules; interpreters that do not exist are left out. */
export async function inspect(interpreters: string[]): Promise<Inspection[]> {
  const results = await Promise.all(
    interpreters.map(async (python): Promise<Inspection | undefined> => {
      try {
        return { python, missing: await missingModules(python, ALL_MODULES) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return message === "not found" ? undefined : { python, error: message };
      }
    }),
  );
  return results.filter((r): r is Inspection => r !== undefined);
}

export function fits(inspection: Inspection, feature: Feature): boolean {
  return !!inspection.missing && REQUIREMENTS[feature].modules.every((m) => !inspection.missing!.includes(m));
}

/** "GUI ✓ · web app ✗ (dash)" style summary of one interpreter. */
export function describe(inspection: Inspection): string {
  if (inspection.error) return `cannot run: ${inspection.error}`;
  return (Object.keys(REQUIREMENTS) as Feature[])
    .map((feature) => {
      const lacking = REQUIREMENTS[feature].modules.filter((m) => inspection.missing!.includes(m));
      const name = feature === "gui" ? "GUI" : "web app";
      return lacking.length === 0 ? `${name} ✓` : `${name} ✗ (${lacking.join(", ")})`;
    })
    .join(" · ");
}

/** The first inspected interpreter that fits the feature; NoPythonError lists what each one lacks. */
export function pick(feature: Feature, inspections: Inspection[]): string {
  const hit = inspections.find((i) => fits(i, feature));
  if (hit) return hit.python;
  const { modules, install } = REQUIREMENTS[feature];
  const report = inspections.map((i) => {
    if (i.error) return `${i.python}: ${i.error}`;
    return `${i.python}: missing ${modules.filter((m) => i.missing!.includes(m)).join(", ")}`;
  });
  const what = feature === "gui" ? "the FMPy GUI" : "the FMPy web app";
  throw new NoPythonError(
    `No Python with ${modules.join(", ")} found for ${what}. ` +
      `Run ${install} in a .venv next to the FMU or in the workspace, or run "FMI FMPy Launcher: Set Python Environment". ` +
      `Checked: ${report.join("; ") || "none"}`,
  );
}

export async function findPython(feature: Feature, interpreters: string[]): Promise<string> {
  return pick(feature, await inspect(interpreters));
}
