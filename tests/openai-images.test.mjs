import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";

// Load the actual tool entry point without the installed runtime or its settings.
const imports = new Map([
  ["typebox", `export const Type = {
    Object: (properties, options) => ({ properties, ...options }),
    String: options => ({ type: "string", ...options }), Optional: schema => ({ ...schema, optional: true }),
  };`],
  ["@earendil-works/pi-coding-agent", "export const withFileMutationQueue = async (_path, work) => work();"],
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
let tool;
try {
  process.env = { OPENAI_IMAGE_API_KEY: "synthetic-startup-key" };
  globalThis.fetch = async () => { startup.push("fetch"); throw new Error("Unexpected startup fetch"); };
  const extension = manifest.pi.extensions.find((path) => path === "./extensions/openai-images.ts");
  assert.ok(extension, "The package manifest must load the independent image extension");
  const { default: register } = await import(new URL(`../${extension.slice(2)}`, import.meta.url));
  register({ registerTool(definition) { assert.equal(tool, undefined); tool = definition; } });
} finally {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
  hook.deregister();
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
  return { cwd, events, requests, run(params = { prompt: PROMPT, filename: FILE }, workdir = cwd) {
    const original = process.env;
    process.env = env;
    return (async () => {
      try {
        return await tool.execute("call", params, signal, undefined, {
          cwd: workdir, hasUI, ui: { confirm: async (...args) => { events.push(["confirm", ...args]); return confirm(...args); } },
        });
      } finally { process.env = original; }
    })();
  } };
}

function success(path) {
  return { content: [{ type: "text", text: path }], details: { path } };
}
async function rejected(f, reason, expectedEvents, files = []) {
  assert.deepEqual(await f.run(), { isError: true, content: [{ type: "text", text: reason }], details: {} });
  assert.deepEqual(f.events.map(([event]) => event), expectedEvents);
  assert.equal(f.requests.length, expectedEvents.filter((event) => event === "fetch").length);
  assert.deepEqual(await readdir(f.cwd), files);
}

test("registers only generate_image without network startup", () => {
  assert.equal(tool.name, "generate_image");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["prompt", "filename"]);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(startup, []);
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
  assert.equal(f.events[0][3].signal, controller.signal);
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
  const f = await setup(t, { signal: controller.signal, fetchReply: () => {
    controller.abort(KEY);
    return response();
  } });
  await rejected(f, "Image generation was canceled.", ["confirm", "fetch"]);
  assert.equal(f.requests[0][1].signal.aborted, true);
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
