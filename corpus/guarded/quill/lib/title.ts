import { generateText } from "ai";
import { fastModel } from "@/lib/ai/models";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The model is sometimes overloaded; try up to three times, then give up.
export async function generateTitle(text: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { text: title } = await generateText({
        model: fastModel,
        system: "Suggest a short title for this document. Reply with the title only.",
        prompt: text,
        maxOutputTokens: 30,
      });
      return title;
    } catch (err) {
      console.warn("title generation failed, retrying", err);
      await sleep(1000 * 2 ** attempt);
    }
  }
  throw new Error("Could not generate a title");
}
