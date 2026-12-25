import * as vscode from "vscode";
import * as path from "node:path";
import { launchGui, WebApps } from "./fmpyProcesses";
import { candidates, describe, Feature, fits, Inspection, inspect, pick } from "./python";

const VIEW_TYPE = "fmpyLauncher.launcher";

let output: vscode.OutputChannel;
let problems: vscode.DiagnosticCollection;
let status: vscode.StatusBarItem;
let webApps: WebApps;
/** Result of the search that runs once when the extension starts (and again after "Set Python Environment"). */
let search: Promise<Inspection[]> = Promise.resolve([]);

function log(line: string): void {
  output.appendLine(line);
}

function setting(): string {
  return vscode.workspace.getConfiguration("fmpyLauncher").get<string>("pythonPath")?.trim() ?? "";
}

function workspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

/** Searches the setting, the workspace venvs and PATH, and shows the result in the status bar. */
function startSearch(): Promise<Inspection[]> {
  status.text = "$(sync~spin) FMPy";
  status.tooltip = "Searching for a Python with FMPy ...";
  search = inspect(candidates({ setting: setting(), workspaceFolders: workspaceFolders() })).then((found) => {
    for (const i of found) log(`found ${i.python}: ${describe(i)}`);
    const best = found.find((i) => fits(i, "gui")) ?? found.find((i) => fits(i, "webapp"));
    status.text = best ? "$(check) FMPy" : "$(warning) FMPy";
    status.tooltip = best
      ? `${best.python}\n${describe(best)}\nClick to choose another Python`
      : "No Python with FMPy found. Click to choose one.";
    return found;
  });
  return search;
}

/** Interpreter for the feature: from the start-up search, else venvs next to the FMU and in the folders above it. */
async function pythonFor(feature: Feature, fmu: vscode.Uri): Promise<string> {
  const found = await search;
  const hit = found.find((i) => fits(i, feature));
  if (hit) return hit.python;
  const known = new Set(found.map((i) => i.python));
  const nearFmu = candidates({ fmu: fmu.fsPath, workspaceFolders: [] }).filter((p) => !known.has(p));
  return pick(feature, [...found, ...(await inspect(nearFmu))]);
}

/** Shows the error in the Problems panel, attached to the FMU. */
function showProblem(fmu: vscode.Uri, what: string, err: unknown): void {
  const message = `${what}: ${err instanceof Error ? err.message : String(err)}`;
  log(message);
  const diagnostic = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), message, vscode.DiagnosticSeverity.Error);
  diagnostic.source = "FMI FMPy Launcher";
  problems.set(fmu, [diagnostic]);
  vscode.commands.executeCommand("workbench.actions.view.problems");
}

async function run(fmu: vscode.Uri, feature: Feature): Promise<void> {
  const what = feature === "gui" ? "Open in FMPy GUI" : "Open in FMPy Web App";
  try {
    const python = await pythonFor(feature, fmu);
    log(`${what}: using ${python}`);
    if (feature === "gui") {
      vscode.window.setStatusBarMessage(`Opening ${path.basename(fmu.fsPath)} in the FMPy GUI ...`, 5000);
      await launchGui(python, fmu.fsPath, log);
    } else {
      const port = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "Starting the FMPy web app" },
        () => webApps.start(python, fmu.fsPath),
      );
      // asExternalUri forwards the port when VS Code runs remotely (SSH, containers, ...)
      await vscode.env.openExternal(await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${port}/`)));
    }
    problems.delete(fmu);
  } catch (err) {
    showProblem(fmu, what, err);
  }
}

/** Command palette: pick one of the found interpreters, browse for one, or go back to the automatic search. */
async function setPythonEnvironment(): Promise<void> {
  type Item = vscode.QuickPickItem & { python?: string; action?: "browse" | "auto" };
  const found = await startSearch();
  const current = setting();
  const items: Item[] = [
    ...found.map((i) => ({
      label: `${i.python === current ? "$(pass-filled) " : ""}${i.python}`,
      description: describe(i),
      python: i.python,
    })),
    { label: "", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(folder-opened) Browse...", description: "choose a Python interpreter", action: "browse" },
    { label: "$(search) Automatic search", description: "clear fmpyLauncher.pythonPath", action: "auto" },
  ];
  const choice = await vscode.window.showQuickPick(items, {
    title: "FMI FMPy Launcher: Set Python Environment",
    placeHolder: current ? `Current: ${current}` : "Current: automatic search",
  });
  if (!choice) return;

  let python: string | undefined = choice.python;
  if (choice.action === "browse") {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: "Use this Python", title: "Python interpreter" });
    python = picked?.[0]?.fsPath;
    if (!python) return;
  }
  // global (user) setting, so the choice applies in every window
  await vscode.workspace.getConfiguration("fmpyLauncher").update("pythonPath", choice.action === "auto" ? undefined : python, vscode.ConfigurationTarget.Global);
  const result = (await startSearch()).find((i) => i.python === python);
  vscode.window.showInformationMessage(
    choice.action === "auto" ? "FMI FMPy Launcher: using the automatic search." : `FMI FMPy Launcher: ${python} (${result ? describe(result) : "cannot run"})`,
  );
}

function fmuFrom(arg: unknown): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  const uri = arg instanceof vscode.Uri ? arg : input instanceof vscode.TabInputCustom ? input.uri : undefined;
  if (uri?.scheme === "file" && uri.fsPath.toLowerCase().endsWith(".fmu")) return uri;
  vscode.window.showErrorMessage("FMPy: select a local .fmu file.");
  return undefined;
}

/** Double-click on an .fmu: starts the FMPy GUI and closes the tab again. */
class Launcher implements vscode.CustomReadonlyEditorProvider {
  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => {} };
  }

  resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel): void {
    panel.webview.html = `<!DOCTYPE html><html><body style="font-family: var(--vscode-font-family); padding: 24px">
      Opening ${path.basename(document.uri.fsPath).replace(/[&<>"]/g, "")} in the FMPy GUI ...</body></html>`;
    // Must return first: disposing the panel while VS Code is still opening it gives "OverlayWebview has been disposed".
    setTimeout(async () => {
      await run(document.uri, "gui");
      const tabs = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter((t) => t.input instanceof vscode.TabInputCustom && t.input.viewType === VIEW_TYPE && t.input.uri.toString() === document.uri.toString());
      await vscode.window.tabGroups.close(tabs);
    }, 0);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("FMI FMPy Launcher");
  problems = vscode.languages.createDiagnosticCollection("fmpyLauncher");
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = "fmpyLauncher.setPythonEnvironment";
  status.show();
  webApps = new WebApps(log);
  context.subscriptions.push(
    output,
    problems,
    status,
    { dispose: () => webApps.stopAll() },
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new Launcher()),
    vscode.commands.registerCommand("fmpyLauncher.openGui", (arg?: unknown) => {
      const uri = fmuFrom(arg);
      if (uri) run(uri, "gui");
    }),
    vscode.commands.registerCommand("fmpyLauncher.openWebApp", (arg?: unknown) => {
      const uri = fmuFrom(arg);
      if (uri) run(uri, "webapp");
    }),
    vscode.commands.registerCommand("fmpyLauncher.setPythonEnvironment", setPythonEnvironment),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("fmpyLauncher.pythonPath")) startSearch();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => startSearch()),
  );
  startSearch(); // once per start of the extension
}

export function deactivate(): void {
  webApps?.stopAll();
}
