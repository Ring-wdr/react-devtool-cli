import http from "node:http";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { CliError, normalizeError } from "./errors.js";
import { checkExternalNodePlaywrightImport, loadPlaywright } from "./playwright-loader.js";
import { createRuntimeScript } from "./runtime-script.js";
import {
  buildSessionCapabilities,
  getSessionEndpoint,
  normalizeBrowserName,
  normalizeEngine,
  normalizeTransport,
} from "./session-model.js";
import { removeSessionFiles, writeMetadata, writeRuntime } from "./session-store.js";
import { SourceResolver } from "./source-map.js";

const DEFAULT_ACTION_TIMEOUT_MS = 10000;
const MAX_LOG_ENTRIES = 500;
const MAX_LOG_TEXT_LENGTH = 2000;

function buildHelperImportTarget(resolvedPath) {
  if (!resolvedPath || resolvedPath === "playwright" || resolvedPath === "playwright-core") {
    return null;
  }

  try {
    return pathToFileURL(resolvedPath).href;
  } catch {
    return null;
  }
}

function unwrapRuntimeResult(result) {
  if (result?.__rdtError) {
    throw new CliError(result.message, {
      code: result.code,
      details: result.details,
    });
  }

  return result;
}

function normalizeClickDeliveryMode(value) {
  if (value == null) {
    return "auto";
  }

  const normalized = String(value);
  if (normalized === "auto" || normalized === "playwright" || normalized === "dom") {
    return normalized;
  }

  throw new CliError(`Unsupported interact click delivery mode: ${normalized}`, {
    code: "unsupported-delivery-mode",
  });
}

function normalizeClickNth(value) {
  if (value == null) {
    return 0;
  }

  const numeric = Number(value);
  if (Number.isInteger(numeric) && numeric >= 0) {
    return numeric;
  }

  throw new CliError(`Invalid interact click nth index: ${value}`, {
    code: "invalid-click-nth",
  });
}

function hasInteractTarget(payload, command) {
  return Boolean(
    payload.selector
      || payload.role
      || payload.targetText !== undefined
      || (command === "click" && payload.text !== undefined),
  );
}

function cleanPlaywrightMessage(error) {
  const message = String(error?.message ?? error).replace(/\u001b\[[0-9;]*m/g, "");
  return message.split(/\n(?:Call log:|=+ logs =+|╔)/)[0].trim();
}

function isNavigationError(error) {
  return /Execution context was destroyed|Cannot find context|navigating/i.test(String(error?.message));
}

// Playwright errors carry no codes, so classify the ones a caller can act on.
export function classifyPlaywrightError(error, fallbackCode) {
  if (error instanceof CliError) {
    return error;
  }

  const message = cleanPlaywrightMessage(error);
  const [, serverVersion] = String(error?.message).match(/server version: (\S+)/) ?? [];
  const [, clientVersion] = String(error?.message).match(/client version: (\S+)/) ?? [];
  if (serverVersion && clientVersion) {
    return new CliError(`The Playwright server runs ${serverVersion}, but rdt uses ${clientVersion}. Their versions must match.`, {
      code: "playwright-version-mismatch",
      details: { serverVersion, clientVersion },
    });
  }
  if (/executable doesn't exist|is not found at|Failed to launch.*ENOENT|distribution '.*' is not found/i.test(message)) {
    return new CliError(message, { code: "browser-not-installed" });
  }
  if (/has been closed|Target closed|Target crashed|Page crashed/i.test(message)) {
    return new CliError(message, { code: "page-closed" });
  }
  return new CliError(message, { code: fallbackCode });
}

// Playwright only finds the browser build made for its own version, so the install command has to name it.
function describeMissingBrowser({ executablePath, channel }, browserName, version) {
  if (executablePath) {
    return "Check the path given with --executable-path or RDT_EXECUTABLE_PATH.";
  }
  if (channel) {
    return `Install ${channel}, or drop --channel to use Playwright's own browser.`;
  }
  return `Run \`npx playwright${version ? `@${version}` : ""} install ${browserName}\`, or use an installed browser with --channel chrome or --executable-path <path>.`;
}

async function findTargetPage(browser, targetUrl) {
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      if (!targetUrl || page.url().includes(targetUrl)) {
        return page;
      }
    }
  }

  return null;
}

