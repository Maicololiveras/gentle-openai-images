import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { generateImage, MODEL } from "../src/openai-images.mjs";
import { sessionPermission } from "../src/session-permission.mjs";

const TOOL = "generate_image";
const INLINE_BYTES = 2 * 1024 * 1024;

export default function (pi: ExtensionAPI) {
  const permission = sessionPermission(MODEL);
  pi.on("session_start", () => { permission.start(); });
  pi.on("session_shutdown", () => { permission.close(); });
  pi.registerCommand("images-revoke", {
    description: "Revoke OpenAI image generation for this chat",
    async handler(_args, ctx) {
      permission.revoke();
      if (ctx.hasUI) ctx.ui.notify("OpenAI image permission revoked for this chat.", "info");
    },
  });

  // The result/RPC transcript carries an image for GPUI, but the next chat
  // model request only needs the path. Leave other tools' images untouched.
  pi.on("context", (event) => {
    let changed = false;
    const messages = event.messages.map((message) => {
      if (message.role !== "toolResult" || message.toolName !== TOOL
          || !message.content.some((block) => block.type === "image")) return message;
      changed = true;
      return { ...message, content: message.content.filter((block) => block.type !== "image") };
    });
    return changed ? { messages } : undefined;
  });

  pi.registerTool({
    name: TOOL,
    label: "Generate Image",
    description: "Generate one PNG from text with OpenAI. Requires interactive approval once per chat and may use API credits for every image. Saves a new file in workspace artifacts/.",
    parameters: Type.Object({
      prompt: Type.String({ description: "Text describing the image to generate." }),
      filename: Type.Optional(Type.String({ description: "Simple PNG basename, for example image.png. Omit for an automatic name." })),
      quality: Type.Optional(StringEnum(["low", "medium"] as const, { description: "Image quality. Defaults to low; choose medium for more detail." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = await generateImage(params, ctx, signal, withFileMutationQueue, permission);
      if (result.error) {
        return { isError: true, content: [{ type: "text", text: result.error }], details: {} };
      }
      const path = result.path;
      const text = { type: "text" as const, text: path };
      const content = result.png.length <= INLINE_BYTES
        ? [text, { type: "image" as const, data: result.png.toString("base64"), mimeType: "image/png" }]
        : [text];
      return { content, details: { path } };
    },
  });
}
