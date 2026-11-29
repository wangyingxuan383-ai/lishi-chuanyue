import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyRuntime } from "./artifacts.mjs";

const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(await fs.readFile(path.join(hostRoot, "upstream-lock.json"), "utf8"));
export const UPSTREAM = Object.freeze({ commit: lock.commit, version: lock.codingAgentVersion, node: lock.nodeVersion });

const verifiedRuntimes = new Map();

/** The packaged runtime ships its own Node and must match exactly; a development checkout accepts the
 * same major version at or above the locked one, so a patch update does not break every test (R43 B1). */
export function nodeVersionAccepted(actual, locked, packaged) {
  if (packaged) return actual === `v${locked}`;
  const parse = (v) => String(v).replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [parse(actual), parse(locked)];
  if (a[0] !== b[0]) return false;
  for (let i = 1; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

export async function loadPiSdk() {
  // These are process-local Pi controls, never system configuration. LLM calls
  // remain enabled; catalog refresh and install telemetry do not.
  process.env.PI_OFFLINE = "1";
  process.env.PI_TELEMETRY = "0";
  const packagedDirectory = path.dirname(hostRoot);
  const isPackaged = await fs.access(path.join(packagedDirectory, "manifest.json")).then(() => true, () => false);
  if (!nodeVersionAccepted(process.version, lock.nodeVersion, isPackaged)) {
    throw new Error(isPackaged ? `Node ${lock.nodeVersion} is required` : `Node ${lock.nodeVersion} or a later ${lock.nodeVersion.split(".")[0]}.x is required`);
  }
  const directory = path.resolve(process.env.LISHI_PI_RUNTIME_DIR ?? (isPackaged ? packagedDirectory : path.join(hostRoot, ".cache/runtime")));
  const cacheKey = `${directory}:${lock.commit}:${lock.codingAgentVersion}:${lock.nodeVersion}`;
  let verification = verifiedRuntimes.get(cacheKey);
  if (!verification) {
    verification = verifyRuntime(directory, lock).catch((error) => {
      verifiedRuntimes.delete(cacheKey);
      throw error;
    });
    verifiedRuntimes.set(cacheKey, verification);
  }
  await verification;
  const [sdk, ai] = await Promise.all([
    import(pathToFileURL(path.join(directory, "pi/dist/bundle/index.js")).href),
    import(pathToFileURL(path.join(directory, "memory-credentials.mjs")).href),
  ]);
  return { ...sdk, InMemoryCredentialStore: ai.InMemoryCredentialStore };
}
