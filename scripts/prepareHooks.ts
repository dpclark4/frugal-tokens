import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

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

function formatFailureDetail(
  error: Error | undefined,
  signal: NodeJS.Signals | null,
): string {
  if (error) {
    return `: ${error.message}`;
  }
  if (signal) {
    return ` (${signal})`;
  }
  return "";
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
    if (result.error || result.status !== 0) {
      const detail = formatFailureDetail(result.error, result.signal);
      console.warn(
        `Skipping Git hook setup${detail}. Run \`pnpm run setup\` to install hooks manually.`,
      );
    }
  }
}
