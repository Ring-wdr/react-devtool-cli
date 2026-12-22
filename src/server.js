import process from "node:process";

import { normalizeError } from "./errors.js";
import { SessionServer } from "./session-server.js";
import { ensureSessionDir, writeStartupError } from "./session-store.js";

async function main() {
  // Options arrive through the environment because command lines are visible to every local user.
  const options = JSON.parse(process.env.RDT_SESSION_OPTIONS ?? "{}");
  delete process.env.RDT_SESSION_OPTIONS;
  const { sessionName } = options;
  if (!sessionName) {
    throw new Error("The session server is started by rdt and needs RDT_SESSION_OPTIONS.");
  }

  await ensureSessionDir(sessionName);
  const server = new SessionServer(options);

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
      await server.dispose();
      process.exit(0);
    });
  }

  try {
    await server.start();
  } catch (error) {
    // The parent process reads this file to report why the session did not start.
    await writeStartupError(sessionName, normalizeError(error, "session-start-failed").toJSON());
    await server.browser?.close().catch(() => {});
    throw error;
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
