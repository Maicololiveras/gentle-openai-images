import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { generateImage } from "../src/openai-images.mjs";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "generate_image",
    label: "Generate Image",
    description: "Generate one PNG from text with OpenAI after interactive approval (may use API credits). Saves a new file in workspace artifacts/.",
    parameters: Type.Object({
      prompt: Type.String({ description: "Text describing the image to generate." }),
      filename: Type.Optional(Type.String({ description: "Simple PNG basename, for example image.png. Omit for an automatic name." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = await generateImage(params, ctx, signal, withFileMutationQueue);
      if (result.error) {
        return { isError: true, content: [{ type: "text", text: result.error }], details: {} };
      }
      return { content: [{ type: "text", text: result.path }], details: { path: result.path } };
    },
  });
}
