// Local UI development only. Nothing in src imports this launcher.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

const file = fileURLToPath(import.meta.url);
const root = dirname(dirname(file));
const host = "127.0.0.1";

async function serve(dir) {
  const { default: next } = await import("next");
  const app = next({ dev: true, webpack: true, dir, hostname: host });
  await app.prepare();
  const handle = app.getRequestHandler();
  const server = createServer((req, res) => {
    if (
      req.headers.host !== host + ":" + server.address().port ||
      !["GET", "HEAD"].includes(req.method) ||
      /^\/(?:api(?:\/|$)|_next\/image(?:\?|\/|$))/.test(req.url)
    ) {
      res.writeHead(403).end();
      return;
    }
    handle(req, res);
  });
  server.listen(0, host, () => process.send({ port: server.address().port }));
  process.on("disconnect", () => process.exit());
}

async function launch(smoke) {
  const { chromium } = await import("@playwright/test");
  const { fixture, profiles } = await import("../e2e/fixtures.ts");
  const cache = join(root, ".watchnest-fixtures");
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(cache, "fixture-ui-"));
  let child, browser, context, input;
  const interrupted = () => (input ? input.close() : child?.kill());
  try {
    // Only copy display code and static assets. No route handlers, backend,
    // environment files, middleware, migrations or deployment configuration.
    const excluded = ["src/app/api", "src/lib/server", "src/lib/supabase"];
    for (const name of [
      "src/app",
      "src/components",
      "src/types",
      "src/lib",
      "public",
      "package.json",
      "tsconfig.json",
      "postcss.config.mjs",
      "tailwind.config.ts",
    ]) {
      await cp(join(root, name), join(dir, name), {
        recursive: true,
        filter: (path) => !excluded.some((entry) => path === join(root, entry)),
      });
    }
    await writeFile(
      join(dir, "next.config.mjs"),
      "export default {devIndicators:false};\n",
    );
    child = spawn(process.execPath, [file, "--serve", dir], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        NEXT_TELEMETRY_DISABLED: "1",
        NODE_ENV: "development",
      },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", interrupted);
    const ready = new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", () =>
        reject(new Error("Local fixture server exited")),
      );
    });
    const { port } = await ready;
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw Error("Invalid fixture port");
    const origin = "http://" + host + ":" + port;
    const executablePath = smoke
      ? await (await import("./browser-runtime.mjs")).browserRuntime()
      : undefined;
    browser = await chromium.launch({ headless: smoke, executablePath });
    async function open(name) {
      const parent = name === "parent";
      const profile = profiles.find(
        (item) => item.display_name.toLowerCase() === name,
      );
      if (!parent && !profile) {
        console.log("Choose parent, miri, ari, benny, eli, or quit.");
        return;
      }
      await context?.close();
      context = await browser.newContext({ serviceWorkers: "block" });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.origin === origin &&
          !url.pathname.startsWith("/api/") &&
          ["GET", "HEAD"].includes(route.request().method())
          ? route.continue()
          : route.abort();
      });
      await context.routeWebSocket(/.*/, (socket) => {
        const url = new URL(socket.url());
        if (
          url.origin === "ws://" + host + ":" + port &&
          url.pathname === "/_next/hmr"
        )
          socket.connectToServer();
        else socket.close();
      });
      const page = await context.newPage();
      // The first navigation compiles the local UI from a fresh source snapshot.
      page.setDefaultNavigationTimeout(120_000);
      page.setDefaultTimeout(45_000);
      if (smoke) {
        page.on("pageerror", (error) => console.error(error.message));
        page.on("console", (message) => {
          if (message.type() === "error") console.error(message.text());
        });
        page.on("response", (response) => {
          if (response.status() >= 400)
            console.error(response.status(), new URL(response.url()).pathname);
        });
      }
      await fixture(page, parent ? "parent" : "child", "standard", profile);
      await page.route(origin + "/api/child/session-access", (route) =>
        route.fulfill({
          json: {
            session_access: {
              enabled: false,
              allowed: true,
              state: "unlimited",
              revision: 0,
              serverNow: new Date().toISOString(),
            },
          },
        }),
      );
      await page.goto(
        origin +
          (parent
            ? "/parent/dashboard"
            : "/watch/profile/" + profile.id + "/home"),
        { waitUntil: "domcontentloaded" },
      );
      return page;
    }
    if (smoke) {
      // The bare server rejects API requests even outside the mocked browser.
      assert.equal((await fetch(origin + "/api/session")).status, 403);
      for (const name of ["parent", "ari", "miri", "parent"]) {
        const page = await open(name);
        await page
          .getByRole("heading", {
            name: name === "parent" ? "Family overview" : "Your library",
            exact: true,
          })
          .waitFor();
        if (name !== "parent") {
          await page
            .getByText(
              name === "ari" ? "3 videos to explore" : "0 videos to explore",
              { exact: true },
            )
            .waitFor();
        }
        console.log("Rendered synthetic view:", name);
      }
      return;
    }
    input = createInterface({ input: process.stdin, output: process.stdout });
    browser.once("disconnected", () => input.close());
    console.log(
      "Synthetic UI only. Type parent, miri, ari, benny, eli, or quit.",
    );
    await open("parent");
    for await (const line of input) {
      if (line.trim().toLowerCase() === "quit") break;
      await open(line.trim().toLowerCase());
    }
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    input?.close();
    try {
      await browser?.close();
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }
}

if (
  process.env.VERCEL ||
  process.env.NODE_ENV === "production" ||
  process.env.CI
) {
  throw Error(
    "The UI fixture launcher requires a local development workstation.",
  );
}
if (
  process.argv[2] === "--serve" &&
  process.send &&
  process.argv[3] === process.cwd() &&
  process.cwd().startsWith(join(root, ".watchnest-fixtures", "fixture-ui-"))
) {
  await serve(process.cwd());
} else if (process.argv.length === 2 && process.stdin.isTTY) {
  await launch(false);
} else if (process.argv.length === 3 && process.argv[2] === "--smoke") {
  await launch(true);
} else {
  throw Error("Run npm run dev:fixtures from an interactive local terminal.");
}
