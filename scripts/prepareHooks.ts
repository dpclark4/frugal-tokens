import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { childExitCode } from "./childExitCode.ts";

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

function resolvePrekCLI(): string | null {
  try {
    return fileURLToPath(
      new URL("./bin/prek.js", import.meta.resolve("@j178/prek/package.json")),
    );
  } catch {
    return null;
  }
}

function isInsideGitWorkTree(): boolean {
  const result = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 && result.stdout.trim() === "true";
}

if (
  !isTruthyEnv(process.env.CI) &&
  !isTruthyEnv(process.env.RAILWAY_ENVIRONMENT) &&
  !isTruthyEnv(process.env.RAILWAY_PROJECT_ID) &&
  isInsideGitWorkTree()
) {
  const prekCLI = resolvePrekCLI();
  if (prekCLI) {
    const result = spawnSync(
      process.execPath,
      [prekCLI, "install", "-t", "pre-commit", "-t", "pre-push"],
      { stdio: "inherit" },
    );
    if (result.error) {
      console.error(result.error.message);
      process.exitCode = 1;
    } else {
      process.exitCode = childExitCode(result.status, result.signal);
    }
  }
}