function resolveBrowserType(playwright, browserName, transport) {
  const normalized = normalizeBrowserName(browserName, transport);
  const browserType = playwright[normalized];

  if (!browserType) {
    throw new CliError(`Playwright runtime does not provide browser: ${normalized}`, {
      code: "unsupported-browser",
    });
  }

  return { browserName: normalized, browserType };
}

function resolveContextOptions(playwright, options) {
  const contextOptions = {};

  if (options.device) {
    const device = playwright.devices?.[String(options.device)];
    if (!device) {
      throw new CliError(`Unknown Playwright device: ${options.device}`, {
        code: "invalid-device",
      });
    }
    Object.assign(contextOptions, device);
  }

  if (options.storageState) {
    contextOptions.storageState = String(options.storageState);
  }

  return contextOptions;
}

export class SessionServer {
  constructor(options) {
    this.options = options;
    this.sessionName = options.sessionName;
    this.secret = options.secret;
    this.transport = normalizeTransport(options.transport ?? options.mode);
    this.browserName = normalizeBrowserName(options.browser, this.transport);
    this.enginePreference = normalizeEngine(options.engine);
    this.timeoutMs = options.timeout;
    this.endpoint = getSessionEndpoint(this.transport, options);
    this.persistent = false;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.server = null;
    this.playwrightResolution = {
      source: "unresolved",
      resolvedPath: null,
    };
    this.logs = [];
    this.nextLogId = 1;
    this.disposing = false;
    this.sources = new SourceResolver((url) => this.fetchText(url));
  }

