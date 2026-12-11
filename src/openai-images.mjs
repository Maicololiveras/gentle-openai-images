import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";

const ENDPOINT = "https://api.openai.com/v1/images/generations";
export const MODEL = "gpt-image-2.5-flare";
const MAX_RESPONSE = 16 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const FILENAME = /^[a-z0-9_-]{1,96}\.png(?![\s\S])/i;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i;
const BAD_DIRECTORY = "Workspace artifacts must be a real directory, not a link.";
const EXISTS = "An artifact with that filename already exists.";
const DUPLICATE = "An image with that filename is already in progress.";
const SATURATED = "Two image generations are already in progress in this workspace.";
const CANCELED = "Image generation was canceled.";
const INVALID_IMAGE = "OpenAI Images returned an invalid image response.";

class ArtifactError extends Error {}
class InvalidResponse extends Error {}

// Shared by all tool registrations in this process. A slot covers approval,
// the request, and the exclusive write; other processes do not see it.
const reservations = new Map();

function reserveDestination({ dev, ino }, name) {
  // Directory identity keeps aliases together without folding distinct workspace paths.
  const workspaceKey = `${dev}:${ino}`;
  const destination = process.platform === "win32" ? name.toLowerCase() : name;
  let active = reservations.get(workspaceKey);
  if (active?.has(destination)) throw new ArtifactError(DUPLICATE);
  if (active?.size === 2) throw new ArtifactError(SATURATED);
  if (!active) reservations.set(workspaceKey, active = new Set());
  active.add(destination);
  return () => {
    active.delete(destination);
    if (active.size === 0) reservations.delete(workspaceKey);
  };
}

function entry(path) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function checkDestination(workspace, directory, target, create = false) {
  // A renamed workspace can be replaced by a junction while permission or I/O is pending.
  const current = entry(workspace.path);
  if (!current?.isDirectory() || current.isSymbolicLink() || current.dev !== workspace.dev
    || current.ino !== workspace.ino || realpathSync(workspace.path) !== workspace.path) {
    throw new ArtifactError(BAD_DIRECTORY);
  }
  let info = entry(directory);
  if (!info && create) {
    try {
      mkdirSync(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    info = lstatSync(directory);
  }
  if (!info) return;
  if (info.isSymbolicLink() || !info.isDirectory() || realpathSync(directory) !== directory) {
    throw new ArtifactError(BAD_DIRECTORY);
  }
  if (entry(target)) throw new ArtifactError(EXISTS);
}

function discard(body) {
  if (body) void body.cancel().catch(() => {});
}

async function readResponse(response, signal) {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_RESPONSE) {
    discard(response.body);
    throw new InvalidResponse();
  }
  const reader = response.body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    let bytes = Buffer.alloc(0);
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return bytes.subarray(0, size);
      const end = size + value.byteLength;
      if (end > MAX_RESPONSE) throw new InvalidResponse();
      if (end > bytes.length) {
        const next = Buffer.allocUnsafe(Math.min(MAX_RESPONSE, Math.max(end, bytes.length * 2, 4096)));
        bytes.copy(next, 0, 0, size);
        bytes = next;
      }
      bytes.set(value, size);
      size = end;
    }
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

function rasterShapes(width, height, interlace) {
  // Adam7 pass offsets/strides, or a single pass for non-interlaced PNGs.
  const passes = interlace
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  return passes.filter(([x, y]) => x < width && y < height)
    .map(([x, y, dx, dy]) => [Math.ceil((width - x) / dx), Math.ceil((height - y) / dy)]);
}

function validPng(bytes) {
  if (!bytes.subarray(0, 8).equals(SIGNATURE)) return false;
  let rows;
  let color;
  let depth;
  let palette = false;
  let idatEnded = false;
  let sawIdat = false;
  let compressed;
  let compressedSize = 0;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    const name = bytes.toString("latin1", offset + 4, offset + 8);
    if (!/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(name) || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    const data = bytes.subarray(offset + 8, end - 4);
    offset = end;
    if (name === "IHDR") {
      if (rows || end !== 33 || length !== 13) return false;
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      [depth, color] = [data[8], data[9]];
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[color];
      if (!width || !height || width > 1024 || height > 1024 || !depths?.includes(depth) || data[10] || data[11] || data[12] > 1) return false;
      rows = rasterShapes(width, height, data[12]).map(([w, h]) => [1 + Math.ceil(w * depth * channels / 8), h]);
    } else if (!rows) {
      return false;
    } else if (name === "PLTE") {
      if (palette || sawIdat || color === 0 || color === 4 || !length || length % 3 || length > 768 || (color === 3 && length / 3 > 2 ** depth)) return false;
      palette = true;
    } else if (name === "IDAT") {
      if (idatEnded || (color === 3 && !palette)) return false;
      sawIdat = true;
      compressed ??= Buffer.allocUnsafe(bytes.length);
      compressed.set(data, compressedSize);
      compressedSize += length;
    } else if (name === "IEND") {
      if (length || !compressedSize || end !== bytes.length) return false;
      const expected = rows.reduce((size, [stride, count]) => size + stride * count, 0);
      const { buffer: raster, engine } = inflateSync(compressed.subarray(0, compressedSize), { maxOutputLength: expected, info: true });
      if (raster.length !== expected || engine.bytesWritten !== compressedSize) return false;
      let scan = 0;
      for (const [stride, count] of rows) {
        for (let row = 0; row < count; row++, scan += stride) {
          if (raster[scan] > 4) return false;
        }
      }
      return true;
    } else {
      if (/^[A-Z]/.test(name)) return false;
      if (sawIdat) idatEnded = true;
    }
  }
  return false;
}

function decodePng(body) {
  try {
    const { data } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    const encoded = data?.[0]?.b64_json;
    if (!Array.isArray(data) || data.length !== 1 || typeof encoded !== "string" || !encoded) return;
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") === encoded && validPng(bytes)) return bytes;
  } catch {
    // Malformed UTF-8, JSON, or compressed PNG data must never surface verbatim.
  }
}

async function requestPng(prompt, quality, key, signal) {
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    requestSignal.throwIfAborted();
    const response = await fetch(ENDPOINT, {
      method: "POST",
      redirect: "error",
      signal: requestSignal,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ model: MODEL, prompt, n: 1, quality, size: "1024x1024", output_format: "png" }),
    });
    if (!response.ok || response.redirected) {
      discard(response.body);
      return { error: "The OpenAI Images request failed." };
    }
    const png = decodePng(await readResponse(response, requestSignal));
    return png ? { png } : { error: INVALID_IMAGE };
  } catch (error) {
    if (signal?.aborted) return { error: CANCELED };
    if (deadline.aborted) return { error: "The OpenAI Images request timed out." };
    return { error: error instanceof InvalidResponse ? INVALID_IMAGE : "The OpenAI Images request failed." };
  }
}

