import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { envForDetachedSpawn, findDshHome } from "./core.js";

const encoded = process.env.DSH_HAPPY_RESTART;
if (!encoded) process.exit(1);

let info;
try {
  info = JSON.parse(encoded);
} catch {
  process.exit(1);
}

const port = Number(info.port) || 3080;
const host = typeof info.host === "string" && info.host ? info.host : "127.0.0.1";

function portFree() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(true));
  });
}

function killOldServer() {
  const pid = Number(info.pid);
  if (!pid || pid === process.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
}

function openBrowser(url) {
  if (!url) return;
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/d", "/s", "/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    return;
  }
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  spawn(opener, [url], { detached: true, stdio: "ignore" }).unref();
}

async function waitFree() {
  for (let i = 0; i < 40; i++) {
    if (await portFree()) return true;
    if (i === 8) killOldServer();
    await new Promise((r) => setTimeout(r, 120));
  }
  killOldServer();
  for (let i = 0; i < 40; i++) {
    if (await portFree()) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

const ok = await waitFree();
if (!ok) process.exit(1);

// 新进程的输出写进文件，不接管道：本 helper 很快退出，管道一断新进程下次写日志就 EPIPE 退出，
// 3080 上什么都不剩。旧进程 stdout 是文件时接着写同一个文件，新 token 链接仍在原处。
function openChildLog() {
  const candidates = [];
  if (typeof info.logPath === "string" && info.logPath) candidates.push(info.logPath);
  try {
    candidates.push(path.join(findDshHome(), "dsh-breach", "logs", "web-restart-child.log"));
  } catch { /* 找不到主目录就退到临时目录 */ }
  candidates.push(path.join(process.env.TMPDIR || "/tmp", "dsh-breach-web-restart.log"));
  for (const file of candidates) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, "a");
      return { fd, file, offset: fs.fstatSync(fd).size };
    } catch { /* 试下一个 */ }
  }
  return null;
}

// 旧页面的 token 在新进程里无效，只刷新会打不开，所以按日志里的新地址打开浏览器。
function readNewUrl(log) {
  try {
    const size = fs.statSync(log.file).size;
    if (size <= log.offset) return "";
    const buf = Buffer.alloc(size - log.offset);
    const rfd = fs.openSync(log.file, "r");
    try { fs.readSync(rfd, buf, 0, buf.length, log.offset); } finally { fs.closeSync(rfd); }
    const match = buf.toString("utf8").match(/dsh web:\s+(https?:\/\/\S+)/);
    return match ? match[1].replace(/[),.;]+$/, "") : "";
  } catch {
    return "";
  }
}

const log = openChildLog();
const child = spawn(info.execPath, info.argv, {
  detached: true,
  stdio: log ? ["ignore", log.fd, log.fd] : "ignore",
  cwd: info.cwd || process.cwd(),
  env: envForDetachedSpawn(),
  windowsHide: true,
  shell: false,
});
child.on("error", () => process.exit(1));
child.unref();
if (log) fs.closeSync(log.fd);
const wantBrowser = info.openBrowser !== false;
if (wantBrowser && log) {
  const started = Date.now();
  let url = "";
  while (!url && Date.now() - started < 20000) {
    await new Promise((r) => setTimeout(r, 200));
    url = readNewUrl(log);
  }
  openBrowser(url);
} else {
  // 等子进程真正起来再退出，避免端口未监听时父链误判失败又拉一把。
  await new Promise((r) => setTimeout(r, 1500));
}
process.exit(0);