  async start() {
    await this.initializeBrowser();
    await this.ensureReactSettled();

    this.server = http.createServer((request, response) => {
      this.handleRequest(request, response).catch((error) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: normalizeError(error).toJSON() }));
      });
    });

    await new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });

    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : null;
    const runtime = await this.status();

    await writeMetadata(this.sessionName, {
      sessionName: this.sessionName,
      pid: process.pid,
      port,
      secret: this.secret,
      transport: this.transport,
      browserName: this.browserName,
      enginePreference: this.enginePreference,
      endpoint: this.endpoint,
      persistent: this.persistent,
      createdAt: new Date().toISOString(),
    });

    await writeRuntime(this.sessionName, runtime);
    this.exitWhenBrowserCloses();
  }

  async initializeBrowser() {
    const playwrightRuntime = await loadPlaywright();
    const { playwright } = playwrightRuntime;
    this.playwrightResolution = {
      source: playwrightRuntime.source,
      resolvedPath: playwrightRuntime.resolvedPath,
    };
    const runtimeScript = createRuntimeScript();
    const contextOptions = resolveContextOptions(playwright, this.options);

    if (this.transport === "open") {
      const { browserType } = resolveBrowserType(playwright, this.browserName, this.transport);
      const launchOptions = {
        headless: this.options.headless !== false,
        channel: this.options.channel,
        executablePath: this.options.executablePath ?? process.env.RDT_EXECUTABLE_PATH,
      };

      try {
        if (this.options.userDataDir) {
          this.context = await browserType.launchPersistentContext(String(this.options.userDataDir), {
            ...launchOptions,
            ...contextOptions,
          });
          this.persistent = true;
          this.browser = this.context.browser();
        } else {
          this.browser = await browserType.launch(launchOptions);
          this.context = await this.browser.newContext(contextOptions);
        }
      } catch (error) {
        const classified = classifyPlaywrightError(error, "browser-launch-failed");
        if (classified.code === "browser-not-installed") {
          classified.hint = describeMissingBrowser(launchOptions, this.browserName, playwrightRuntime.version);
        }
        throw classified;
      }

      this.applyTimeouts(this.context);
      await this.context.addInitScript({ content: runtimeScript });
      this.page = this.context.pages()[0] ?? await this.context.newPage();
      this.observePage();
      await this.navigate(() => this.page.goto(this.options.url, {
        waitUntil: "load",
        timeout: this.timeoutMs,
      }));
      return;
    }

    if (this.transport === "connect") {
      const { browserType } = resolveBrowserType(playwright, this.browserName, this.transport);
      try {
        this.browser = await browserType.connect(String(this.options.wsEndpoint));
      } catch (error) {
        throw classifyPlaywrightError(error, "connect-failed");
      }

      // Browser servers isolate their clients, so pages opened by someone else are usually out of reach.
      if (this.options.url) {
        this.context = await this.browser.newContext();
        this.applyTimeouts(this.context);
        await this.context.addInitScript({ content: runtimeScript });
        this.page = await this.context.newPage();
        this.observePage();
        await this.navigate(() => this.page.goto(this.options.url, { waitUntil: "load", timeout: this.timeoutMs }));
        return;
      }

      this.page = await findTargetPage(this.browser, this.options.targetUrl);
      if (!this.page) {
        throw new CliError("The Playwright server shares no matching page with this client.", {
          code: "page-not-found",
          hint: "Pass --url to open a new page there. Servers started with launchServer or run-server never share pages between clients; browser.bind() does.",
        });
      }

      this.context = this.page.context();
      this.applyTimeouts(this.context);
      await this.context.addInitScript({ content: runtimeScript });
      this.observePage();
      await this.navigate(() => this.page.reload({
        waitUntil: "load",
        timeout: this.timeoutMs,
      }));
      return;
    }

    if (this.transport === "attach") {
      try {
        this.browser = await playwright.chromium.connectOverCDP(String(this.options.cdpUrl));
      } catch (error) {
        throw classifyPlaywrightError(error, "cdp-attach-failed");
      }

      this.page = await findTargetPage(this.browser, this.options.targetUrl);
      if (!this.page) {
        throw new CliError("No matching page found for attach mode.", {
          code: "page-not-found",
        });
      }

      this.context = this.page.context();
      this.applyTimeouts(this.context);
      await this.context.addInitScript({ content: runtimeScript });
      this.observePage();
      await this.navigate(() => this.page.reload({
        waitUntil: "load",
        timeout: this.timeoutMs,
      }));
      return;
    }

    throw new CliError(`Unsupported transport: ${this.transport}`, { code: "unsupported-transport" });
  }

  applyTimeouts(context) {
    if (!this.timeoutMs) {
      return;
    }

    context.setDefaultTimeout(this.timeoutMs);
    context.setDefaultNavigationTimeout(this.timeoutMs);
  }

  observePage() {
    this.page.on("console", (message) => {
      const { url, lineNumber } = message.location();
      this.recordLog(message.type(), "console", message.text(), url ? `${url}:${lineNumber + 1}` : null);
    });
    this.page.on("pageerror", (error) => {
      this.recordLog("error", "exception", error?.stack || String(error), null);
    });
    this.page.on("framenavigated", (frame) => {
      if (frame === this.page.mainFrame()) {
        this.sources.clear();
      }
    });
  }

  recordLog(level, source, text, location) {
    this.logs.push({
      id: this.nextLogId,
      level,
      source,
      text: text.length > MAX_LOG_TEXT_LENGTH ? `${text.slice(0, MAX_LOG_TEXT_LENGTH)}[truncated]` : text,
      location,
      url: this.page.url(),
      timestamp: new Date().toISOString(),
    });
    this.nextLogId += 1;
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.shift();
    }
  }

  readLogs({ level = "all", since = 0, limit = 50 } = {}) {
    const levels = {
      error: new Set(["error", "assert"]),
      warning: new Set(["error", "assert", "warning"]),
    }[level];
    const matches = this.logs.filter((entry) => entry.id > since && (!levels || levels.has(entry.level)));
    const items = matches.slice(-limit);

    return {
      items,
      matchCount: matches.length,
      returnedCount: items.length,
      truncated: items.length < matches.length,
      nextSince: this.nextLogId - 1,
    };
  }

  // Leaving a daemon behind after its browser is gone would block the session name forever.
  exitWhenBrowserCloses() {
    const exit = async () => {
      if (!this.disposing) {
        await this.dispose();
        process.exit(0);
      }
    };
    this.browser?.on("disconnected", exit);
    if (this.transport === "open") {
      this.context.on("close", exit);
    }
  }

  async navigate(action) {
    try {
      await action();
    } catch (error) {
      throw classifyPlaywrightError(error, "navigation-failed");
    }
  }

  async fetchText(url) {
    const response = await this.context.request.get(url, { timeout: 5000, failOnStatusCode: false });
    return response.ok() ? response.text() : null;
  }

  async callRuntime(method, ...args) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return unwrapRuntimeResult(await this.page.evaluate((call) => {
          const runtime = window.__RDT_CLI_RUNTIME__;
          return runtime
            ? runtime[call.method](...call.args)
            : { __rdtError: true, code: "runtime-missing", message: "The rdt runtime is not installed on this page. Reload the page and try again." };
        }, { method, args }));
      } catch (error) {
        // A reload or hot update can land in the middle of a call; the new document gets the runtime again.
        if (attempt < 2 && isNavigationError(error)) {
          await this.page.waitForLoadState("load", { timeout: DEFAULT_ACTION_TIMEOUT_MS }).catch(() => {});
          continue;
        }
        throw classifyPlaywrightError(error, "page-evaluation-failed");
      }
    }
  }

  async pollUntil(check, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const result = await check();
      if (result) {
        return result;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async ensureReactSettled() {
    await this.pollUntil(async () => (await this.callRuntime("describeTree")).reactDetected, 5000);
  }

  async status() {
    const tree = await this.callRuntime("describeTree");
    const engineInfo = await this.callRuntime("getEngineInfo", this.enginePreference);
    return {
      sessionName: this.sessionName,
      transport: this.transport,
      browserName: this.browserName,
      enginePreference: this.enginePreference,
      selectedEngine: engineInfo.selectedEngine,
      availableEngines: engineInfo.availableEngines,
      recommendedEngine: engineInfo.recommendedEngine,
      engineFallback: engineInfo.engineFallback,
      endpoint: this.endpoint,
      persistent: this.persistent,
      target: this.page.url(),
      reactDetected: tree.reactDetected,
      roots: tree.roots,
      nodeCount: tree.nodeCount,
      title: await this.page.title(),
      errorCount: this.readLogs({ level: "error" }).matchCount,
      capabilities: buildSessionCapabilities({
        transport: this.transport,
        persistent: this.persistent,
      }),
    };
  }

  async changePage(action, navigate) {
    const since = this.nextLogId - 1;
    await this.navigate(navigate);
    await this.ensureReactSettled();
    const status = await this.status();
    const errors = this.readLogs({ level: "error", since, limit: 10 });
    return {
      action,
      ok: true,
      target: status.target,
      title: status.title,
      reactDetected: status.reactDetected,
      nodeCount: status.nodeCount,
      errorCount: errors.matchCount,
      errors: errors.items,
      runtimeWarnings: ["Snapshots, node ids, and profiles from before this navigation are no longer valid."],
    };
  }

  async doctor() {
    const runtimeDoctor = await this.callRuntime("doctor", this.enginePreference);
    const externalImport = checkExternalNodePlaywrightImport();
    const runtimeWarnings = runtimeDoctor.runtimeWarnings.slice();
    let helperScriptWarning = null;
    const helperImportTarget = buildHelperImportTarget(this.playwrightResolution.resolvedPath);
    const helperImportExample = helperImportTarget
      ? `const playwright = await import(${JSON.stringify(helperImportTarget)});`
      : null;

    if (!externalImport.ok) {
      helperScriptWarning = helperImportTarget
        ? "rdt can resolve Playwright for its own session, but standalone Node helper scripts may fail to import `playwright`. Use helperImportTarget from this doctor response, or set RDT_PLAYWRIGHT_PATH to a resolvable module entry."
        : "rdt can resolve Playwright for its own session, but standalone Node helper scripts may fail to import `playwright`. Run helper code from the repo, or set RDT_PLAYWRIGHT_PATH to a resolvable module entry.";
    }

    const checks = {
      ...runtimeDoctor.checks,
      interaction: {
        status: this.page ? "ok" : "failed",
        hasPageTarget: Boolean(this.page),
        supportsBuiltInInteract: Boolean(this.page),
      },
      playwrightRuntime: {
        status: this.playwrightResolution.source === "unresolved" ? "failed" : "ok",
        source: this.playwrightResolution.source,
        resolvedPath: this.playwrightResolution.resolvedPath,
      },
      externalNodeImport: {
        status: externalImport.status,
        canImportPlaywright: externalImport.ok,
        mode: externalImport.mode,
        code: externalImport.code || null,
        message: externalImport.message || null,
      },
    };

    // Whether unrelated Node scripts can import Playwright says nothing about this session, so it does not affect status.
    const statuses = [runtimeDoctor.status, checks.interaction.status, checks.playwrightRuntime.status];
    const status = statuses.includes("failed") ? "failed" : (statuses.includes("partial") ? "partial" : "ok");

    return {
      sessionName: this.sessionName,
      transport: this.transport,
      browserName: this.browserName,
      enginePreference: this.enginePreference,
      availableEngines: runtimeDoctor.availableEngines,
      selectedEngine: runtimeDoctor.selectedEngine,
      recommendedEngine: runtimeDoctor.recommendedEngine,
      engineFallback: runtimeDoctor.engineFallback,
      engineReasons: runtimeDoctor.engineReasons,
      devtoolsCapabilities: runtimeDoctor.devtoolsCapabilities,
      sourceCapability: runtimeDoctor.sourceCapability,
      target: this.page.url(),
      status,
      observationLevel: "observed",
      limitations: runtimeDoctor.limitations.concat([
        "external helper scripts may not resolve Playwright the same way as rdt",
      ]),
      runtimeWarnings,
      checks,
      rdtPlaywrightResolution: {
        source: this.playwrightResolution.source,
        resolvedPath: this.playwrightResolution.resolvedPath,
      },
      helperImportTarget,
      helperImportExample,
      externalNodeCanImportPlaywright: externalImport.ok,
      externalNodeImportCheck: externalImport.status,
      helperScriptWarning,
      recommendedWorkflow: runtimeDoctor.recommendedWorkflow || [
        "open a page that renders React, then run session doctor again",
      ],
      recommendedProfilerWorkflow: runtimeDoctor.recommendedProfilerWorkflow || [],
      recommendedCommitSelection: runtimeDoctor.recommendedCommitSelection || [],
      unsafeConclusions: runtimeDoctor.unsafeConclusions || [
        "external helper scripts will resolve Playwright exactly like rdt does",
      ],
      helperStrategy: externalImport.ok ? "standalone-helper-or-interact" : "prefer-built-in-interact-or-helperImportTarget",
    };
  }

  async ensureInteractivePage() {
    if (!this.page) {
      throw new CliError("The current session does not have an interactive page target.", {
        code: "page-not-found",
      });
    }

    return this.page;
  }

  async isProfilerActive() {
    return this.callRuntime("isProfilerActive").catch(() => false);
  }

  async clickLocatorDom(locator, timeoutMs) {
    await locator.waitFor({ state: "visible", timeout: timeoutMs });
    await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs });
    const clicked = await locator.evaluate((element) => {
      const ariaDisabled = element.getAttribute?.("aria-disabled");
      const disabled = typeof element.matches === "function" ? element.matches(":disabled") : false;
      if (disabled || ariaDisabled === "true") {
        return false;
      }

      if (typeof element.click === "function") {
        element.click();
        return true;
      }

      element.dispatchEvent(new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
      }));
      return true;
    });

    if (!clicked) {
      throw new CliError("Target element is disabled.", { code: "disabled-target" });
    }

    return "dom-click";
  }

  async clickLocator(locator, timeoutMs, requestedDelivery) {
    const profilerActive = await this.isProfilerActive();

    if (requestedDelivery === "playwright") {
      await locator.click({ timeout: timeoutMs, noWaitAfter: true });
      return {
        effectiveDelivery: "playwright",
        profilerActive,
        fallbackApplied: false,
      };
    }

    if (requestedDelivery === "dom") {
      return {
        effectiveDelivery: await this.clickLocatorDom(locator, timeoutMs),
        profilerActive,
        fallbackApplied: false,
      };
    }

    if (!profilerActive) {
      await locator.click({ timeout: timeoutMs, noWaitAfter: true });
      return {
        effectiveDelivery: "playwright",
        profilerActive,
        fallbackApplied: false,
      };
    }

    return {
      effectiveDelivery: await this.clickLocatorDom(locator, timeoutMs),
      profilerActive,
      fallbackApplied: true,
    };
  }

  buildInteractLocator(page, payload, command) {
    if (payload.selector) {
      return {
        locator: page.locator(String(payload.selector)),
        targetingStrategy: "selector",
        targetingResolution: "css-selector",
      };
    }

    if (command === "click" && payload.text !== undefined) {
      return {
        locator: page.getByText(String(payload.text)),
        targetingStrategy: "text",
        targetingResolution: "visible-text",
      };
    }

    if (command !== "click" && payload.targetText !== undefined) {
      return {
        locator: page.getByLabel(String(payload.targetText)),
        targetingStrategy: "target-text",
        targetingResolution: "label-control",
      };
    }

    if (payload.role) {
      return {
        locator: page.getByRole(String(payload.role), payload.name === undefined ? {} : { name: String(payload.name) }),
        targetingStrategy: "role",
        targetingResolution: "aria-role",
      };
    }

    throw new CliError(`Missing interact ${command} target.`, {
      code: `missing-${command}-target`,
    });
  }

  async resolveInteractTarget(page, payload, timeoutMs, command, { allowUntargeted = false } = {}) {
    if (!hasInteractTarget(payload, command)) {
      if (allowUntargeted) {
        return {
          locator: null,
          targetingStrategy: null,
          targetingResolution: null,
          matchCount: null,
          resolvedNth: null,
          strict: false,
        };
      }
    }

    const { locator, targetingStrategy, targetingResolution } = this.buildInteractLocator(page, payload, command);
    await locator.first().waitFor({ state: "attached", timeout: timeoutMs });

    const matchCount = await locator.count();
    const strict = Boolean(payload.strict);
    if (strict && matchCount !== 1) {
      throw new CliError(
        `Strict interact ${command} expected exactly one match for ${targetingStrategy}, but found ${matchCount}.`,
        { code: `interact-${command}-strict-mismatch` },
      );
    }

    const resolvedNth = strict ? 0 : normalizeClickNth(payload.nth);
    if (resolvedNth >= matchCount) {
      throw new CliError(
        `Interact ${command} match index ${resolvedNth} is out of range for ${targetingStrategy} with ${matchCount} matches.`,
        { code: `interact-${command}-index-out-of-range` },
      );
    }

    return {
      locator: locator.nth(resolvedNth),
      targetingStrategy,
      targetingResolution,
      matchCount,
      resolvedNth,
      strict,
    };
  }

  async waitForCondition(payload, timeoutMs) {
    const state = payload.state ?? "visible";
    const { selector, text, component } = payload;
    const label = component ?? selector ?? text;
    const startedAt = Date.now();

    try {
      if (component !== undefined) {
        const matched = await this.pollUntil(async () => {
          const count = await this.callRuntime("countComponents", component);
          return state === "hidden" ? count === 0 : count > 0;
        }, timeoutMs);
        if (!matched) {
          throw new Error("timeout");
        }
      } else {
        const locator = selector !== undefined ? this.page.locator(selector) : this.page.getByText(text);
        await locator.first().waitFor({ state, timeout: timeoutMs });
      }
    } catch (error) {
      const classified = classifyPlaywrightError(error, "wait-timeout");
      if (classified.code !== "wait-timeout") {
        throw classified;
      }
      throw new CliError(`"${label}" did not become ${state} within ${timeoutMs}ms.`, {
        code: "wait-timeout",
        details: { selector, text, component, state, recentErrors: this.readLogs({ level: "error", limit: 3 }).items },
      });
    }

    return {
      observationLevel: "observed",
      limitations: [],
      runtimeWarnings: [],
      action: "wait",
      ok: true,
      condition: { selector, text, component, state },
      waitedMs: Date.now() - startedAt,
    };
  }

  async interact(command, payload) {
    const timeoutMs = payload.timeoutMs ?? this.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    try {
      return await this.performInteraction(command, payload, timeoutMs);
    } catch (error) {
      const timedOut = error?.name === "TimeoutError";
      throw classifyPlaywrightError(error, timedOut ? "interact-timeout" : "interact-failed");
    }
  }

  async performInteraction(command, payload, timeoutMs) {
    const page = await this.ensureInteractivePage();

    if (command === "wait") {
      if (payload.ms === undefined) {
        return this.waitForCondition(payload, timeoutMs);
      }
      await page.waitForTimeout(payload.ms);
      return {
        observationLevel: "observed",
        limitations: [],
        runtimeWarnings: [],
        action: "wait",
        ok: true,
        waitedMs: payload.ms,
      };
    }

    const selector = payload.selector ? String(payload.selector) : null;
    const text = payload.text !== undefined ? String(payload.text) : null;
    const targetText = payload.targetText !== undefined ? String(payload.targetText) : null;
    const role = payload.role ? String(payload.role) : null;
    const resolvedTarget = await this.resolveInteractTarget(
      page,
      payload,
      timeoutMs,
      command,
      { allowUntargeted: command === "press" },
    );
    let locator = resolvedTarget.locator;
    let targetingStrategy = resolvedTarget.targetingStrategy;
    let targetingResolution = resolvedTarget.targetingResolution;
    let matchCount = resolvedTarget.matchCount;
    let resolvedNth = resolvedTarget.resolvedNth;
    let strict = resolvedTarget.strict;

    const targetedAction = Boolean(locator);
    const target = locator
      ? await locator.evaluate((element) => ({
          tagName: element.tagName.toLowerCase(),
          id: element.id || null,
          className: element.getAttribute("class") || null,
          textPreview: element.textContent ? element.textContent.slice(0, 80) : null,
        }))
      : null;
    let delivery = command;
    const runtimeWarnings = [];
    let requestedDelivery = null;
    let profilerActive = false;
    let fallbackApplied = false;

    if (command === "click") {
      requestedDelivery = normalizeClickDeliveryMode(payload.delivery);
      const clickResult = await this.clickLocator(locator, timeoutMs, requestedDelivery);
      delivery = clickResult.effectiveDelivery;
      profilerActive = clickResult.profilerActive;
      fallbackApplied = clickResult.fallbackApplied;
    } else if (command === "type") {
      await locator.focus({ timeout: timeoutMs });
      await locator.fill(String(payload.text), { timeout: timeoutMs });
      delivery = "fill";
    } else if (command === "press") {
      if (locator) {
        await locator.focus({ timeout: timeoutMs });
      }
      await page.keyboard.press(String(payload.key));
      delivery = "keyboard";
    } else {
      throw new CliError(`Unsupported interact action: ${command}`, { code: "unsupported-action" });
    }

    runtimeWarnings.push("Interact actions confirm dispatch only; verify post-action UI state with follow-up commands when profiling or large rerenders are active.");
    if (command === "click" && fallbackApplied) {
      runtimeWarnings.push("Profiler was active, so click used a DOM fallback instead of Playwright pointer input.");
    }
    if (command === "click" && requestedDelivery === "playwright" && profilerActive) {
      runtimeWarnings.push("Profiler is active and click delivery was forced to Playwright pointer input.");
    }
    if (command === "click" && requestedDelivery === "dom" && !profilerActive) {
      runtimeWarnings.push("Click delivery was forced to DOM dispatch even though profiler fallback was not required.");
    }
    if (command === "press" && !targetedAction) {
      runtimeWarnings.push("Untargeted press dispatches to the active page keyboard focus; supply --selector, --target-text, or --role when element targeting matters.");
    }

    const limitations = command === "click"
      ? ["interact click resolves a single locator match; without --strict, broader match sets may still require caller verification"]
      : targetedAction
        ? ["interact type/press resolves a single locator match; without --strict, broader match sets may still require caller verification"]
        : ["untargeted press uses the page keyboard directly and depends on the current browser focus state"];

    return {
      observationLevel: "observed",
      limitations,
      runtimeWarnings,
      action: command,
      ok: true,
      delivery,
      requestedDelivery,
      effectiveDelivery: delivery,
      profilerActive,
      fallbackApplied,
      targetingStrategy,
      targetingResolution,
      matchCount,
      resolvedNth,
      strict,
      selector,
      textQuery: text,
      targetText,
      role,
      target,
      key: payload.key ? String(payload.key) : null,
      textLength: command === "type" && payload.text != null ? String(payload.text).length : null,
    };
  }

  async ensureReactDetected() {
    const tree = await this.callRuntime("describeTree");
    if (!tree.reactDetected) {
      throw new CliError("The current page does not expose a React fiber tree.", {
        code: "not-react-app",
        details: { target: this.page.url(), recentErrors: this.readLogs({ level: "error", limit: 3 }).items },
      });
    }
  }

  async resolveLocations(result) {
    if (!result) {
      return result;
    }
    const [source, definedIn] = await Promise.all([
      this.sources.resolve(result.source),
      this.sources.resolve(result.definedIn),
    ]);
    return { ...result, source, definedIn };
  }

  async handleRequest(request, response) {
    if (request.method !== "POST" || request.url !== "/command") {
      response.writeHead(404);
      response.end();
      return;
    }

    if (request.headers["x-rdt-session-secret"] !== this.secret) {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "forbidden", message: "Invalid session secret." } }));
      return;
    }

    const body = await new Promise((resolve, reject) => {
      let data = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        data += chunk;
      });
      request.on("end", () => resolve(data));
      request.on("error", reject);
    });

    const { action, payload } = JSON.parse(body || "{}");
    const result = await this.execute(action, payload || {});

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, result }));

    if (action !== "session.close") {
      this.refreshRuntime().catch(() => {});
    }
  }

  async refreshRuntime() {
    await writeRuntime(this.sessionName, await this.status());
  }

  async execute(action, payload) {
    const engine = this.enginePreference;

    switch (action) {
      case "session.status":
        return this.status();
      case "session.doctor":
        return this.doctor();
      case "session.close":
        return this.close();
      case "page.logs":
        return this.readLogs(payload);
      case "page.reload":
        return this.changePage("reload", () => this.page.reload({ waitUntil: "load", timeout: payload.timeoutMs ?? this.timeoutMs }));
      case "page.goto": {
        const url = new URL(payload.url, this.page.url()).href;
        return this.changePage("goto", () => this.page.goto(url, { waitUntil: "load", timeout: payload.timeoutMs ?? this.timeoutMs }));
      }
      case "tree.get":
        return this.callRuntime("collectTree", engine);
      case "interact.click":
        return this.interact("click", payload);
      case "interact.type":
        return this.interact("type", payload);
      case "interact.press":
        return this.interact("press", payload);
      case "interact.wait":
        return this.interact("wait", payload);
      default:
        return this.executeReactAction(action, payload, engine);
    }
  }

  async executeReactAction(action, payload, engine) {
    const actions = {
      "tree.stats": () => this.callRuntime("treeStats", payload.top, engine),
      "tree.outline": () => this.callRuntime("treeOutline", { ...payload, preferredEngine: engine }),
      "node.inspect": async () => this.resolveLocations(
        await this.callRuntime("inspectNode", payload.nodeId, payload.snapshotId, payload.commitId, engine),
      ),
      "node.search": () => this.callRuntime("searchNodes", payload.query, payload.snapshotId, engine, payload.structured, payload.limit),
      "node.highlight": () => this.callRuntime("highlightNode", payload.nodeId, payload.snapshotId, engine),
      "node.pick": async () => {
        const picked = await this.callRuntime("pickNode", payload.timeoutMs, engine);
        if (!picked) {
          throw new CliError("No React element was picked.", { code: "pick-timeout" });
        }
        return this.resolveLocations(picked);
      },
      "source.reveal": async () => {
        const revealed = await this.callRuntime("revealSource", payload.nodeId, payload.snapshotId, payload.commitId, engine, payload.structured);
        return payload.structured ? this.resolveLocations(revealed) : this.sources.resolve(revealed);
      },
      "profiler.start": () => this.callRuntime("startProfiler", payload.profileId, engine),
      "profiler.stop": () => this.callRuntime("stopProfiler"),
      "profiler.export": () => this.callRuntime("exportProfiler", payload.profileId),
      "profiler.profile": () => this.callRuntime("profilerProfile", payload.profileId),
      "profiler.summary": () => this.callRuntime("profilerSummary"),
      "profiler.report": () => this.callRuntime("profilerReport", payload.profileId, payload.limit),
      "profiler.commits": () => this.callRuntime("profilerCommits"),
      "profiler.commit": () => this.callRuntime("profilerCommit", payload.commitId, payload.limit),
      "profiler.ranked": () => this.callRuntime("profilerRanked", payload.commitId, payload.limit),
      "profiler.flamegraph": () => this.callRuntime("profilerFlamegraph", payload.commitId),
    };

    const run = actions[action];
    if (!run) {
      throw new CliError(`Unsupported action: ${action}`, { code: "unsupported-action" });
    }

    await this.ensureReactDetected();
    return run();
  }

  async close() {
    const result = { closed: true, sessionName: this.sessionName };
    setTimeout(async () => {
      await this.dispose();
      process.exit(0);
    }, 50);
    return result;
  }

  async dispose() {
    if (this.disposing) {
      return;
    }
    this.disposing = true;
    await removeSessionFiles(this.sessionName);

    if (this.server) {
      const closed = new Promise((resolve) => this.server.close(resolve));
      this.server.closeAllConnections();
      await closed;
    }

    // rdt only owns the browser it launched. For attached browsers, close() merely drops the connection.
    if (this.browser) {
      await this.browser.close().catch(() => {});
    } else {
      await this.context?.close().catch(() => {});
    }
  }
}