export async function generateImage({ prompt, filename, quality = "low" }, ctx, signal, withFileMutationQueue, permission) {
  if (signal?.aborted) return { error: CANCELED };
  if (!ctx.hasUI) return { error: "Image generation requires interactive approval." };
  const key = process.env.OPENAI_IMAGE_API_KEY?.trim();
  if (!key) return { error: "Set OPENAI_IMAGE_API_KEY in the process environment before generating images." };
  if (typeof prompt !== "string" || !prompt.trim()) return { error: "Provide a non-empty image prompt." };
  const name = filename === undefined ? `image-${randomUUID()}.png` : filename;
  if (typeof name !== "string" || !FILENAME.test(name) || RESERVED.test(name)) {
    return { error: "Use a simple PNG filename (for example, image.png)." };
  }
  if (quality !== "low" && quality !== "medium") {
    return { error: 'Image quality must be "low" or "medium".' };
  }

  let release;
  try {
    const path = realpathSync(ctx.cwd);
    const { dev, ino } = lstatSync(path, { bigint: true });
    const workspace = { path, dev, ino };
    const directory = join(path, "artifacts");
    const target = join(directory, name);
    checkDestination(workspace, directory, target);
    release = reserveDestination(workspace, name);
    const lease = await permission.acquire(ctx, signal, workspace, key);
    if (lease.error) return lease;
    if (lease.signal.aborted || !lease.isCurrent()) return { error: CANCELED };
    checkDestination(workspace, directory, target);
    const result = await requestPng(prompt, quality, key, lease.signal);
    if (lease.signal.aborted || !lease.isCurrent()) return { error: CANCELED };
    if (result.error) return result;

    return await withFileMutationQueue(target, () => {
      if (lease.signal.aborted || !lease.isCurrent()) return { error: CANCELED };
      // Recheck at write time, with no JS yield before the exclusive create.
      checkDestination(workspace, directory, target, true);
      writeFileSync(target, result.png, { flag: "wx" });
      return { path: `artifacts/${name}`, png: result.png };
    });
  } catch (error) {
    if (error instanceof ArtifactError) return { error: error.message };
    if (error.code === "EEXIST") return { error: EXISTS };
    return { error: "Could not save the workspace image artifact." };
  } finally {
    release?.();
  }
}
