import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";

// Load the actual tool entry point without the installed runtime or its settings.
const imports = new Map([
  ["typebox", `export const Type = {
    Object: (properties, options) => ({ properties, ...options }),
    String: options => ({ type: "string", ...options }), Optional: schema => ({ ...schema, optional: true }),
  };`],
  ["@earendil-works/pi-coding-agent", "export const withFileMutationQueue = async (_path, work) => work();"],
  ["@earendil-works/pi-ai", "export const StringEnum = (values, options) => ({ type: 'string', enum: values, ...options });"],
]);
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith("/extensions/openai-images.ts") && imports.has(specifier)) {
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(imports.get(specifier))}` };
    }
    return nextResolve(specifier, context);
  },
});
// Resolve via the package manifest so the tests cover the installed entry point.
const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const originalEnv = process.env;
const startup = [];
const originalFetch = globalThis.fetch;
let register;
let initial;
try {
  process.env = { OPENAI_IMAGE_API_KEY: "synthetic-startup-key" };
  globalThis.fetch = async () => { startup.push("fetch"); throw new Error("Unexpected startup fetch"); };
  const extension = manifest.pi.extensions.find((path) => path === "./extensions/openai-images.ts");
  assert.ok(extension, "The package manifest must load the independent image extension");
  ({ default: register } = await import(new URL(`../${extension.slice(2)}`, import.meta.url)));
  initial = install();
} finally {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
  hook.deregister();
}

function install() {
  let tool;
  const commands = new Map();
  const events = new Map();
  register({
    registerTool(definition) { assert.equal(tool, undefined); tool = definition; },
    registerCommand(name, definition) { commands.set(name, definition); },
    on(name, handler) { events.set(name, handler); },
  });
  return { tool, commands, events };
}

const KEY = "synthetic-secret-image-key";
const PROMPT = "A café at dusk — 星";
const FILE = "poster.png";
const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
function chunk(name, payload = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(12 + payload.length);
  bytes.writeUInt32BE(payload.length);
  bytes.write(name, 4);
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}
const header = Buffer.from("00000001000000010806000000", "hex");
const image = (idat = deflateSync(Buffer.from([0, 1, 2, 3, 255]))) =>
  Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", idat), chunk("IEND")]);
const png = image();
function response(bytes = png) {
  return Response.json({ data: [{ b64_json: bytes.toString("base64") }] });
}

const keepTestTemp = process.env.GENTLE_IMAGES_KEEP_TEST_TMP === "1";

async function setup(t, { fetchReply = () => response(), hasUI = true, confirm = () => true, key = KEY, signal } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "gentle-images-test-"));
  if (!keepTestTemp) t.after(() => rm(cwd, { recursive: true, force: true }));
  const events = [];
  const requests = [];
  const env = { OPENAI_API_KEY: "synthetic-other-key" };
  if (key !== null) env.OPENAI_IMAGE_API_KEY = key;
  t.mock.method(globalThis, "fetch", async (...args) => {
    events.push(["fetch"]);
    requests.push(args);
    return fetchReply(...args);
  });
  const instance = install();
  const manager = { id: "session-a", getSessionId() { return this.id; } };
  const signalFor = (options) => options.signal ?? signal;
  const ui = { confirm: async (...args) => { events.push(["confirm", ...args]); return confirm(...args); },
    notify: (...args) => events.push(["notify", ...args]) };
  return {
    cwd, events, requests, instance, manager,
    revoke() { return instance.commands.get("images-revoke").handler("", { hasUI, ui }); },
    run(params = { prompt: PROMPT, filename: FILE }, workdir = cwd, options = {}) {
      const original = process.env;
      process.env = options.key === undefined ? env : { OPENAI_IMAGE_API_KEY: options.key };
      try {
        return (options.instance ?? instance).tool.execute("call", params, signalFor(options), undefined, {
          cwd: workdir, hasUI: options.hasUI ?? hasUI, ui,
          sessionManager: options.manager === undefined ? manager : options.manager,
        });
      } finally { process.env = original; }
    },
  };
}

function success(path, preview = png) {
  const content = [{ type: "text", text: path }];
  if (preview) content.push({ type: "image", data: preview.toString("base64"), mimeType: "image/png" });
  return { content, details: { path } };
}

function named(filename) { return { prompt: PROMPT, filename }; }
function eventNames(f) { return f.events.map(([event]) => event); }
function errorText(result) { assert.equal(result.isError, true); return result.content[0].text; }

async function rejected(f, reason, expectedEvents, files = []) {
  assert.deepEqual(await f.run(), { isError: true, content: [{ type: "text", text: reason }], details: {} });
  assert.deepEqual(f.events.map(([event]) => event), expectedEvents);
  assert.equal(f.requests.length, expectedEvents.filter((event) => event === "fetch").length);
  assert.deepEqual(await readdir(f.cwd), files);
}

test("registers only generate_image without network startup", () => {
  const { tool, commands, events } = initial;
  assert.equal(tool.name, "generate_image");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["prompt", "filename", "quality"]);
  const { quality } = tool.parameters.properties;
  assert.equal(quality.optional, true);
  assert.equal(quality.type, "string");
  assert.deepEqual(quality.enum, ["low", "medium"]);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(startup, []);
  assert.deepEqual([...commands.keys()], ["images-revoke"]);
  assert.deepEqual([...events.keys()], ["session_start", "session_shutdown", "context"]);
  assert.deepEqual(manifest.pi.extensions, ["./extensions/openai-images.ts"]);
});

test("one explicit approval sends the fixed UTF-8 request and writes exactly the returned PNG", async (t) => {
  const controller = new AbortController();
  const f = await setup(t, { signal: controller.signal });
  const result = await f.run();
  assert.deepEqual(result, success("artifacts/poster.png"));
  assert.deepEqual(f.events.map(([name]) => name), ["confirm", "fetch"]);
  assert.match(f.events[0][2], /API credits/i);
  assert.doesNotMatch(JSON.stringify(f.events[0]), /synthetic-secret|A café/);
  assert.ok(f.events[0][3].signal instanceof AbortSignal);
  assert.match(f.events[0][2], /multiple prompts.*each time/);
  assert.equal(f.requests.length, 1);
  const [[url, options]] = f.requests;
  assert.equal(url, "https://api.openai.com/v1/images/generations");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${KEY}`);
  assert.equal(new Headers(options.headers).get("content-type"), "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(options.body), {
    model: "gpt-image-2.5-flare", prompt: PROMPT, n: 1, quality: "low", size: "1024x1024", output_format: "png",
  });
  assert.deepEqual(await readdir(join(f.cwd, "artifacts")), [FILE]);
  assert.deepEqual(await readFile(join(f.cwd, "artifacts", FILE)), png);
});

