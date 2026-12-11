import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { crc32, deflateSync } from "node:zlib";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const cli = process.argv[2];
assert.ok(cli && isAbsolute(cli), "Pass an absolute path to the installed Pi CLI");
const repo = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "gentle-images-rpc-"));
const cwd = join(root, "project");
const profile = join(root, "profile");
const trace = join(root, "trace");
const fixture = join(root, "fixture.mjs");
// A valid PNG with CRCs computed independently of the extension.
function chunk(tag, body = Buffer.alloc(0)) {
  const data = Buffer.concat([Buffer.from(tag), body]);
  const result = Buffer.alloc(data.length + 8);
  result.writeUInt32BE(body.length);
  data.copy(result, 4);
  result.writeUInt32BE(crc32(data), result.length - 4);
  return result;
}
const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", Buffer.from("00000001000000010806000000", "hex")),
  chunk("IDAT", deflateSync(Buffer.from([0, 1, 2, 3, 255]))), chunk("IEND")]).toString("base64");
let chatError;
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/v1/chat/completions");
    const bytes = [];
    for await (const data of request) bytes.push(data);
    const raw = Buffer.concat(bytes).toString();
    assert.ok(!raw.includes(png) && !raw.includes("data:image/"), "Preview bytes leaked into the model request");
    const { messages } = JSON.parse(raw);
    const last = messages.at(-1);
    let delta, reason;
    if (last.role === "tool") {
      delta = { content: "Fixture complete." }; reason = "stop";
    } else {
      const msg = typeof last.content === "string" ? last.content : last.content.map(x => x.text).join(" ");
      const name = /smoke ([a-z]+)/.exec(msg)?.[1];
      assert.ok(name, "Unexpected fake model prompt");
      delta = { tool_calls: [{ index: 0, id: "call_" + name, type: "function", function: {
        name: "generate_image", arguments: JSON.stringify({ prompt: name, filename: name + ".png" })
      } }] };
      reason = "tool_calls";
    }
    const chunk = (delta, finish_reason) => ({ id:"chatcmpl-fixture", object:"chat.completion.chunk", created:1,
      model:"smoke", choices:[{ index:0, delta, finish_reason }] });
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const block of [chunk({ role:"assistant", ...delta }, null), chunk({}, reason), "[DONE]"]) {
      response.write("data: " + (typeof block === "string" ? block : JSON.stringify(block)) + "\n\n");
    }
    response.end();
  } catch (error) {
    chatError = error;
    response.writeHead(500).end("Synthetic test model rejected request");
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const modelBase = "http://127.0.0.1:" + server.address().port;
await mkdir(cwd);
await mkdir(profile);
await writeFile(join(profile, "models.json"), JSON.stringify({ providers: {
  "image-fixture": { baseUrl: modelBase + "/v1", api: "openai-completions", apiKey: "synthetic-chat-key", models: [
    { id: "smoke", input: ["text", "image"], contextWindow: 128000, maxTokens: 1024 },
  ] },
} }));
await writeFile(join(profile, "settings.json"), JSON.stringify({ packages: [repo], retry: { enabled: false } }));
await writeFile(fixture, `
import { appendFileSync } from "node:fs";
const trace = ${JSON.stringify(trace)};
const png = ${JSON.stringify(png)};
const modelBase = ${JSON.stringify(modelBase)};
let fetchLocal;
const log = (event) => appendFileSync(trace, event + "\\n");
const fetchFixture = async (input, options) => {
  const request = new Request(input, options);
  if (request.url === "https://api.openai.com/v1/images/generations") {
    if (request.headers.get("authorization") !== "Bearer synthetic-image-key") throw Error("wrong image key");
    const params = await request.json();
    if (params.n !== 1 || params.model !== "gpt-image-2.5-flare") throw Error("unexpected image request");
    log("image " + params.prompt);
    return Response.json({ data: [{ b64_json: png }] });
  }
  if (request.url === modelBase + "/v1/chat/completions") return fetchLocal(request);
  log("blocked");
  throw Error("Outbound calls forbidden by RPC smoke fixture");
};
export default function (pi) {
  pi.on("session_start", () => {
    if (globalThis.fetch !== fetchFixture) fetchLocal = globalThis.fetch;
    globalThis.fetch = fetchFixture;
  });
}
`);
const env = {};
for (const k of ["PATH", "Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) {
  if (process.env[k]) env[k] = process.env[k];
}
Object.assign(env, { HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, PI_CODING_AGENT_DIR: profile,
  PI_OFFLINE: "1", CI: "1", OPENAI_IMAGE_API_KEY: "synthetic-image-key" });

const child = spawn(process.execPath, [cli, "--mode", "rpc", "--extension", fixture,
  "--no-session", "--no-builtin-tools", "--provider", "image-fixture", "--model", "smoke"],
  { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
const history = [];
let stderr = "";
let waiter;
const exited = new Promise((done) => child.once("close", done));
child.stderr.on("data", (bytes) => { stderr += bytes.toString(); });
child.stdin.on("error", () => {});
for (const errorEvent of ["error", "close"]) child.on(errorEvent, () => waiter?.());
const lines = createInterface({ input: child.stdout });
lines.on("line", (line) => {
  try { history.push(JSON.parse(line)); } catch { history.push({ other: line }); }
  waiter?.();
});
function send(record) { child.stdin.write(JSON.stringify(record) + "\n"); }
function wait(predicate, start = 0) {
  const timeout = 20_000;
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      waiter = undefined;
      fail(new Error("Timed out waiting for RPC. " + JSON.stringify(history.slice(-8)) + "\n" + stderr));
    }, timeout);
    const poll = () => {
      const row = history.slice(start).find(predicate);
      if (!row && child.exitCode === null) return;
      clearTimeout(timer);
      waiter = undefined;
      if (row) done(row); else fail(new Error("Pi closed: " + stderr));
    };
    waiter = poll;
    poll();
  });
}
let seq = 0;
async function command(type, fields = {}) {
  const id = "smoke-" + ++seq;
  send({ type, id, ...fields });
  const response = await wait((e) => e.type === "response" && e.id === id);
  assert.equal(response.success, true, JSON.stringify(response));
  return response.data;
}
const prompts = (start = 0) => history.slice(start).filter(e => e.type === "extension_ui_request" && e.method === "confirm");
async function generate(name, ask) {
  const start = history.length;
  await command("prompt", { message: "smoke " + name });
  if (ask) {
    const dialog = await wait(e => e.type === "extension_ui_request" && e.method === "confirm", start);
    assert.match(dialog.title, /OpenAI images/);
    send({ type: "extension_ui_response", id: dialog.id, confirmed: true });
  }
  const result = await wait(e => e.type === "tool_execution_end" && e.toolName === "generate_image", start);
  assert.equal(result.isError, false, JSON.stringify(result) + "\n" + stderr + "\n" + await readFile(trace, "utf8").catch(() => "(no image trace)"));
  const images = result.result.content.filter(b => b.type === "image");
  assert.deepEqual(images, [{ type: "image", data: png, mimeType: "image/png" }]);
  const saved = await readFile(join(cwd, "artifacts", name + ".png"), "base64");
  assert.equal(saved, png);
  await wait(e => e.type === "agent_settled", start);
  assert.equal(prompts(start).length, Number(ask));
}
try {
  const commands = await command("get_commands");
  assert.ok(commands.commands.some(c => c.name === "images-revoke" || c.name === "/images-revoke"), JSON.stringify(commands));
  await generate("first", true);
  await generate("second", false);
  await command("prompt", { message: "/images-revoke" });
  await generate("third", true);
  await command("new_session");
  await generate("fourth", true);
  assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"),
    ["image first", "image second", "image third", "image fourth"]);
  assert.equal(chatError, undefined);
  assert.equal(prompts().length, 3);
  console.log("Pi RPC: installed package, per-chat prompts, revoke, new session, PNG result and no preview echo passed.");
} finally {
  lines.close();
  child.stdin.end();
  child.kill();
  await exited;
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
