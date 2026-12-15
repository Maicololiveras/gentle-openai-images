# Changelog

## 1.0.0

First stable release. Generate PNGs with per-chat approval, low or medium quality, and up to two concurrent requests per workspace and process.

## 0.3.0

- Generate up to two images in parallel per workspace and process. Reserve destination filenames before approval so duplicates and third concurrent calls are rejected without sending another request.
- Accept optional `quality: "medium"` for more detail; `"low"` remains the default.

## 0.2.0

- Ask once per live chat for image generation. Keep the grant in memory, with `/images-revoke` and a fresh approval on session changes.
- Include a bounded PNG preview in the tool result for GPUI without feeding it back to the conversation model.

## 0.1.0

- Add the `generate_image` extension for Gentle Shell and Pi.
- Require interactive approval for one OpenAI image request, then save a new PNG in workspace `artifacts/`.
- Use a dedicated environment credential; no OAuth or chat profile changes.
