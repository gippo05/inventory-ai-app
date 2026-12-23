import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, resolve } from "node:path";
import postgres from "postgres";

function removeGeneratedE2eDirectory(path: string) {
  const workspace = resolve(process.cwd());
  const target = resolve(path);
  if (dirname(target) !== workspace || basename(target) !== ".next-e2e") {
    throw new Error("Refusing to remove an unexpected E2E build directory");
  }
  rmSync(target, { recursive: true, force: true });
}

function localStatus(): Record<string, string> {
  const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "npx";
  const args = process.platform === "win32"
    ? ["/d", "/s", "/c", "npx.cmd --no-install supabase status -o env"]
    : ["--no-install", "supabase", "status", "-o", "env"];
  const output = execFileSync(command, args, { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return Object.fromEntries(output.split(/\r?\n/u).flatMap((line) => {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/u);
    if (!match) return [];
    const raw = match[2]?.trim() ?? "";
    return [[match[1], raw.replaceAll(/^"|"$/gu, "")]];
  }));
}

function runPlaywright(environment: NodeJS.ProcessEnv): Promise<number> {
  const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "npx";
  const args = process.platform === "win32"
    ? ["/d", "/s", "/c", "npx.cmd playwright test"]
    : ["playwright", "test"];
  return new Promise((resolveExit, reject) => {
    const child = spawn(command, args, { cwd: process.cwd(), env: environment, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code ?? 1));
  });
}

function buildApplication(environment: NodeJS.ProcessEnv) {
  const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "npm";
  const args = process.platform === "win32"
    ? ["/d", "/s", "/c", "npm.cmd run build"]
    : ["run", "build"];
  execFileSync(command, args, { cwd: process.cwd(), env: environment, stdio: "inherit" });
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
  if (!port) throw new Error("Could not allocate a local E2E port");
  return port;
}

function startApplication(environment: NodeJS.ProcessEnv, port: number): ChildProcess {
  const nextExecutable = resolve(process.cwd(), "node_modules", "next", "dist", "bin", "next");
  return spawn(process.execPath, [nextExecutable, "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: process.cwd(),
    env: environment,
    stdio: "inherit",
  });
}

async function waitForApplication(application: ChildProcess, baseUrl: string) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (application.exitCode !== null) throw new Error("E2E application server exited before becoming ready");
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      void 0;
    }
    await new Promise((resolveWait) => { setTimeout(resolveWait, 500); });
  }
  throw new Error("E2E application server did not become ready within 60 seconds");
}

async function stopApplication(application: ChildProcess | undefined) {
  if (!application || application.exitCode !== null) return;
  application.kill("SIGTERM");
  await Promise.race([
    once(application, "exit"),
    new Promise((resolveWait) => { setTimeout(resolveWait, 5_000); }),
  ]);
  if (application.exitCode === null) application.kill("SIGKILL");
}

async function main() {
  const status = localStatus();
  const databaseUrl = status.DB_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
  const apiUrl = status.API_URL;
  const publishableKey = status.PUBLISHABLE_KEY ?? status.ANON_KEY;
  const secretKey = status.SECRET_KEY ?? status.SERVICE_ROLE_KEY;
  if (!apiUrl || !publishableKey || !secretKey) throw new Error("Local Supabase status is missing required E2E values");

  const role = `e2e_runtime_${randomUUID().replaceAll("-", "")}`;
  const password = randomUUID();
  const e2eDistDir = ".next-e2e";
  const e2eDistPath = resolve(process.cwd(), e2eDistDir);
  const admin = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
  let application: ChildProcess | undefined;
  try {
    removeGeneratedE2eDirectory(e2eDistPath);
    await admin.unsafe(`create role ${role} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`);
    await admin.unsafe(`grant inventory_app to ${role} with inherit false, set true`);
    const appDatabaseUrl = `postgresql://${role}:${encodeURIComponent(password)}@127.0.0.1:54322/postgres`;
    const port = await availablePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const environment = {
      ...process.env,
      APP_ENV: "local",
      DATABASE_URL: databaseUrl,
      APP_DATABASE_URL: appDatabaseUrl,
      SUPABASE_URL: apiUrl,
      SUPABASE_PUBLISHABLE_KEY: publishableKey,
      SUPABASE_SECRET_KEY: secretKey,
      NEXT_PUBLIC_SUPABASE_URL: apiUrl,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: publishableKey,
      NEXT_DIST_DIR: e2eDistDir,
      E2E_BASE_URL: baseUrl,
      E2E_EXTERNAL_SERVER: "true",
    };
    buildApplication(environment);
    application = startApplication(environment, port);
    await waitForApplication(application, baseUrl);
    const code = await runPlaywright(environment);
    process.exitCode = code;
  } finally {
    await stopApplication(application);
    await admin`select pg_terminate_backend(pid) from pg_stat_activity where usename = ${role} and pid <> pg_backend_pid()`;
    await admin.unsafe(`drop role if exists ${role}`);
    await admin.end({ timeout: 5 });
    removeGeneratedE2eDirectory(e2eDistPath);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "E2E harness failed");
  process.exitCode = 1;
});