test("accepts only low and medium quality in the request payload", async (t) => {
  const f = await setup(t);
  for (const quality of ["low", "medium"]) {
    const filename = `${quality}.png`;
    assert.deepEqual(await f.run({ ...named(filename), quality }), success(`artifacts/${filename}`));
    assert.deepEqual(await readFile(join(f.cwd, "artifacts", filename)), png);
  }
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "fetch"]);
  assert.deepEqual(f.requests.map(([, { body }]) => JSON.parse(body)), ["low", "medium"].map((quality) => ({
    model: "gpt-image-2.5-flare", prompt: PROMPT, n: 1, quality, size: "1024x1024", output_format: "png",
  })));
});

test("rejects non-enum quality before approval, POST, or writing", async (t) => {
  const f = await setup(t);
  for (const quality of ["high", "auto", "LOW", "Medium", "medium ", "", null, 1, ["medium"]]) {
    const result = await f.run({ ...named(FILE), quality });
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.events, []);
    assert.deepEqual(await readdir(f.cwd), []);
    assert.deepEqual(result, {
      isError: true, content: [{ type: "text", text: 'Image quality must be "low" or "medium".' }], details: {},
    });
  }
});

test("defaults to a generated PNG basename", async (t) => {
  const f = await setup(t);
  const result = await f.run({ prompt: PROMPT });
  const path = result.details.path;
  assert.match(path, /^artifacts\/image-[a-f0-9-]+\.png$/);
  assert.deepEqual(result, success(path));
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await readdir(join(f.cwd, "artifacts")), [path.split("/")[1]]);
  assert.deepEqual(await readFile(join(f.cwd, path)), png);
});

