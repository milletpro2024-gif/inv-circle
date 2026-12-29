// Local production-mode run for benchmarking against the seeded PGlite data (dev secrets allowed explicitly).
import { spawn } from "node:child_process";
const env = { ...process.env, NODE_ENV: "production", IC_ALLOW_DEV_SECRETS: "true", IC_ALLOW_LOCAL_STORAGE: "true", APP_URL: "http://localhost:3001" };
spawn(process.platform === "win32" ? "npx.cmd" : "npx", ["next", "start", "-p", "3001"], { stdio: "inherit", env, shell: process.platform === "win32" });
