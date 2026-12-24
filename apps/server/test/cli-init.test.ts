import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { HANDLERS, type Ctx } from "../src/cli/commands.ts";
import { remoteUrl, type InitCtx, type RunResult } from "../src/cli/init.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TOKEN = "dnt_secret_token_123";

function setup(opts: { claude?: "none" | "fresh" | "exists"; tty?: boolean; answer?: boolean; platform?: NodeJS.Platform; env?: Record<string, string> } = {}) {
  const home = mkdtempSync(join(tmpdir(), "driftnet-init-"));
  const out: string[] = [],
    err: string[] = [],
    calls: string[][] = [];
  const ctx: InitCtx = {
    env: { HOME: home, DRIFTNET_HOME: join(home, ".driftnet"), ...opts.env },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    writeBytes: () => {},
    fetch,
    isTTY: opts.tty ?? false,
    confirm: async () => opts.answer ?? true,
    open: () => {},
    sleep: async () => {},
    platform: opts.platform ?? "darwin",
    skillSource: join(ROOT, "skills", "driftnet", "SKILL.md"),
    run: async (cmd, args): Promise<RunResult> => {
      calls.push([cmd, ...args]);
      if (opts.claude === undefined || opts.claude === "none") return { code: 127, stdout: "", stderr: "not found" };
      if (args[0] === "mcp" && args[1] === "get") return { code: opts.claude === "exists" ? 0 : 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const run = (...argv: string[]) => HANDLERS.init!(ctx as Ctx, argv);
  const text = () => out.join("\n") + "\n" + err.join("\n");
  return { home, ctx, out, err, calls, run, text };
}
const desktopFile = (home: string) => join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
const vscodeFile = (home: string) => join(home, "Library", "Application Support", "Code", "User", "mcp.json");
const geminiFile = (home: string) => join(home, ".gemini", "settings.json");
const baks = (dir: string) => readdirSync(dir).filter((f) => f.includes(".bak-driftnet-"));

test("init: nothing installed -> every client skipped, exit 0", async () => {
  const t = setup();
  assert.equal(await t.run("--yes"), 0);
  const s = t.text();
  for (const c of ["Claude Code", "Claude Desktop", "Cursor", "Windsurf", "Codex", "Gemini CLI", "VS Code"]) assert.match(s, new RegExp(`${c}\\s+skipped`));
  assert.ok(!existsSync(join(t.home, ".cursor")));
  assert.ok(!existsSync(join(t.home, ".gemini")));
  assert.ok(!existsSync(dirname(vscodeFile(t.home))));
});

test("init: detects clients by their config dirs; JSON merge keeps other servers, backs up, is idempotent", async () => {
  const t = setup();
  mkdirSync(join(t.home, ".cursor"), { recursive: true });
  const cursor = join(t.home, ".cursor", "mcp.json");
  writeFileSync(cursor, JSON.stringify({ theme: "x", mcpServers: { other: { command: "foo" } } }, null, 2));
  mkdirSync(dirname(desktopFile(t.home)), { recursive: true });
  mkdirSync(join(t.home, ".codeium", "windsurf"), { recursive: true });

  assert.equal(await t.run("--yes"), 0);
  const doc = JSON.parse(readFileSync(cursor, "utf8"));
  assert.deepEqual(doc.mcpServers.other, { command: "foo" });
  assert.equal(doc.theme, "x");
  assert.deepEqual(doc.mcpServers.driftnet, { command: "npx", args: ["-y", "driftnet", "mcp"], env: { DRIFTNET_AGENT: "cursor" } });
  assert.ok(readFileSync(cursor, "utf8").startsWith('{\n  "theme"'), "2-space formatting");
  assert.equal(baks(dirname(cursor)).length, 1, "existing file backed up");
  assert.equal(baks(dirname(desktopFile(t.home))).length, 0, "no backup for a file that did not exist");
  assert.equal(JSON.parse(readFileSync(desktopFile(t.home), "utf8")).mcpServers.driftnet.env.DRIFTNET_AGENT, "claude-desktop");
  assert.equal(JSON.parse(readFileSync(join(t.home, ".codeium", "windsurf", "mcp_config.json"), "utf8")).mcpServers.driftnet.env.DRIFTNET_AGENT, "windsurf");
  assert.match(t.text(), /Restart Cursor to load driftnet/);

  const before = readFileSync(cursor, "utf8");
  t.out.length = 0;
  assert.equal(await t.run("--yes"), 0);
  assert.equal(readFileSync(cursor, "utf8"), before);
  assert.equal(baks(dirname(cursor)).length, 1, "second run writes nothing");
  assert.match(t.text(), /Cursor\s+already set/);
  assert.doesNotMatch(t.text(), /Restart/);
});

test("init: a broken JSON config is reported and left untouched", async () => {
  const t = setup();
  mkdirSync(join(t.home, ".cursor"), { recursive: true });
  const f = join(t.home, ".cursor", "mcp.json");
  writeFileSync(f, "{ nope");
  assert.equal(await t.run("--yes", "--client", "cursor"), 1);
  assert.equal(readFileSync(f, "utf8"), "{ nope");
  assert.match(t.text(), /Cursor\s+failed/);
  assert.doesNotMatch(t.text(), /remove it/);
});

test("init: a config file with comments is left alone, with the entry to paste; once it is there, init is content", async () => {
  /** Everything indented under the client's line: what to paste. */
  const paste = (text: string) =>
    text
      .slice(text.indexOf(":\n") + 2)
      .split("\n")
      .filter((l) => l.startsWith("    "))
      .join("\n");
  const cases = [
    { file: '{ // comment\n "mcpServers": {} }', where: 'inside "mcpServers"', put: (p: string) => `{ // comment\n "mcpServers": {\n${p}\n} }` },
    { file: '{\n  /* "a" */ "docs": "https://x.test/*a*/", // , }\n}', where: "inside the outermost braces", put: (p: string) => `{\n  /* "a" */ "docs": "https://x.test/*a*/", // , }\n${p}\n}` },
    { file: '{ "mcpServers": { "other": {"command": "foo"}, } }', where: 'inside "mcpServers"', put: (p: string) => `{ "mcpServers": { "other": {"command": "foo"},\n${p}, } }` },
  ];
  for (const args of [[], ["--remote", "https://dn.example.com", "--token", TOKEN]]) {
    for (const c of cases) {
      const t = setup();
      mkdirSync(dirname(geminiFile(t.home)), { recursive: true });
      writeFileSync(geminiFile(t.home), c.file);
      assert.equal(await t.run("--yes", "--client", "gemini-cli", ...args), 1);
      assert.equal(readFileSync(geminiFile(t.home), "utf8"), c.file, "not touched");
      assert.ok(t.text().includes(c.where), t.text());
      assert.match(t.text(), /can't edit such a file; nothing was changed/);
      assert.doesNotMatch(t.text(), /remove/);
      assert.ok(!t.text().includes(TOKEN), "token never printed");

      writeFileSync(geminiFile(t.home), c.put(paste(t.text())).replace("***", TOKEN));
      if (args.includes("--remote")) chmodSync(geminiFile(t.home), 0o600);
      t.out.length = 0;
      assert.equal(await t.run("--yes", "--client", "gemini-cli", ...args), 0, t.text());
      assert.match(t.text(), /Gemini CLI\s+already set/);
    }
  }

  // An entry that is there already: what the user keeps in it isn't printed.
  const t = setup();
  mkdirSync(dirname(geminiFile(t.home)), { recursive: true });
  writeFileSync(geminiFile(t.home), '{ "mcpServers": { /* mine */ "driftnet": { "command": "old", "env": { "API_KEY": "hush" } } } }');
  assert.equal(await t.run("--yes", "--client", "gemini-cli"), 1);
  assert.match(t.text(), /in place of "driftnet" in "mcpServers" \(keep the options you added\)/);
  assert.doesNotMatch(t.text(), /hush/);
});

test("init: paste instructions work for a comments-only file and a non-object mcpServers value", async () => {
  for (const [file, where, inside] of [
    ["// MCP settings go here", "as the whole file, including braces", /\{\n\s+"mcpServers": \{/],
    ['{ // keep this comment\n "mcpServers": null }', 'in place of the value of "mcpServers"', /\{\n\s+"driftnet": \{/],
  ] as const) {
    const t = setup();
    mkdirSync(dirname(cursorFile(t.home)), { recursive: true });
    writeFileSync(cursorFile(t.home), file);
    assert.equal(await t.run("--yes", "--client", "cursor", "--remote", "https://dn.example.com", "--token", TOKEN), 1);
    assert.equal(readFileSync(cursorFile(t.home), "utf8"), file, "init leaves the file alone");
    assert.ok(t.text().includes(where), t.text());
    assert.match(t.text(), inside);
    if (file.includes('"mcpServers": null')) assert.doesNotMatch(t.text(), /"mcpServers"\s*:/, "replace the null value with the object, not the whole setting");
    assert.doesNotMatch(t.text(), new RegExp(TOKEN));
  }
});

test("init: Codex TOML block is added once, replaced when it changes, user entries untouched", async () => {
  const t = setup();
  mkdirSync(join(t.home, ".codex"), { recursive: true });
  const f = join(t.home, ".codex", "config.toml");
  writeFileSync(f, 'model = "x"\n\n[mcp_servers.other]\ncommand = "foo"\n');
  assert.equal(await t.run("--yes", "--client", "codex"), 0);
  const first = readFileSync(f, "utf8");
  assert.ok(first.startsWith('model = "x"\n\n[mcp_servers.other]\ncommand = "foo"\n\n# >>> driftnet'));
  assert.match(first, /\[mcp_servers\.driftnet\]\ncommand = "npx"\nargs = \["-y", "driftnet", "mcp"\]/);
  assert.match(first, /\[mcp_servers\.driftnet\.env\]\nDRIFTNET_AGENT = "codex"/);
  assert.equal(first.match(/>>> driftnet/g)!.length, 1);
  assert.equal(baks(dirname(f)).length, 1);

  assert.equal(await t.run("--yes", "--client", "codex"), 0);
  assert.equal(readFileSync(f, "utf8"), first, "idempotent");

  assert.equal(await t.run("--yes", "--client", "codex", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  const remote = readFileSync(f, "utf8");
  assert.equal(remote.match(/>>> driftnet/g)!.length, 1, "replaced, not appended");
  assert.match(remote, /url = "https:\/\/dn\.example\.com\/mcp"/);
  assert.ok(remote.includes(`Bearer ${TOKEN}`));
  assert.ok(!t.text().includes(TOKEN), "token never printed");
  assert.match(remote, /command = "foo"/);

  const own = setup();
  mkdirSync(join(own.home, ".codex"), { recursive: true });
  const f2 = join(own.home, ".codex", "config.toml");
  writeFileSync(f2, '[mcp_servers.driftnet]\ncommand = "mine"\n');
  assert.equal(await own.run("--yes", "--client", "codex"), 0);
  assert.equal(readFileSync(f2, "utf8"), '[mcp_servers.driftnet]\ncommand = "mine"\n');
});

test("init: remote entries per client, token never echoed", async () => {
  const t = setup();
  mkdirSync(join(t.home, ".cursor"), { recursive: true });
  mkdirSync(join(t.home, ".codeium", "windsurf"), { recursive: true });
  mkdirSync(dirname(desktopFile(t.home)), { recursive: true });
  assert.equal(await t.run("--yes", "--remote", "https://dn.example.com/", "--token", TOKEN), 0);
  const cur = JSON.parse(readFileSync(join(t.home, ".cursor", "mcp.json"), "utf8")).mcpServers.driftnet;
  assert.deepEqual(cur, { url: "https://dn.example.com/mcp", headers: { Authorization: `Bearer ${TOKEN}`, "X-Driftnet-Agent": "cursor" } });
  const win = JSON.parse(readFileSync(join(t.home, ".codeium", "windsurf", "mcp_config.json"), "utf8")).mcpServers.driftnet;
  assert.equal(win.serverUrl, "https://dn.example.com/mcp");
  assert.equal(win.headers["X-Driftnet-Agent"], "windsurf");
  const desk = JSON.parse(readFileSync(desktopFile(t.home), "utf8")).mcpServers.driftnet;
  assert.equal(desk.command, "npx");
  assert.deepEqual(desk.args.slice(0, 3), ["-y", "mcp-remote", "https://dn.example.com/mcp"]);
  assert.ok(!desk.args.join(" ").includes(TOKEN), "token not in argv");
  assert.equal(desk.env.DRIFTNET_AUTH, `Bearer ${TOKEN}`);
  assert.ok(!t.text().includes(TOKEN));
  assert.match(t.text(), /mcp-remote/);
});

test("init: remote flags validated", async () => {
  const t = setup();
  assert.equal(await t.run("--remote", "https://x.test"), 2);
  assert.equal(await t.run("--token", "t"), 2);
  assert.equal(await t.run("--remote", "ftp://x.test", "--token", "t"), 2);
  assert.equal(await t.run("--client", "vim"), 2);
  assert.equal(remoteUrl("http://h:8787/mcp/"), "http://h:8787/mcp");
  assert.equal(remoteUrl("https://h/base"), "https://h/base/mcp");
});

test("init: Claude Code uses the claude CLI with an args array (local)", async () => {
  const t = setup({ claude: "fresh" });
  assert.equal(await t.run("--yes", "--client", "claude-code"), 0);
  const add = t.calls.find((c) => c[1] === "mcp" && c[2] === "add")!;
  assert.deepEqual(add, ["claude", "mcp", "add", "driftnet", "--scope", "user", "--env", "DRIFTNET_AGENT=claude-code", "--", "npx", "-y", "driftnet", "mcp"]);
  const skill = join(t.home, ".claude", "skills", "driftnet", "SKILL.md");
  assert.equal(readFileSync(skill, "utf8"), readFileSync(join(ROOT, "skills", "driftnet", "SKILL.md"), "utf8"));
  assert.match(t.text(), /Restart Claude Code/);
  // second run: skill identical -> nothing to do
  const t2calls = t.calls.length;
  t.out.length = 0;
  assert.equal(await t.run("--yes", "--client", "claude-code"), 0);
  assert.match(t.text(), /skill/);
  assert.ok(t.calls.length > t2calls);
});

test("init: Claude Code remote args, existing entry untouched, token scrubbed from failures", async () => {
  const t = setup({ claude: "fresh" });
  assert.equal(await t.run("--yes", "--client", "claude-code", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  const add = t.calls.find((c) => c[2] === "add")!;
  assert.deepEqual(add, [
    "claude",
    "mcp",
    "add",
    "--transport",
    "http",
    "driftnet",
    "https://dn.example.com/mcp",
    "--scope",
    "user",
    "--header",
    `Authorization: Bearer ${TOKEN}`,
    "--header",
    "X-Driftnet-Agent: claude-code",
  ]);
  assert.ok(!t.text().includes(TOKEN));

  const e = setup({ claude: "exists" });
  assert.equal(await e.run("--yes", "--client", "claude-code"), 0);
  assert.ok(!e.calls.some((c) => c[2] === "add"));
  assert.match(e.text(), /Claude Code\s+already set/);

  const f = setup({ claude: "fresh" });
  f.ctx.run = async (cmd, args) => (args[1] === "add" ? { code: 1, stdout: "", stderr: `bad header Bearer ${TOKEN}` } : { code: args[1] === "get" ? 1 : 0, stdout: "", stderr: "" });
  assert.equal(await f.run("--yes", "--client", "claude-code", "--remote", "https://dn.example.com", "--token", TOKEN), 1);
  assert.match(f.text(), /failed/);
  assert.ok(!f.text().includes(TOKEN));
});

test("init: missing claude CLI is skipped (all) and failed-ish skip when asked for explicitly", async () => {
  const t = setup({ claude: "none" });
  assert.equal(await t.run("--yes", "--client", "claude-code"), 0);
  assert.match(t.text(), /Claude Code\s+skipped: not installed/);
});

test("init: --dry-run writes nothing and exits 0", async () => {
  const t = setup({ claude: "fresh" });
  mkdirSync(join(t.home, ".cursor"), { recursive: true });
  assert.equal(await t.run("--dry-run"), 0);
  assert.ok(!existsSync(join(t.home, ".cursor", "mcp.json")));
  assert.ok(!t.calls.some((c) => c[2] === "add"));
  assert.match(t.text(), /would add/);
  assert.match(t.text(), /dry run/);
});

test("init: non-TTY without --yes prints the plan and exits 1; TTY asks", async () => {
  const t = setup();
  mkdirSync(join(t.home, ".cursor"), { recursive: true });
  assert.equal(await t.run(), 1);
  assert.match(t.text(), /Re-run with --yes/);
  assert.ok(!existsSync(join(t.home, ".cursor", "mcp.json")));

  const no = setup({ tty: true, answer: false });
  mkdirSync(join(no.home, ".cursor"), { recursive: true });
  assert.equal(await no.run(), 0);
  assert.ok(!existsSync(join(no.home, ".cursor", "mcp.json")));
  const yes = setup({ tty: true, answer: true });
  mkdirSync(join(yes.home, ".cursor"), { recursive: true });
  assert.equal(await yes.run(), 0);
  assert.ok(existsSync(join(yes.home, ".cursor", "mcp.json")));
});

test("init: Gemini CLI local and remote config, backup, idempotent, skips when not installed", async () => {
  const t = setup();
  mkdirSync(dirname(geminiFile(t.home)), { recursive: true });
  writeFileSync(geminiFile(t.home), JSON.stringify({ theme: "dark", mcpServers: { other: { command: "foo" } } }, null, 2));

  assert.equal(await t.run("--yes"), 0);
  const localDoc = JSON.parse(readFileSync(geminiFile(t.home), "utf8"));
  assert.equal(localDoc.theme, "dark");
  assert.deepEqual(localDoc.mcpServers.other, { command: "foo" });
  assert.deepEqual(localDoc.mcpServers.driftnet, { command: "npx", args: ["-y", "driftnet", "mcp"], env: { DRIFTNET_AGENT: "gemini-cli" } });
  assert.equal(baks(dirname(geminiFile(t.home))).length, 1, "existing file backed up");
  assert.match(t.text(), /Restart Gemini CLI to load driftnet/);

  const before = readFileSync(geminiFile(t.home), "utf8");
  t.out.length = 0;
  assert.equal(await t.run("--yes", "--client", "gemini-cli"), 0);
  assert.equal(readFileSync(geminiFile(t.home), "utf8"), before);
  assert.equal(baks(dirname(geminiFile(t.home))).length, 1, "second run writes nothing");
  assert.match(t.text(), /Gemini CLI\s+already set/);
  assert.doesNotMatch(t.text(), /Restart/);

  t.out.length = 0;
  assert.equal(await t.run("--yes", "--client", "gemini-cli", "--remote", "https://dn.example.com/", "--token", TOKEN), 0);
  const remoteDoc = JSON.parse(readFileSync(geminiFile(t.home), "utf8"));
  assert.equal(remoteDoc.theme, "dark");
  assert.deepEqual(remoteDoc.mcpServers.other, { command: "foo" });
  assert.deepEqual(remoteDoc.mcpServers.driftnet, {
    httpUrl: "https://dn.example.com/mcp",
    headers: { Authorization: `Bearer ${TOKEN}`, "X-Driftnet-Agent": "gemini-cli" },
  });
  assert.ok(!t.text().includes(TOKEN), "token never printed");

  // Explicit --client gemini-cli creates directory even when not installed.
  const fresh = setup();
  assert.equal(await fresh.run("--yes", "--client", "gemini-cli", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  assert.ok(existsSync(geminiFile(fresh.home)));
  assert.equal(statSync(geminiFile(fresh.home)).mode & 0o777, 0o600, "remote config gets 0600 permissions");
});

test("init: VS Code local and remote config uses top-level servers, backup, idempotent, platform paths", async () => {
  const t = setup();
  mkdirSync(dirname(vscodeFile(t.home)), { recursive: true });
  writeFileSync(vscodeFile(t.home), JSON.stringify({ inputs: [{ id: "k" }], servers: { other: { type: "stdio", command: "foo" } } }, null, 2));

  assert.equal(await t.run("--yes"), 0);
  const localDoc = JSON.parse(readFileSync(vscodeFile(t.home), "utf8"));
  assert.deepEqual(localDoc.inputs, [{ id: "k" }]);
  assert.equal(localDoc.mcpServers, undefined, "must not create mcpServers");
  assert.deepEqual(localDoc.servers.other, { type: "stdio", command: "foo" });
  assert.deepEqual(localDoc.servers.driftnet, {
    type: "stdio",
    command: "npx",
    args: ["-y", "driftnet", "mcp"],
    env: { DRIFTNET_AGENT: "vscode" },
  });
  assert.equal(baks(dirname(vscodeFile(t.home))).length, 1, "existing file backed up");
  assert.match(t.text(), /Restart VS Code to load driftnet/);

  const before = readFileSync(vscodeFile(t.home), "utf8");
  t.out.length = 0;
  assert.equal(await t.run("--yes", "--client", "vscode"), 0);
  assert.equal(readFileSync(vscodeFile(t.home), "utf8"), before);
  assert.equal(baks(dirname(vscodeFile(t.home))).length, 1, "second run writes nothing");
  assert.match(t.text(), /VS Code\s+already set/);
  assert.doesNotMatch(t.text(), /Restart/);

  t.out.length = 0;
  assert.equal(await t.run("--yes", "--client", "vscode", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  const remoteDoc = JSON.parse(readFileSync(vscodeFile(t.home), "utf8"));
  assert.deepEqual(remoteDoc.inputs, [{ id: "k" }]);
  assert.equal(remoteDoc.mcpServers, undefined);
  assert.deepEqual(remoteDoc.servers.other, { type: "stdio", command: "foo" });
  assert.deepEqual(remoteDoc.servers.driftnet, {
    type: "http",
    url: "https://dn.example.com/mcp",
    headers: { Authorization: `Bearer ${TOKEN}`, "X-Driftnet-Agent": "vscode" },
  });
  assert.ok(!t.text().includes(TOKEN), "token never printed");

  // Explicit --client vscode creates directory even when not installed, with 0600 on remote.
  const fresh = setup();
  assert.equal(await fresh.run("--yes", "--client", "vscode", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  assert.ok(existsSync(vscodeFile(fresh.home)));
  assert.equal(statSync(vscodeFile(fresh.home)).mode & 0o777, 0o600, "remote config gets 0600 permissions");

  // Linux (XDG_CONFIG_HOME) and Windows (APPDATA) paths.
  const lin = setup({ platform: "linux" });
  assert.equal(await lin.run("--yes", "--client", "vscode"), 0);
  assert.ok(existsSync(join(lin.home, ".config", "Code", "User", "mcp.json")));
  const win = setup({ platform: "win32" });
  assert.equal(await win.run("--yes", "--client", "vscode"), 0);
  assert.ok(existsSync(join(win.home, "AppData", "Roaming", "Code", "User", "mcp.json")));
});

const cursorFile = (home: string) => join(home, ".cursor", "mcp.json");
const codexFile = (home: string) => join(home, ".codex", "config.toml");
/** The entry's env, for any JSON client. */
const envIn = (file: string, root = "mcpServers") => JSON.parse(readFileSync(file, "utf8"))[root].driftnet.env as Record<string, string>;

test("init: a custom DRIFTNET_HOME / DRIFTNET_DB goes into every client's entry as an absolute path", async () => {
  const data = mkdtempSync(join(tmpdir(), "driftnet init data-"));
  const db = join(data, "other", "links.db");
  const t = setup({ claude: "fresh", env: { DRIFTNET_HOME: relative(process.cwd(), data), DRIFTNET_DB: relative(process.cwd(), db) } });
  const clients = {
    "claude-desktop": [desktopFile(t.home)],
    cursor: [cursorFile(t.home)],
    windsurf: [join(t.home, ".codeium", "windsurf", "mcp_config.json")],
    "gemini-cli": [geminiFile(t.home)],
    vscode: [vscodeFile(t.home), "servers"],
  } as Record<string, [string, string?]>;
  for (const [file] of [...Object.values(clients), [codexFile(t.home)]]) mkdirSync(dirname(file!), { recursive: true });

  assert.equal(await t.run("--yes"), 0);
  for (const [client, [file, root]] of Object.entries(clients)) assert.deepEqual(envIn(file, root), { DRIFTNET_AGENT: client, DRIFTNET_HOME: data, DRIFTNET_DB: db }, client);
  assert.ok(
    readFileSync(codexFile(t.home), "utf8").endsWith(
      `[mcp_servers.driftnet.env]\nDRIFTNET_AGENT = "codex"\nDRIFTNET_HOME = ${JSON.stringify(data)}\nDRIFTNET_DB = ${JSON.stringify(db)}\n# <<< driftnet\n`,
    ),
  );
  const add = t.calls.find((c) => c[2] === "add")!;
  const envArgs = ["--env", "DRIFTNET_AGENT=claude-code", "--env", `DRIFTNET_HOME=${data}`, "--env", `DRIFTNET_DB=${db}`];
  assert.deepEqual(add, ["claude", "mcp", "add", "driftnet", "--scope", "user", ...envArgs, "--", "npx", "-y", "driftnet", "mcp"]);
  assert.ok(t.text().includes(`The local MCP server opens ${data} (database ${db}) directly`), "names the folder in use");
  assert.doesNotMatch(t.text(), /~\/\.driftnet/);

  const dbOnly = setup({ env: { DRIFTNET_DB: db } });
  assert.equal(await dbOnly.run("--yes", "--client", "cursor"), 0);
  assert.deepEqual(envIn(cursorFile(dbOnly.home)), { DRIFTNET_AGENT: "cursor", DRIFTNET_DB: db });
  assert.ok(dbOnly.text().includes(`opens ${db} directly`));

  // Running it again writes nothing.
  const before = [...Object.values(clients).map(([f]) => f), codexFile(t.home)].map((f) => readFileSync(f, "utf8"));
  t.out.length = 0;
  assert.equal(await t.run("--yes"), 0);
  assert.deepEqual(
    [...Object.values(clients).map(([f]) => f), codexFile(t.home)].map((f) => readFileSync(f, "utf8")),
    before,
  );
  assert.equal(baks(dirname(codexFile(t.home))).length, 0);
  assert.equal(t.text().match(/already set: .*(json|toml)/g)!.length, 6);
});

test("init: the default folder, an empty value, :memory: and .env are not written into the entry", async () => {
  for (const env of [{ DRIFTNET_HOME: "" }, { DRIFTNET_DB: "" }, { DRIFTNET_DB: ":memory:" }] as Record<string, string>[]) {
    const t = setup({ env });
    assert.equal(await t.run("--yes", "--client", "cursor"), 0);
    assert.deepEqual(envIn(cursorFile(t.home)), { DRIFTNET_AGENT: "cursor" }, JSON.stringify(env));
    assert.match(t.text(), /opens ~\/\.driftnet directly/);
  }
  const t = setup();
  t.ctx.env.DRIFTNET_HOME = join(t.home, "x", "..", ".driftnet") + "/";
  mkdirSync(join(t.home, ".driftnet"));
  writeFileSync(join(t.home, ".driftnet", ".env"), "DRIFTNET_DB=/elsewhere/driftnet.db\n"); // the server reads this itself
  assert.equal(await t.run("--yes", "--client", "cursor"), 0);
  assert.deepEqual(envIn(cursorFile(t.home)), { DRIFTNET_AGENT: "cursor" });
});

test("init: a re-run keeps env variables the user added, and the location follows the current one", async () => {
  const one = mkdtempSync(join(tmpdir(), "driftnet-init-one-"));
  const two = mkdtempSync(join(tmpdir(), "driftnet-init-two-"));
  const t = setup({ env: { DRIFTNET_HOME: one, DRIFTNET_DB: join(one, "a.db") } });
  const both = async () => {
    t.out.length = 0;
    for (const c of ["cursor", "codex"]) assert.equal(await t.run("--yes", "--client", c), 0);
  };
  await both();
  const doc = JSON.parse(readFileSync(cursorFile(t.home), "utf8"));
  doc.mcpServers.driftnet.env = { HTTPS_PROXY: "http://proxy:3128", ...doc.mcpServers.driftnet.env, DRIFTNET_LOCALE: "ja" };
  writeFileSync(cursorFile(t.home), JSON.stringify(doc, null, 2) + "\n");
  writeFileSync(
    codexFile(t.home),
    readFileSync(codexFile(t.home), "utf8").replace("# <<< driftnet", '\n# our proxy\nHTTPS_PROXY = "http://proxy:3128"\n# <<< driftnet') + '\n[other]\nDRIFTNET_HOME = "not ours"\n',
  );

  const edited = [cursorFile(t.home), codexFile(t.home)].map((f) => readFileSync(f, "utf8"));
  const backups = () => baks(join(t.home, ".cursor")).length + baks(join(t.home, ".codex")).length;
  const n = backups();
  await both();
  assert.deepEqual(
    [cursorFile(t.home), codexFile(t.home)].map((f) => readFileSync(f, "utf8")),
    edited,
    "nothing to change",
  );
  assert.equal(backups(), n);

  // The data moved: the old DRIFTNET_HOME follows, the old DRIFTNET_DB goes away (it would win over the new home).
  t.ctx.env.DRIFTNET_HOME = two;
  delete t.ctx.env.DRIFTNET_DB;
  await both();
  assert.deepEqual(envIn(cursorFile(t.home)), { HTTPS_PROXY: "http://proxy:3128", DRIFTNET_AGENT: "cursor", DRIFTNET_HOME: two, DRIFTNET_LOCALE: "ja" });
  const toml = readFileSync(codexFile(t.home), "utf8");
  assert.ok(
    toml.includes(`DRIFTNET_AGENT = "codex"\nDRIFTNET_HOME = ${JSON.stringify(two)}\n\n# our proxy\nHTTPS_PROXY = "http://proxy:3128"\n# <<< driftnet\n\n[other]\nDRIFTNET_HOME = "not ours"\n`),
    toml,
  );
  assert.ok(!toml.includes(one));
  assert.equal(t.text().match(/old DRIFTNET_DB dropped/g)!.length, 2, "says so");
  assert.ok(t.text().includes(`opens ${two} directly`));

  // Back on the default folder.
  delete t.ctx.env.DRIFTNET_HOME;
  await both();
  assert.deepEqual(envIn(cursorFile(t.home)), { HTTPS_PROXY: "http://proxy:3128", DRIFTNET_AGENT: "cursor", DRIFTNET_LOCALE: "ja" });
  assert.ok(!readFileSync(codexFile(t.home), "utf8").includes(two));
  assert.match(readFileSync(codexFile(t.home), "utf8"), /HTTPS_PROXY/);
});

test("init: options the user added to an entry stay, also when the way of connecting changes", async () => {
  const added = {
    cursor: { type: "stdio" },
    windsurf: { disabled: true },
    "gemini-cli": { timeout: 60_000, trust: true, excludeTools: ["driftnet_delete_item"] },
    vscode: { dev: { watch: "src" } },
    "claude-desktop": { note: "mine" },
  } as Record<string, Record<string, unknown>>;
  const t = setup();
  const at: Record<string, [string, string]> = {
    cursor: [cursorFile(t.home), "mcpServers"],
    windsurf: [join(t.home, ".codeium", "windsurf", "mcp_config.json"), "mcpServers"],
    "gemini-cli": [geminiFile(t.home), "mcpServers"],
    vscode: [vscodeFile(t.home), "servers"],
    "claude-desktop": [desktopFile(t.home), "mcpServers"],
  };
  const files = [...Object.values(at).map(([f]) => f), codexFile(t.home)];
  for (const f of files) mkdirSync(dirname(f), { recursive: true });
  const all = () => files.map((f) => readFileSync(f, "utf8"));
  const backups = () => files.flatMap((f) => baks(dirname(f))).length;
  const entry = (client: string) => JSON.parse(readFileSync(at[client]![0], "utf8"))[at[client]![1]].driftnet as Record<string, unknown>;
  assert.equal(await t.run("--yes"), 0);
  for (const [client, [file, root]] of Object.entries(at)) {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    doc[root].driftnet = { ...added[client], ...doc[root].driftnet, cwd: "/work" };
    writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
  }
  const mine = 'startup_timeout_sec = 60\nenabled = false # for now [\nenabled_tools = [\n  "driftnet_search_items", # "[\n]\n';
  const table = '[mcp_servers.driftnet.tools.driftnet_save_link]\napproval_mode = "prompt"\n';
  writeFileSync(codexFile(t.home), readFileSync(codexFile(t.home), "utf8").replace("args = [", `${mine}cwd = "/work"\nargs = [`).replace("# <<< driftnet", `\n${table}# <<< driftnet`));

  // Nothing else changed: nothing to write.
  const edited = all();
  t.out.length = 0;
  assert.equal(await t.run("--yes"), 0);
  assert.deepEqual(all(), edited);
  assert.equal(backups(), 0);
  assert.equal(t.text().match(/already set: .*(json|toml)/g)!.length, 6);

  // To a remote driftnet: only what belongs to a local command goes.
  assert.equal(await t.run("--yes", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  for (const client of ["windsurf", "gemini-cli", "vscode"]) {
    const { command, args, env, cwd, ...rest } = entry(client);
    assert.deepEqual([command, args, env, cwd], [undefined, undefined, undefined, undefined], client);
    for (const [k, v] of Object.entries(added[client]!)) assert.deepEqual(rest[k], v, `${client}: ${k}`);
  }
  assert.deepEqual(Object.keys(entry("cursor")), ["url", "headers"], "type: stdio goes with the command");
  assert.equal(entry("claude-desktop").note, "mine");
  const remote = readFileSync(codexFile(t.home), "utf8");
  assert.ok(remote.includes(`"X-Driftnet-Agent" = "codex" }\n${mine}\n${table}# <<< driftnet\n`), remote);
  assert.doesNotMatch(remote, /command|args|cwd|driftnet\.env/);

  // And back: nothing of the remote one is left, the token least of all. An old address under another client's name goes too.
  const doc = JSON.parse(readFileSync(cursorFile(t.home), "utf8"));
  doc.mcpServers.driftnet = { ...doc.mcpServers.driftnet, type: "http", serverUrl: "https://old.example.com", autoApprove: ["driftnet_stats"] };
  writeFileSync(cursorFile(t.home), JSON.stringify(doc));
  assert.equal(await t.run("--yes"), 0);
  for (const text of all()) assert.doesNotMatch(text, new RegExp(`${TOKEN}|dn\\.example|old\\.example|[Hh]eaders`));
  assert.deepEqual(entry("cursor"), { autoApprove: ["driftnet_stats"], command: "npx", args: ["-y", "driftnet", "mcp"], env: { DRIFTNET_AGENT: "cursor" } });
  assert.equal(entry("windsurf").disabled, true);
  const back = readFileSync(codexFile(t.home), "utf8");
  assert.ok(back.includes(`args = ["-y", "driftnet", "mcp"]\n${mine}\n[mcp_servers.driftnet.env]\nDRIFTNET_AGENT = "codex"\n\n${table}# <<< driftnet\n`), back);
});

test("init: a header the user added to a remote entry stays; the token is replaced however its header is written", async () => {
  const t = setup();
  const remote = (token: string) => t.run("--yes", "--client", "cursor", "--remote", "https://dn.example.com", "--token", token);
  assert.equal(await remote("old-token"), 0);
  const doc = JSON.parse(readFileSync(cursorFile(t.home), "utf8"));
  doc.mcpServers.driftnet = { ...doc.mcpServers.driftnet, type: "http" };
  doc.mcpServers.driftnet.headers = { "CF-Access-Client-Id": "me", authorization: "Bearer old-token" };
  writeFileSync(cursorFile(t.home), JSON.stringify(doc));
  assert.equal(await remote(TOKEN), 0);
  assert.equal(JSON.parse(readFileSync(cursorFile(t.home), "utf8")).mcpServers.driftnet.type, "http", "still true: it stays");
  assert.deepEqual(JSON.parse(readFileSync(cursorFile(t.home), "utf8")).mcpServers.driftnet.headers, {
    "CF-Access-Client-Id": "me",
    Authorization: `Bearer ${TOKEN}`,
    "X-Driftnet-Agent": "cursor",
  });
});

test("init: remote Cursor types and Codex headers the user added survive a re-run", async () => {
  const t = setup();
  const cursor = (token: string) => t.run("--yes", "--client", "cursor", "--remote", "https://dn.example.com", "--token", token);
  assert.equal(await cursor("old-token"), 0);
  const doc = JSON.parse(readFileSync(cursorFile(t.home), "utf8"));
  doc.mcpServers.driftnet.type = "streamable-http";
  writeFileSync(cursorFile(t.home), JSON.stringify(doc));
  assert.equal(await cursor(TOKEN), 0);
  assert.equal(JSON.parse(readFileSync(cursorFile(t.home), "utf8")).mcpServers.driftnet.type, "streamable-http");

  const codex = (token: string) => t.run("--yes", "--client", "codex", "--remote", "https://dn.example.com", "--token", token);
  assert.equal(await codex("old-codex-token"), 0);
  const f = codexFile(t.home);
  let text = readFileSync(f, "utf8");
  text = text.replace('"X-Driftnet-Agent" = "codex" }', '"X-Driftnet-Agent" = "codex", "CF-Access-Client-Id" = "me" }');
  writeFileSync(f, text);
  assert.equal(await codex(TOKEN), 0);
  text = readFileSync(f, "utf8");
  assert.match(text, /"CF-Access-Client-Id" = "me"/);
  assert.match(text, new RegExp(`Bearer ${TOKEN}`));
  assert.doesNotMatch(text, /old-codex-token/);
});

test("init: a config file that was there before is closed to other users once it holds the token, its backups too", { skip: process.platform === "win32" }, async () => {
  const t = setup();
  const files = [join(t.home, ".codeium", "windsurf", "mcp_config.json"), codexFile(t.home)];
  for (const [f, text] of [
    [files[0]!, '{ "mcpServers": {} }'],
    [files[1]!, 'model = "x"\n'],
  ] as const) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
    chmodSync(f, 0o644);
  }
  const mode = (f: string) => statSync(f).mode & 0o777;
  assert.equal(await t.run("--yes"), 0);
  assert.deepEqual(files.map(mode), [0o644, 0o644], "no token, not our business");
  assert.equal(await t.run("--yes", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  assert.deepEqual(files.map(mode), [0o600, 0o600]);
  for (const f of files) {
    assert.ok(readFileSync(f, "utf8").includes(TOKEN));
    // What an older driftnet left behind: the token in a file everyone may read, which the next run copies.
    chmodSync(f, 0o644);
  }
  assert.equal(await t.run("--yes"), 0);
  const copies = files.flatMap((f) => baks(dirname(f)).map((b) => join(dirname(f), b))).filter((b) => readFileSync(b, "utf8").includes(TOKEN));
  assert.ok(copies.length >= 1);
  assert.deepEqual([...new Set(copies.map(mode))], [0o600]);
});

test("init: an unchanged remote token config and its older backups are closed to other users", { skip: process.platform === "win32" }, async () => {
  const t = setup();
  const f = cursorFile(t.home);
  const remote = () => t.run("--yes", "--client", "cursor", "--remote", "https://dn.example.com", "--token", TOKEN);
  assert.equal(await remote(), 0);
  const oldBackup = `${f}.bak-driftnet-00000000000000`;
  writeFileSync(oldBackup, `old config with ${TOKEN}\n`, { mode: 0o644 });
  chmodSync(f, 0o644);
  t.out.length = 0;
  assert.equal(await remote(), 0);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(statSync(oldBackup).mode & 0o777, 0o600);
  assert.match(t.text(), /restricting access to saved tokens/);
});

test("init: --remote never writes the local location; going back to local drops the token", async () => {
  const data = mkdtempSync(join(tmpdir(), "driftnet-init-data-"));
  const t = setup({ claude: "fresh", env: { DRIFTNET_HOME: data, DRIFTNET_DB: join(data, "x.db") } });
  for (const f of [desktopFile(t.home), cursorFile(t.home), codexFile(t.home)]) mkdirSync(dirname(f), { recursive: true });
  assert.equal(await t.run("--yes", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  for (const f of [desktopFile(t.home), cursorFile(t.home), codexFile(t.home)]) assert.ok(!readFileSync(f, "utf8").includes(data), f);
  assert.ok(!t.calls.flat().join(" ").includes(data));
  assert.ok(!t.text().includes(data));
  assert.equal(await t.run("--yes"), 0);
  assert.deepEqual(envIn(desktopFile(t.home)), { DRIFTNET_AGENT: "claude-desktop", DRIFTNET_HOME: data, DRIFTNET_DB: join(data, "x.db") });
});

test("init: an existing Claude Code entry is left alone; with a custom location it says how to change it", async () => {
  const data = mkdtempSync(join(tmpdir(), "driftnet-init-data-"));
  const hint = /`claude mcp remove driftnet`, then run init again/;
  const t = setup({ claude: "exists", env: { DRIFTNET_HOME: data } });
  assert.equal(await t.run("--yes", "--client", "claude-code"), 0);
  assert.ok(!t.calls.some((c) => c[2] === "add" || c[2] === "remove"));
  assert.match(t.text(), /Claude Code\s+already set/);
  assert.match(t.text(), hint);
  assert.ok(t.text().includes(data));

  // No nagging when the entry already has it, on the default folder, or with --remote.
  t.out.length = 0;
  t.ctx.run = async (_cmd, args) => ({ code: 0, stdout: args[1] === "get" ? `driftnet:\n  Environment:\n    DRIFTNET_AGENT=claude-code\n    DRIFTNET_HOME=${data}\n` : "", stderr: "" });
  assert.equal(await t.run("--yes", "--client", "claude-code"), 0);
  assert.doesNotMatch(t.text(), hint);
  const d = setup({ claude: "exists" });
  assert.equal(await d.run("--yes", "--client", "claude-code"), 0);
  assert.doesNotMatch(d.text(), hint);
  const r = setup({ claude: "exists", env: { DRIFTNET_HOME: data } });
  assert.equal(await r.run("--yes", "--client", "claude-code", "--remote", "https://dn.example.com", "--token", TOKEN), 0);
  assert.doesNotMatch(r.text(), hint);
});

test("init: an old location left in the Claude Code entry is pointed out, and a new skill file does not claim the entry changed", async () => {
  const data = mkdtempSync(join(tmpdir(), "driftnet-init-data-"));
  const hint = /`claude mcp remove driftnet`, then run init again/;
  const entry =
    (...env: string[]) =>
    async (_cmd: string, args: string[]) => ({ code: 0, stdout: args[1] === "get" ? ["driftnet:", "  Environment:", ...env.map((e) => `    ${e}`)].join("\n") : "", stderr: "" });
  // The right home, but the old database wins over it.
  const t = setup({ claude: "exists", env: { DRIFTNET_HOME: data } });
  t.ctx.run = entry(`DRIFTNET_HOME=${data}`, "DRIFTNET_DB=/old/x.db");
  assert.equal(await t.run("--yes", "--client", "claude-code"), 0);
  assert.match(t.text(), hint);
  assert.doesNotMatch(t.text(), /local MCP server opens/, "only the skill was written");
  // Back on the default folder.
  const d = setup({ claude: "exists" });
  d.ctx.run = entry("DRIFTNET_HOME=/old");
  assert.equal(await d.run("--yes", "--client", "claude-code"), 0);
  assert.match(d.text(), hint);
});

test("init: Codex env written in less common TOML survives a re-run, or is refused, never broken", async () => {
  const one = mkdtempSync(join(tmpdir(), "driftnet-init-one-"));
  const t = setup({ env: { DRIFTNET_HOME: one } });
  assert.equal(await t.run("--yes", "--client", "codex"), 0);
  const file = codexFile(t.home);
  const first = readFileSync(file, "utf8");
  writeFileSync(
    file,
    first
      .replace("[mcp_servers.driftnet.env]", "[mcp_servers.driftnet.env] # mine")
      .replace("DRIFTNET_HOME =", "'DRIFTNET_HOME' =")
      .replace("# <<< driftnet", 'HTTPS_PROXY = "http://p:1"\n# <<< driftnet'),
  );
  assert.equal(await t.run("--yes", "--client", "codex"), 0);
  assert.equal(readFileSync(file, "utf8").match(/DRIFTNET_HOME/g)!.length, 1, "one key, not two");
  assert.match(readFileSync(file, "utf8"), /HTTPS_PROXY = "http:\/\/p:1"/);

  const multi = first.replace("# <<< driftnet", 'NOTE = """\n[not a table]\n"""\n# <<< driftnet').replace(JSON.stringify(one), '"/elsewhere"');
  writeFileSync(file, multi);
  t.out.length = 0;
  assert.equal(await t.run("--yes", "--client", "codex"), 1);
  assert.match(t.text(), /multi-line value/);
  assert.equal(readFileSync(file, "utf8"), multi);
});

test("install doc: copies agree and name every MCP tool", () => {
  const txt = readFileSync(join(ROOT, "docs", "llms-install.txt"), "utf8");
  assert.equal(readFileSync(join(ROOT, "docs", "agents", "install.md"), "utf8"), txt, "docs/agents/install.md must equal docs/llms-install.txt");
  const mcp = readFileSync(join(ROOT, "apps", "server", "src", "mcp.ts"), "utf8");
  const tools = [...mcp.matchAll(/registerTool\(\s*"(driftnet_[a-z_]+)"/g)].map((m) => m[1]!);
  assert.equal(tools.length, 16);
  for (const name of tools) assert.ok(txt.includes(name), `install doc mentions ${name}`);
  assert.ok(txt.split("\n").length <= 120);
  assert.match(txt, /22\.19/);
  assert.match(txt, /init --yes/);
});