for (const [name, config, reason, events] of [
  ["headless", { hasUI: false }, "Image generation requires interactive approval.", []],
  ["denied", { confirm: () => false }, "Image generation was not approved.", ["confirm"]],
  ["non-boolean approval", { confirm: () => "yes" }, "Image generation was not approved.", ["confirm"]],
  ["dialog failure", { confirm: () => { throw new Error(KEY); } }, "Image generation was not approved.", ["confirm"]],
  ["missing dedicated key despite other keys", { key: null }, "Set OPENAI_IMAGE_API_KEY in the process environment before generating images.", []],
  ["blank dedicated key", { key: "  " }, "Set OPENAI_IMAGE_API_KEY in the process environment before generating images.", []],
  ["already canceled", { signal: AbortSignal.abort(KEY) }, "Image generation was canceled.", []],
]) {
  test(name, async (t) => rejected(await setup(t, config), reason, events));
}

test("cancel during confirmation even if the UI reports approval", async (t) => {
  const controller = new AbortController();
  const f = await setup(t, { signal: controller.signal, confirm: () => { controller.abort(KEY); return true; } });
  await rejected(f, "Image generation was canceled.", ["confirm"]);
});

test("rejects names that are not simple PNG basenames and does not request or create anything", async (t) => {
  const f = await setup(t);
  for (const filename of ["../escape.png", "..\\escape.png", "sub/escape.png", "C:\\escape.png", "/escape.png", "foo.png:stream", "aux.png", "poster.png\n", "poster.jpg", ""]) {
    assert.deepEqual(await f.run({ prompt: PROMPT, filename }), {
      isError: true, content: [{ type: "text", text: "Use a simple PNG filename (for example, image.png)." }], details: {},
    });
  }
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await readdir(f.cwd), []);
});

test("rejects an empty prompt without prompting or requesting", async (t) => {
  const f = await setup(t);
  assert.deepEqual(await f.run({ prompt: " " }), {
    isError: true, content: [{ type: "text", text: "Provide a non-empty image prompt." }], details: {},
  });
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await readdir(f.cwd), []);
});

test("does not overwrite an existing file or request an image for it", async (t) => {
  const f = await setup(t);
  await mkdir(join(f.cwd, "artifacts"));
  const target = join(f.cwd, "artifacts", FILE);
  await writeFile(target, "original");
  await rejected(f, "An artifact with that filename already exists.", [], ["artifacts"]);
  assert.deepEqual(await readdir(join(f.cwd, "artifacts")), [FILE]);
  assert.equal(await readFile(target, "utf8"), "original");
});

test("does not overwrite a file that appeared during the request", async (t) => {
  const f = await setup(t, { fetchReply: async () => {
    await mkdir(join(f.cwd, "artifacts"));
    await writeFile(join(f.cwd, "artifacts", FILE), "original");
    return response();
  } });
  await rejected(f, "An artifact with that filename already exists.", ["confirm", "fetch"], ["artifacts"]);
  assert.deepEqual(await readdir(join(f.cwd, "artifacts")), [FILE]);
  assert.equal(await readFile(join(f.cwd, "artifacts", FILE), "utf8"), "original");
});

test("does not follow a symlink or junction at artifacts", async (t) => {
  const f = await setup(t);
  const outside = await mkdtemp(join(tmpdir(), "gentle-images-outside-"));
  if (!keepTestTemp) t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(await realpath(outside), join(f.cwd, "artifacts"), process.platform === "win32" ? "junction" : "dir");
  await rejected(f, "Workspace artifacts must be a real directory, not a link.", [], ["artifacts"]);
  assert.deepEqual(await readdir(outside), []);
});

test("revalidates the directory after fetching", async (t) => {
  const outside = await mkdtemp(join(tmpdir(), "gentle-images-outside-"));
  if (!keepTestTemp) t.after(() => rm(outside, { recursive: true, force: true }));
  const f = await setup(t, { fetchReply: async () => {
    await symlink(await realpath(outside), join(f.cwd, "artifacts"), process.platform === "win32" ? "junction" : "dir");
    return response();
  } });
  await rejected(f, "Workspace artifacts must be a real directory, not a link.", ["confirm", "fetch"], ["artifacts"]);
  assert.deepEqual(await readdir(outside), []);
});

