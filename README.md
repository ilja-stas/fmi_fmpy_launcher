# FMI FMPy Launcher

Opens FMUs with [FMPy](https://github.com/CATIA-Systems/FMPy) from VS Code.

- **Double-click** an `.fmu` → the **FMPy GUI** opens.
- **Right-click** an `.fmu` → **Open in FMPy GUI** or **Open in FMPy Web App (Browser)**.

## What you need

A Python with FMPy:

```sh
python3 -m venv .venv
.venv/bin/pip install "fmpy[complete]"     # Windows: .venv\Scripts\pip install "fmpy[complete]"
```

`fmpy[gui]` is enough for the GUI, `fmpy[webapp,plot]` for the web app.

## How the Python is found

Once when the extension starts, it looks for a Python with FMPy, in this order:

1. the setting `fmpyLauncher.pythonPath`, if set
2. `.venv`, `venv` or `env` in the workspace folders
3. `python3` / `python` on `PATH`

The first one that has what is needed is used. The status bar shows the result: **✓ FMPy** (found) or **⚠ FMPy**
(not found); hover for the path, click to change it. If nothing fits when you open an FMU, the extension also
looks for `.venv`, `venv` or `env` next to the FMU and in the folders above it.

To choose a Python yourself: command palette → **FMI FMPy Launcher: Set Python Environment**. It lists every Python found,
with what it can do (e.g. `GUI ✓ · web app ✗ (dash)`), plus *Browse...* and *Automatic search*.

If no Python fits, the error is shown in the **Problems** panel at the FMU, listing each Python that was checked and
what it lacks (e.g. `missing PySide6`), and the `pip install` command that fixes it. Details are in the Output
channel *FMI FMPy Launcher*.

## Good to know

- If another extension (e.g. FMI Viewer) also opens `.fmu` files, VS Code asks which one to use. To decide once:
  right-click → *Open With...* → *Configure default editor for '*.fmu'*.
- With VS Code's default `workbench.list.openMode` (`singleClick`), a single click in the explorer also opens the GUI.
- The GUI is a desktop window and keeps running after VS Code closes. Each web app server is stopped when VS Code
  closes.

## Develop

```sh
npm install
npm run build
npm test
code --extensionDevelopmentPath=$PWD path/to/model.fmu
npm run package        # writes fmi-fmpy-launcher-<version>.vsix
```

## CI and release

- **Pull request to `main`:** `.github/workflows/test.yml` runs type check, build and unit tests. To make them
  required, add the check *Tests / test* to a branch protection rule (or ruleset) for `main` on GitHub.
- **Merge to `main`:** `.github/workflows/release.yml` runs the tests again and, if the `version` in `package.json`
  is not in the Marketplace yet, publishes it, then creates the tag `v<version>` and a GitHub release with the vsix.
  Without a version bump nothing is published. So: bump `version` in the pull request that should be released.
- **One-time setup:** create the publisher `iljastase` (the `publisher` in `package.json`) at <https://marketplace.visualstudio.com/manage>, create an
  Azure DevOps personal access token (organization *All accessible organizations*, scope *Marketplace → Manage*) and
  store it as the repository secret `VSCE_PAT`.
