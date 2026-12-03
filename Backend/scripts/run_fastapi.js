import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "../../");
const fastapiEntry = path.join(projectRoot, "fastapi_app.py");

function resolvePythonExecutable() {
  const isWin = process.platform === "win32";
  const venvDirs = [".venv", "venv", "learnenv"];

  for (const dir of venvDirs) {
    const candidate = isWin
      ? path.join(projectRoot, dir, "Scripts", "python.exe")
      : path.join(projectRoot, dir, "bin", "python");

    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return isWin ? "python" : "python3";
}

const pythonExe = resolvePythonExecutable();
console.log(`[fastapi] Starting ${fastapiEntry} using ${pythonExe}`);

const child = spawn(pythonExe, [fastapiEntry], {
  cwd: projectRoot,
  stdio: "inherit",
});

child.on("error", (err) => {
  console.error(`[fastapi] Failed to start Python (${pythonExe}):`, err.message);
  process.exit(1);
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