test("does not create artifacts through a replaced workspace root", async (t) => {
  const f = await setup(t, { fetchReply: async () => {
    await rename(join(f.cwd, "workspace"), join(f.cwd, "old"));
    await symlink(join(f.cwd, "outside"), join(f.cwd, "workspace"),
      process.platform === "win32" ? "junction" : "dir");
    return response();
  } });
  const workspace = join(f.cwd, "workspace");
  const outside = join(f.cwd, "outside");
  await mkdir(workspace);
  await mkdir(outside);
  await writeFile(join(outside, "canary"), "untouched");
  assert.deepEqual(await f.run({ prompt: PROMPT, filename: FILE }, workspace), {
    isError: true,
    content: [{ type: "text", text: "Workspace artifacts must be a real directory, not a link." }],
    details: {},
  });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(await readdir(outside), ["canary"]);
  assert.equal(await readFile(join(outside, "canary"), "utf8"), "untouched");
  assert.deepEqual(await readdir(join(f.cwd, "old")), []);
});

const invalid = "OpenAI Images returned an invalid image response.";
const failure = "The OpenAI Images request failed.";
for (const [name, fetchReply, reason] of [
  ["provider error", () => new Response(`${KEY} / ${PROMPT}`, { status: 401, headers: { "x-secret": KEY } }), failure],
  ["redirect", () => new Response(null, { status: 302, headers: { location: `https://example.invalid/${KEY}` } }), failure],
  ["network exception", () => { throw new Error(`${KEY} / ${PROMPT}`); }, failure],
  ["invalid JSON", () => new Response(KEY), invalid],
  ["URL instead of PNG", () => Response.json({ data: [{ url: `https://example.invalid/${KEY}` }] }), invalid],
  ["multiple images", () => Response.json({ data: [{ b64_json: png.toString("base64") }, {}] }), invalid],
  ["invalid base64", () => Response.json({ data: [{ b64_json: `${png.toString("base64")}!` }] }), invalid],
  ["signature without complete PNG", () => response(SIGNATURE), invalid],
  ["corrupt checksum", () => response(Buffer.concat([png.subarray(0, -1), Buffer.from([png.at(-1) ^ 1])])), invalid],
  ["invalid PNG raster", () => response(image(deflateSync(Buffer.from([6, 1, 2, 3, 255])))), invalid],
  ["oversized declared body", () => new Response("{}", { headers: { "content-length": "1000000000" } }), invalid],
  ["oversized streamed body", () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new Uint8Array(16 * 1024 * 1024 + 1)); stream.close(); } })), invalid],
]) {
  test(name, async (t) => rejected(await setup(t, { fetchReply }), reason, ["confirm", "fetch"]));
}

test("canceling after dispatch stops processing without writing or retrying", async (t) => {
  const controller = new AbortController();
  const f = await setup(t, { fetchReply: () => {
    controller.abort(KEY);
    return response();
  } });
  assert.equal(errorText(await f.run(named(FILE), f.cwd, { signal: controller.signal })), "Image generation was canceled.");
  assert.deepEqual(eventNames(f), ["confirm", "fetch"]);
  assert.deepEqual(await readdir(f.cwd), []);
  assert.equal(f.requests[0][1].signal.aborted, true);
  assert.deepEqual(await f.run(), success("artifacts/poster.png"));
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "fetch"]);
});

test("passes a bounded deadline into fetch and cancels a stalled response body", async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  let streamCanceled = false;
  const f = await setup(t, { fetchReply: () => new Response(new ReadableStream({
    pull() { deadline.abort(KEY); }, cancel() { streamCanceled = true; },
  })) });
  await rejected(f, "The OpenAI Images request timed out.", ["confirm", "fetch"]);
  assert.equal(timeout.mock.callCount(), 1);
  const [ms] = timeout.mock.calls[0].arguments;
  assert.ok(Number.isInteger(ms) && ms > 0 && ms <= 120_000);
  assert.equal(f.requests[0][1].signal.aborted, true);
  assert.equal(streamCanceled, true);
});


