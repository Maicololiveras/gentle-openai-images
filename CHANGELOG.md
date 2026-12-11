# Changelog

## Unreleased

- Ask once per live chat for image generation. Keep the grant in memory, with `/images-revoke` and a fresh approval on session changes.
- Include a bounded PNG preview in the tool result for GPUI without feeding it back to the conversation model.

## 0.1.0

- Add the `generate_image` extension for Gentle Shell and Pi.
- Require interactive approval for one OpenAI image request, then save a new PNG in workspace `artifacts/`.
- Use a dedicated environment credential; no OAuth or chat profile changes.
