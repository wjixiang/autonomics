const { execFile, spawn } = require("node:child_process");
const { constants } = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const workspaceApps = ["terminal", "vscode", "rstudio"];

async function findExecutable(candidates) {
  const directories = (process.env.PATH ?? "").split(path.delimiter).filter(dir => path.isAbsolute(dir));
  for (const candidate of candidates) {
    const paths = path.isAbsolute(candidate) ? [candidate] : directories.map(dir => path.join(dir, candidate));
    for (const executable of paths) {
      try {
        await fs.access(executable, constants.X_OK);
        if ((await fs.stat(executable)).isFile()) return executable;
      } catch {
        // Continue looking through the installation locations and PATH.
      }
    }
  }
}

function launch(executable, args, cwd, overrides = {}) {
  const env = { ...process.env, ...overrides };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

async function openTerminal(root, file) {
  if (process.platform === "darwin") {
    if (/[\x00-\x1f\x7f]/.test(root) || (file && /[\x00-\x1f\x7f]/.test(file))) {
      throw new Error("Terminal does not support control characters in file paths.");
    }
    await promisify(execFile)("/usr/bin/osascript", [
      "-e", "on run argv",
      "-e", 'set commandText to "cd " & quoted form of (item 1 of argv)',
      "-e", 'if (count of argv) > 1 then set commandText to commandText & " && LESSSECURE=1 /usr/bin/less -- " & quoted form of (item 2 of argv)',
      "-e", 'tell application "Terminal"',
      "-e", "do script commandText",
      "-e", "activate",
      "-e", "end tell",
      "-e", "end run",
      root, ...(file ? [file] : []),
    ], { timeout: 30000 });
    return;
  }
  if (process.platform === "win32") {
    const terminal = await findExecutable(["wt.exe"]);
    if (!terminal) throw new Error("Windows Terminal was not found on PATH.");
    // Pass paths as data inside the fixed PowerShell command. Windows Terminal
    // itself interprets semicolons in its arguments as command separators.
    const literal = value => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value).toString("base64")}'))`;
    const script = `Set-Location -LiteralPath (${literal(root)})`
      + (file ? `; Get-Content -LiteralPath (${literal(file)}) | Out-Host -Paging` : "");
    const command = Buffer.from(script, "utf16le").toString("base64");
    const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await launch(terminal, ["new-tab", powershell, "-NoLogo", "-NoProfile", "-NoExit", "-EncodedCommand", command], root);
    return;
  }
  const terminal = await findExecutable(["gnome-terminal", "konsole", "xfce4-terminal", "x-terminal-emulator", "xterm"]);
  if (!terminal) throw new Error("No supported terminal application was found on PATH.");
  const name = path.basename(terminal);
  const args = name === "gnome-terminal" || name === "konsole" || name === "xfce4-terminal"
    ? [`--working-directory=${root}`] : [];
  if (file) {
    const pager = await findExecutable(["less"]);
    if (!pager) throw new Error("Install less to open files in the terminal.");
    args.push(name === "gnome-terminal" ? "--" : name === "xfce4-terminal" ? "-x" : "-e", pager, "--", file);
  }
  await launch(terminal, args, root, { LESSSECURE: "1" });
}

async function openVSCode(root, file) {
  const candidates = [process.platform === "win32" ? "Code.exe" : "code"];
  if (process.platform === "darwin") {
    candidates.push("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      path.join(os.homedir(), "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"));
  } else if (process.platform === "win32") {
    const folders = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"),
      process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
    candidates.push(...folders.map(dir => path.join(dir, "Microsoft VS Code", "Code.exe")));
    const directories = (process.env.PATH ?? "").split(path.delimiter).filter(dir => path.isAbsolute(dir));
    candidates.push(...directories.filter(dir => path.basename(dir).toLowerCase() === "bin")
      .map(dir => path.join(path.dirname(dir), "Code.exe")));
  }
  const code = await findExecutable(candidates);
  if (!code) throw new Error("Visual Studio Code was not found. Install it or add its executable to PATH.");
  await launch(code, ["--new-window", root, ...(file ? [file] : [])], root);
}

async function openRStudio(root, file) {
  const candidates = [process.platform === "win32" ? "rstudio.exe" : "rstudio"];
  if (process.platform === "darwin") {
    candidates.push("/Applications/RStudio.app/Contents/MacOS/RStudio",
      path.join(os.homedir(), "Applications/RStudio.app/Contents/MacOS/RStudio"));
  } else if (process.platform === "win32") {
    const folders = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
    candidates.push(...folders.flatMap(dir => [
      path.join(dir, "RStudio", "rstudio.exe"),
      path.join(dir, "RStudio", "bin", "rstudio.exe"),
    ]));
  }
  const rstudio = await findExecutable(candidates);
  if (!rstudio) throw new Error("RStudio Desktop was not found. Install it or add its executable to PATH.");

  const projects = (await fs.readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.rproj$/i.test(entry.name))
    .map(entry => entry.name)
    .sort();
  const projectName = projects.find(name => name.toLowerCase() === `${path.basename(root).toLowerCase()}.rproj`)
    ?? projects[0];
  const project = file && /\.rproj$/i.test(file) ? file : projectName && path.join(root, projectName);
  // RStudio processes the file first. The project or directory then establishes
  // the session context, including when the file lives in a subdirectory.
  const args = file && file !== project ? [file] : [];
  args.push(project || root);
  await launch(rstudio, args, root, { RS_INITIAL_PROJECT: project || "none", RS_INITIAL_WD: root });
}

async function openWorkspaceApp(action, root, file) {
  switch (action) {
    case "terminal": return openTerminal(root, file);
    case "vscode": return openVSCode(root, file);
    case "rstudio": return openRStudio(root, file);
    default: throw new Error("Unsupported workspace application.");
  }
}

module.exports = { openWorkspaceApp, workspaceApps };