test("approval covers multiple images in one chat, including two calls waiting together", async (t) => {
  const gate = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  const f = await setup(t, { confirm() { prompted.resolve(); return gate.promise; } });
  const first = f.run();
  await prompted.promise;
  const second = f.run(named("second.png"));
  assert.deepEqual(eventNames(f), ["confirm"]);
  gate.resolve(true);
  assert.deepEqual(await first, success("artifacts/poster.png"));
  assert.deepEqual(await second, success("artifacts/second.png"));
  assert.deepEqual(await f.run(named("third.png")), success("artifacts/third.png"));
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "fetch", "fetch"]);
});

test("reserves a destination before waiting for approval", async (t) => {
  const decision = Promise.withResolvers();
  const f = await setup(t, { confirm: () => decision.promise });
  const first = f.run();
  const duplicate = f.run(named(FILE), f.cwd, { instance: install() });
  try {
    const result = await Promise.race([duplicate, nextTurn()]);
    assert.deepEqual(eventNames(f), ["confirm"]);
    assert.equal(f.requests.length, 0);
    assert.deepEqual(await readdir(f.cwd), []);
    assert.deepEqual(result, {
      isError: true, content: [{ type: "text", text: "An image with that filename is already in progress." }], details: {},
    });
  } finally {
    decision.resolve(false);
    await Promise.allSettled([first, duplicate]);
  }
  assert.equal(errorText(await first), "Image generation was not approved.");
});

test("rejects a duplicate through a canonical workspace alias while the first POST is pending", async (t) => {
  const sent = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const f = await setup(t, { fetchReply() { sent.resolve(); return reply.promise.then(() => response()); } });
  const workspace = join(f.cwd, "workspace");
  const alias = join(f.cwd, "alias");
  await mkdir(workspace);
  await symlink(workspace, alias, process.platform === "win32" ? "junction" : "dir");
  const first = f.run(named(FILE), workspace);
  const other = install();
  let duplicate;
  try {
    await Promise.race([sent.promise, nextTurn()]);
    assert.deepEqual(eventNames(f), ["confirm", "fetch"]);
    for (const name of process.platform === "win32" ? [FILE, FILE.toUpperCase()] : [FILE]) {
      duplicate = f.run(named(name), alias, { instance: other });
      const result = await Promise.race([duplicate, nextTurn()]);
      assert.equal(f.requests.length, 1);
      assert.deepEqual(eventNames(f), ["confirm", "fetch"]);
      assert.deepEqual(await readdir(workspace), []);
      assert.deepEqual(result, {
        isError: true, content: [{ type: "text", text: "An image with that filename is already in progress." }], details: {},
      });
    }
  } finally {
    reply.resolve();
    await Promise.allSettled([first, duplicate]);
  }
  assert.deepEqual(await first, success("artifacts/poster.png"));
  assert.deepEqual(await readdir(join(workspace, "artifacts")), [FILE]);
  assert.deepEqual(await readFile(join(workspace, "artifacts", FILE)), png);
});

test("overlaps two POSTs in one workspace, rejects a third, and releases a slot on success", async (t) => {
  const reply = Promise.withResolvers();
  const f = await setup(t, { fetchReply() { return reply.promise.then(() => response()); } });
  const otherWorkspace = join(f.cwd, "other-workspace");
  await mkdir(otherWorkspace);
  const first = f.run();
  const second = f.run(named("second.png"));
  let third;
  let independent;
  try {
    await nextTurn();
    assert.deepEqual(eventNames(f), ["confirm", "fetch", "fetch"]);
    third = f.run(named("third.png"), f.cwd, { instance: install() });
    const result = await Promise.race([third, nextTurn()]);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(eventNames(f), ["confirm", "fetch", "fetch"]);
    assert.deepEqual(await readdir(f.cwd), ["other-workspace"]);
    assert.deepEqual(result, {
      isError: true, content: [{ type: "text", text: "Two image generations are already in progress in this workspace." }], details: {},
    });
    independent = f.run(named(FILE), otherWorkspace, { instance: install() });
    await nextTurn();
    assert.deepEqual(eventNames(f), ["confirm", "fetch", "fetch", "confirm", "fetch"]);
  } finally {
    reply.resolve();
    await Promise.allSettled([first, second, third, independent]);
  }
  assert.deepEqual(await first, success("artifacts/poster.png"));
  assert.deepEqual(await second, success("artifacts/second.png"));
  assert.deepEqual(await independent, success("artifacts/poster.png"));
  assert.deepEqual(await readdir(join(f.cwd, "artifacts")), [FILE, "second.png"]);
  assert.deepEqual(await f.run(named("third.png")), success("artifacts/third.png"));
  assert.equal(f.requests.length, 4);
  assert.deepEqual(await readdir(join(f.cwd, "artifacts")), [FILE, "second.png", "third.png"]);
});

