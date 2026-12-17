import { execFile } from "node:child_process";
import path from "node:path";

export function windowsPowerShellJson(command, { env = process.env, timeout } = {}) {
  const powershell = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  // PowerShell 7 puts its own modules on PSModulePath, which Windows PowerShell 5.1 cannot load.
  const inherited = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
  return new Promise((resolve, reject) => {
    execFile(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
      env: inherited,
      timeout,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) return reject(error);
      try {
        resolve(JSON.parse(stdout));
      } catch (parseError) {
        reject(parseError);
      }
    });
  });
}
