/**
 * Starts the FMPy GUI (`python -m fmpy.gui <fmu>`) and the FMPy web app (`python -m fmpy.webapp <fmu>`). No vscode
 * import, so tests can load it.
 */
import * as cp from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";
export type Log = (line: string) => void;

/** A non-zero exit within this time counts as "failed to start", later as "closed by the user". */
export const GUI_STARTUP_MS = 5_000;
export const WEBAPP_STARTUP_MS = 60_000;

export function guiArgs(fmu: string): string[] {
  return ["-m", "fmpy.gui", fmu];
}

export function webAppArgs(fmu: string, port: number): string[] {
  return ["-m", "fmpy.webapp", fmu, "--host", "127.0.0.1", "--port", String(port)];
}

function pipeLog(child: cp.ChildProcess, log: Log, prefix: string): () => string {
  let tail = "";
  const onData = (d: Buffer) => {
    const text = String(d);
    tail = (tail + text).slice(-4000);
    for (const line of text.split(/\r?\n/)) if (line.trim()) log(`${prefix} ${line}`);
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  return () => tail;
}

/**
 * Opens the FMU in the FMPy GUI, a separate Qt window that keeps running when VS Code closes. Resolves once the GUI
 * has run GUI_STARTUP_MS without failing, rejects with the last output line if it fails earlier.
 */
export function launchGui(python: string, fmu: string, log: Log, startupMs = GUI_STARTUP_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = guiArgs(fmu);
    log(`$ ${python} ${args.join(" ")}`);
    const child = cp.spawn(python, args, {
      cwd: path.dirname(fmu),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tail = pipeLog(child, log, "[gui]");
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      resolve();
    }, startupMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      if (!settled) reject(new Error(`could not start ${python}: ${err.message}`));
      settled = true;
    });
    child.once("exit", (code) => {
      log(`[gui] exited with code ${code}`);
      if (settled) return;
      clearTimeout(timer);
      settled = true;
      if (code === 0) resolve();
      else reject(new Error(lastLine(tail()) || `the FMPy GUI exited with code ${code}`));
    });
    child.unref();
  });
}

export function lastLine(text: string): string {
  return text.trim().split(/\r?\n/).filter((l) => l.trim()).slice(-1)[0] ?? "";
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

interface Server {
  child: cp.ChildProcess;
  port: number;
}

/** One FMPy web app server per FMU; reused while it runs, all stopped by stopAll(). */
export class WebApps {
  private readonly servers = new Map<string, Server>();

  constructor(private readonly log: Log) {}

  /** Returns the port of a running server for the FMU, starting one if needed. */
  async start(python: string, fmu: string, timeoutMs = WEBAPP_STARTUP_MS): Promise<number> {
    const running = this.servers.get(fmu);
    if (running && running.child.exitCode === null && (await canConnect(running.port))) return running.port;

    const port = await freePort();
    const args = webAppArgs(fmu, port);
    this.log(`$ ${python} ${args.join(" ")}`);
    const child = cp.spawn(python, args, { cwd: path.dirname(fmu), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const tail = pipeLog(child, this.log, "[webapp]");
    const server = { child, port };
    this.servers.set(fmu, server);
    let failure: string | undefined;
    child.once("error", (err) => (failure = `could not start ${python}: ${err.message}`));
    child.once("exit", (code) => {
      this.log(`[webapp] ${path.basename(fmu)} exited with code ${code}`);
      failure ??= lastLine(tail()) || `the FMPy web app exited with code ${code}`;
      if (this.servers.get(fmu) === server) this.servers.delete(fmu);
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (failure) throw new Error(failure);
      if (await canConnect(port)) return port;
      await new Promise((r) => setTimeout(r, 200));
    }
    child.kill();
    throw new Error(`the FMPy web app did not start within ${timeoutMs / 1000} s`);
  }

  stopAll(): void {
    for (const server of this.servers.values()) server.child.kill();
    this.servers.clear();
  }
}