test("case-differing canonical workspaces with distinct identities have independent slots", async (t) => {
  const reply = Promise.withResolvers();
  const f = await setup(t, { fetchReply: () => reply.promise.then(() => new Response(null, { status: 503 })) });
  // Simulate a case-sensitive directory without needing to change OS settings.
  const roots = [join(f.cwd, "Work"), join(f.cwd, "work")];
  const identities = new Map(roots.map((path, i) => [path, {
    dev: 1n, ino: (1n << 54n) + BigInt(i), isDirectory: () => true, isSymbolicLink: () => false,
  }]));
  const { realpathSync, lstatSync } = fs;
  const canonical = t.mock.method(fs, "realpathSync", (path, options) =>
    identities.has(path) ? path : realpathSync(path, options));
  const stat = t.mock.method(fs, "lstatSync", (path, options) =>
    identities.get(path) ?? lstatSync(path, options));
  syncBuiltinESMExports();
  const instances = roots.map(() => install());
  const pending = [];
  try {
    for (const filename of [FILE, "second.png"]) {
      pending.push(...roots.map((root, i) => f.run(named(filename), root, { instance: instances[i] })));
      await nextTurn();
      assert.equal(f.requests.length, pending.length);
      assert.ok(f.requests.every(([, options]) => options.method === "POST"));
    }
    assert.equal(eventNames(f).filter((name) => name === "confirm").length, 2);
    assert.deepEqual(await readdir(f.cwd), []);
  } finally {
    reply.resolve();
    await Promise.allSettled(pending);
    canonical.mock.restore();
    stat.mock.restore();
    syncBuiltinESMExports();
  }
  for (const call of pending) assert.equal(errorText(await call), failure);
  assert.deepEqual(await readdir(f.cwd), []);
});

test("a denied approval releases the same destination for a later call", async (t) => {
  let approved = false;
  const f = await setup(t, { confirm: () => approved });
  await rejected(f, "Image generation was not approved.", ["confirm"]);
  approved = true;
  assert.deepEqual(await f.run(), success("artifacts/poster.png"));
  assert.deepEqual(eventNames(f), ["confirm", "confirm", "fetch"]);
});

test("a failed POST releases the same destination for a later call", async (t) => {
  let attempts = 0;
  const f = await setup(t, { fetchReply() {
    if (++attempts === 1) throw new Error("synthetic offline");
    return response();
  } });
  await rejected(f, failure, ["confirm", "fetch"]);
  assert.deepEqual(await f.run(), success("artifacts/poster.png"));
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "fetch"]);
});

test("an earlier approval cannot authorize a different or unidentified session", async (t) => {
  let approved = true;
  const f = await setup(t, { confirm: () => approved });
  assert.deepEqual(await f.run(), success("artifacts/poster.png"));
  approved = false;
  assert.match(errorText(await f.run(named("unknown.png"), f.cwd, { manager: null })), /active interactive session/);
  const other = { getSessionId: () => "session-a" };
  assert.match(errorText(await f.run(named("different-manager.png"), f.cwd, { manager: other })), /not approved/);
  f.manager.id = "session-b";
  assert.match(errorText(await f.run(named("different-id.png"))), /not approved/);
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "confirm", "confirm"]);
});

test("resuming the same ID or shutting down does not restore a consent decision", async (t) => {
  let approved = true;
  const f = await setup(t, { confirm: () => approved });
  assert.deepEqual(await f.run(), success("artifacts/poster.png"));
  approved = false;
  f.instance.events.get("session_shutdown")();
  assert.match(errorText(await f.run(named("closed.png"))), /active interactive session/);
  f.instance.events.get("session_start")();
  assert.match(errorText(await f.run(named("resumed.png"))), /not approved/);
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "confirm"]);
});

