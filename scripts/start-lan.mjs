import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

function resolvePort(raw) {
  if (raw === undefined || String(raw).trim() === "") return 3000;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  console.warn(`[start-lan] 无效端口 PORT="${raw}"，已回退至默认端口 3000。`);
  return 3000;
}

function readDotEnvFile(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  try {
    const content = fs.readFileSync(filePath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) vars[key] = val;
    }
  } catch {
    // Ignore unreadable env file; Next.js handles actual loading
  }
  return vars;
}

function resolveEffectiveEnv() {
  const envBase = readDotEnvFile(path.join(repoRoot, ".env"));
  const envProd = readDotEnvFile(path.join(repoRoot, ".env.production"));
  const envLocal = readDotEnvFile(path.join(repoRoot, ".env.local"));
  const envProdLocal = readDotEnvFile(
    path.join(repoRoot, ".env.production.local"),
  );
  const mergedFiles = { ...envBase, ...envProd, ...envLocal, ...envProdLocal };
  const getVar = (key) => {
    const fromProc = process.env[key];
    if (fromProc !== undefined && fromProc.trim() !== "") {
      return { value: fromProc.trim(), source: "系统环境变量" };
    }
    const fromFile = mergedFiles[key];
    if (fromFile !== undefined && fromFile.trim() !== "") {
      return { value: fromFile.trim(), source: ".env.local / .env" };
    }
    return { value: "", source: null };
  };
  return { getVar };
}

const PORT = resolvePort(process.env.PORT);

function isPrivateLanIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function detectLanIpv4() {
  const nets = os.networkInterfaces();
  const preferred = [];
  const secondary = [];

  for (const [ifaceName, list] of Object.entries(nets)) {
    if (!list) continue;
    const lowerName = ifaceName.toLowerCase();
    const isLikelyVirtual =
      lowerName.includes("mihomo") ||
      lowerName.includes("clash") ||
      lowerName.includes("tun") ||
      lowerName.includes("tap") ||
      lowerName.includes("vethernet") ||
      lowerName.includes("wsl") ||
      lowerName.includes("docker") ||
      lowerName.includes("vmware") ||
      lowerName.includes("virtualbox") ||
      lowerName.includes("vboxnet") ||
      lowerName.includes("vmnet") ||
      lowerName.includes("tailscale") ||
      lowerName.startsWith("br-") ||
      lowerName.startsWith("veth") ||
      lowerName.startsWith("virbr");

    for (const addr of list) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (!isPrivateLanIpv4(addr.address)) continue;

      if (!isLikelyVirtual) {
        preferred.push(addr.address);
      } else {
        secondary.push(addr.address);
      }
    }
  }

  return preferred[0] ?? secondary[0] ?? "127.0.0.1";
}

const lanIp = detectLanIpv4();
const { getVar } = resolveEffectiveEnv();
const apiKeyInfo = getVar("GEMINI_API_KEY");
const mockModeInfo = getVar("MOCK_MODE");
const mockMode = mockModeInfo.value === "true";

console.log("\n==================================================");
console.log("  BioLens Agent 局域网服务启动中");
console.log("--------------------------------------------------");
console.log(`  手机局域网访问 : http://${lanIp}:${PORT}`);
console.log(`  本机电脑访问   : http://localhost:${PORT}`);
console.log(
  `  GEMINI_API_KEY : ${
    apiKeyInfo.value
      ? `已从${apiKeyInfo.source}加载`
      : "未检测到（请在系统环境变量或 .env.local 中配置）"
  }`,
);
console.log(`  MOCK_MODE      : ${mockMode ? "true (离线演示)" : "false (真实模型)"}`);
console.log("==================================================\n");

const nextBin = require.resolve("next/dist/bin/next");
const child = spawn(
  process.execPath,
  [nextBin, "start", "-H", "0.0.0.0", "-p", String(PORT)],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  },
);

const forwardSignal = (signal) => {
  if (!child.killed) {
    child.kill(signal);
  }
};
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.on("error", (err) => {
  console.error("[start-lan] 启动 Next.js 服务失败:", err.message);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 0);
});
