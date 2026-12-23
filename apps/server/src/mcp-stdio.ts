import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDriftnet, loadHomeEnv, loadPlugins } from "@driftnet/core";
import { createMcpServer } from "./mcp.ts";

// Local MCP for agents on the same machine (Claude Code, pi, Hermes…).
// stdout is the protocol channel, so route logs to stderr.
console.log = console.error;
const own = { ...process.env };
loadHomeEnv();
/** The settings as they are now: the page may have changed the file since this process started. */
const reload = () => {
  const env = { ...own };
  loadHomeEnv(env);
  return env;
};
await loadPlugins();
const dn = createDriftnet();
for (const w of dn.warnings) console.error(`⚠️  ${w}`);
// Search by meaning with the vectors the running driftnet keeps; this process embeds only the queries.
await dn.semantic.configure(process.env, { queryOnly: true, reload }).then(
  (line) => console.error(line),
  (e) => console.error(`semantic search: off (${e instanceof Error ? e.message : "error"})`),
);
await createMcpServer(dn, process.env.DRIFTNET_AGENT ?? "local", { includeShareNotes: true }).connect(new StdioServerTransport());