test("a key change requires a new approval and an existing grant never allows headless requests", async (t) => {
  let approved = true;
  const f = await setup(t, { confirm: () => approved });
  assert.deepEqual(await f.run(), success("artifacts/poster.png"));
  approved = false;
  assert.match(errorText(await f.run(named("headless.png"), f.cwd, { hasUI: false })), /interactive approval/);
  assert.match(errorText(await f.run(named("new-key.png"), f.cwd, { key: "synthetic-other-project" })), /not approved/);
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "confirm"]);
});

test("switching session identity while the dialog is open does not grant consent", async (t) => {
  const gate = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  const f = await setup(t, { confirm() { prompted.resolve(); return gate.promise; } });
  const old = f.run();
  await prompted.promise;
  f.manager.id = "other-session";
  gate.resolve(true);
  assert.match(errorText(await old), /canceled/);
  assert.deepEqual(eventNames(f), ["confirm"]);
});

test("revocation rejects a late click and forces an independent new confirmation", async (t) => {
  const late = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  let calls = 0;
  const f = await setup(t, { confirm() {
    if (++calls === 1) { prompted.resolve(); return late.promise; }
    return false;
  } });
  const old = f.run();
  await prompted.promise;
  await f.revoke();
  assert.match(errorText(await old), /canceled/);
  late.resolve(true);
  assert.match(errorText(await f.run(named("new.png"))), /not approved/);
  assert.deepEqual(eventNames(f), ["confirm", "notify", "confirm"]);
});

test("revocation after dispatch aborts the local request and prevents the save", async (t) => {
  const sent = Promise.withResolvers();
  const result = Promise.withResolvers();
  const f = await setup(t, { fetchReply() { sent.resolve(); return result.promise.then(() => response()); } });
  const running = f.run();
  await sent.promise;
  await f.revoke();
  assert.equal(f.requests[0][1].signal.aborted, true);
  result.resolve();
  assert.equal(errorText(await running), "Image generation was canceled.");
  assert.deepEqual(await readdir(f.cwd), []);
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "notify"]);
  assert.deepEqual(await f.run(), success("artifacts/poster.png"));
  assert.deepEqual(eventNames(f), ["confirm", "fetch", "notify", "confirm", "fetch"]);
});

test("a canceled second caller cannot send a request even when the first grants the chat", async (t) => {
  const gate = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  const f = await setup(t, { confirm() { prompted.resolve(); return gate.promise; } });
  const first = f.run();
  await prompted.promise;
  const controller = new AbortController();
  const second = f.run(named("canceled.png"), f.cwd, { signal: controller.signal });
  controller.abort();
  assert.match(errorText(await second), /canceled/);
  gate.resolve(true);
  assert.deepEqual(await first, success("artifacts/poster.png"));
  assert.deepEqual(eventNames(f), ["confirm", "fetch"]);
});

test("the RPC tool result keeps a viewable PNG; chat-model context gets only its path", async (t) => {
  const f = await setup(t);
  const result = await f.run();
  assert.deepEqual(result, success("artifacts/poster.png"));
  const example = { role: "toolResult", toolName: "generate_image", toolCallId: "own", ...result };
  const other = { ...example, toolName: "read", toolCallId: "other" };
  const handler = f.instance.events.get("context");
  const snapshot = JSON.stringify(example);
  const context = handler({ messages: [example, other] });
  assert.deepEqual(context.messages[0].content, [{ type: "text", text: "artifacts/poster.png" }]);
  assert.equal(context.messages[1], other);
  assert.equal(JSON.stringify(example), snapshot);
  assert.equal(handler({ messages: [other] }), undefined);
});

test("large PNGs remain saved and fall back to a path instead of bloating the panel", async (t) => {
  const big = Buffer.concat([png.subarray(0, -12), chunk("tEXt", Buffer.alloc(2 * 1024 * 1024)), png.subarray(-12)]);
  const f = await setup(t, { fetchReply: () => response(big) });
  assert.deepEqual(await f.run(), success("artifacts/poster.png", null));
  assert.deepEqual(await readFile(join(f.cwd, "artifacts", FILE)), big);
});
