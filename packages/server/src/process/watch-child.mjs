import { execFile, spawn } from "node:child_process";

const [command, ...args] = process.argv.slice(2);
let target;
let stopping = false;

function stopWindows(pid) {
  const killer = execFile("taskkill", ["/PID", String(pid), "/T", "/F"], {
    timeout: 5000,
    windowsHide: true,
  }, (error) => {
    if (!error) process.exit();
    if (pid !== process.pid) {
      stopWindows(process.pid);
      return;
    }
    // Keep the recorded watcher observable if Windows did not confirm cleanup.
    setInterval(() => {}, 60_000);
  });
  killer.stdin.end();
}

function stop() {
  if (stopping) return;
  stopping = true;
  if (!target?.pid) {
    process.exit();
  }
  if (process.platform === "win32") {
    // Target the live subtree first so taskkill runs outside the tree it kills.
    stopWindows(target.exitCode === null && target.signalCode === null ? target.pid : process.pid);
    return;
  }

  process.kill(-process.pid, "SIGTERM");
  setTimeout(() => process.kill(-process.pid, "SIGKILL"), 250);
}

function report(result) {
  if (!process.connected) {
    stop();
    return;
  }
  process.send(result, (error) => {
    // While connected, let the daemon verify taskkill against this live root.
    if (error || process.platform !== "win32") stop();
  });
}

process.on("disconnect", stop);
if (process.platform !== "win32") process.on("SIGTERM", stop);
process.once("message", (message) => {
  if (message?.type !== "start" || !process.connected || stopping) return;
  target = spawn(command, args, { stdio: "inherit", windowsHide: true, shell: false,
    windowsVerbatimArguments: message.windowsVerbatimArguments });
  target.once("error", ({ code, message }) => report({ type: "error", code, message }));
  target.once("exit", (code, signal) => report({ type: "exit", code, signal }));
});
