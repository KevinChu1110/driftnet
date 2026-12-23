// Installs the package built by build-npm.mjs into a temporary folder and runs it from there:
// it must start, and know its own version. The tests run the sources, so they cannot see what the build changes.
//   pnpm build:npm && pnpm check:npm
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "../dist/npm");
const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "driftnet-npm-"));
const home = join(work, "home");
mkdirSync(home);
writeFileSync(join(work, "package.json"), '{ "private": true }\n');

const npm = (args, cwd) => execFileSync("npm", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const port = await new Promise((ok) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => ok(port));
  });
});
// Only what the program needs: nothing from the developer's own driftnet settings.
const env = { PATH: process.env.PATH, HOME: home, DRIFTNET_HOME: home, DRIFTNET_JUDGE: "off", PORT: String(port) };
const cli = join(work, "node_modules/driftnet/dist/cli.mjs");
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: work, env, encoding: "utf8" });
const same = (what, got) => {
  if (got !== version) throw new Error(`${what}: "${got}", expected "${version}"`);
  console.log(`ok: ${what} is ${got}`);
};

let server;
try {
  npm(["pack", "--silent", "--pack-destination", work], pkg);
  npm(["install", "--silent", "--no-audit", "--no-fund", join(work, `driftnet-${version}.tgz`)], work);
  same("driftnet --version", run("--version").trim());

  // The page on npmjs.com: one README (npm picks for itself when there are more), and nothing that only works on GitHub.
  const installed = join(work, "node_modules/driftnet");
  const readmes = readdirSync(installed).filter((f) => /^readme/i.test(f));
  if (readmes.join() !== "README.md") throw new Error(`README files in the package: ${readmes.join(", ") || "none"}, expected only README.md`);
  const relative = /(?:src|srcset|href)="(?!https?:|#|mailto:)[^"]*"|\]\((?!https?:|#|mailto:)[^)]*\)/.exec(readFileSync(join(installed, "README.md"), "utf8"));
  if (relative) throw new Error(`the packaged README has a relative link: ${relative[0]}`);
  console.log("ok: one README, no relative links");

  server = spawn(process.execPath, [cli], { cwd: work, env, stdio: ["ignore", "inherit", "inherit"] });
  const exited = new Promise((ok) => server.once("exit", ok));
  for (let i = 0; ; i++) {
    if (server.exitCode !== null) throw new Error(`the server stopped (exit ${server.exitCode})`);
    if (
      await fetch(`http://127.0.0.1:${port}/api/stats`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (i === 120) throw new Error("the server did not answer in 30 s");
    await new Promise((ok) => setTimeout(ok, 250));
  }
  // update.ts looks the version up for the new-version notice and for backups; a backup shows it without the network.
  run("backup", "-o", "running.zip"); // made by the server
  server.kill();
  await exited;
  run("backup", "-o", "stopped.zip"); // read from the database file
  for (const file of ["running.zip", "stopped.zip"]) same(`the version in ${file}`, /made by driftnet ([^)]+)\)/.exec(run("restore", file))?.[1]);
} finally {
  server?.kill();
  rmSync(work, { recursive: true, force: true });
}
