import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { CliError, ensureUsage } from "./errors.js";

function sanitizeSessionName(name) {
  return String(name).trim().replace(/[^a-zA-Z0-9_-]+/g, "-");
}

export function createSessionName() {
  return `session-${Date.now().toString(36)}`;
}

export function getBaseDir() {
  return process.env.RDT_HOME
    ? path.join(path.resolve(process.env.RDT_HOME), "sessions")
    : path.join(process.cwd(), ".react-devtool-cli", "sessions");
}

export function getSessionPaths(name) {
  const sessionName = sanitizeSessionName(name);
  // An empty name would resolve to the directory that holds every session.
  ensureUsage(sessionName, "The session name is empty.", { code: "invalid-session-name" });
  const sessionDir = path.join(getBaseDir(), sessionName);

  return {
    sessionName,
    sessionDir,
    metadataPath: path.join(sessionDir, "metadata.json"),
    runtimePath: path.join(sessionDir, "runtime.json"),
    startupErrorPath: path.join(sessionDir, "startup-error.json"),
    logPath: path.join(sessionDir, "server.log"),
  };
}

export async function ensureSessionDir(name) {
  const paths = getSessionPaths(name);
  await fs.mkdir(paths.sessionDir, { recursive: true });
  return paths;
}

async function writeJsonFile(filePath, value) {
  // Metadata holds the session secret, so only the owner may read these files.
  // The rename keeps concurrent readers from seeing a half-written file.
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporaryPath, filePath);
}

export async function writeMetadata(name, metadata) {
  const paths = await ensureSessionDir(name);
  await writeJsonFile(paths.metadataPath, metadata);
}

export async function writeRuntime(name, runtime) {
  await writeJsonFile(getSessionPaths(name).runtimePath, runtime);
}

export async function writeStartupError(name, error) {
  const paths = await ensureSessionDir(name);
  await writeJsonFile(paths.startupErrorPath, error);
}

async function readJsonFile(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

export async function readMetadata(name) {
  const paths = getSessionPaths(name);
  try {
    return await readJsonFile(paths.metadataPath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
    throw new CliError(`Session "${paths.sessionName}" was not found.`, {
      code: "session-not-found",
      details: { sessionName: paths.sessionName, searchedIn: getBaseDir() },
    });
  }
}

export async function readStartupError(name) {
  try {
    return await readJsonFile(getSessionPaths(name).startupErrorPath);
  } catch {
    return null;
  }
}

export async function readRuntime(name) {
  try {
    return await readJsonFile(getSessionPaths(name).runtimePath);
  } catch {
    return null;
  }
}

export async function listSessionNames() {
  try {
    const entries = await fs.readdir(getBaseDir(), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

export async function removeSessionFiles(name) {
  await fs.rm(getSessionPaths(name).sessionDir, { recursive: true, force: true });
}
