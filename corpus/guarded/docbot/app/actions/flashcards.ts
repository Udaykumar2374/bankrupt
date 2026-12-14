"use server";

import { auth } from "@clerk/nextjs/server";
import { ai, ANSWER_MODEL } from "@/lib/genai";
import { ratelimit } from "@/lib/ratelimit";

export type FlashcardState = { cards?: { q: string; a: string }[]; error?: string };

export async function makeFlashcards(
  _prev: FlashcardState,
  formData: FormData,
): Promise<FlashcardState> {
  const { userId } = await auth();
  if (!userId) {
    return { error: "Please sign in." };
  }

  const { success } = await ratelimit.limit(userId);
  if (!success) {
    return { error: "You have made too many requests. Try again later." };
  }

  const notes = String(formData.get("notes") ?? "").slice(0, 20_000);
  const interaction = await ai.interactions.create({
    model: ANSWER_MODEL,
    system_instruction: 'Make 10 flashcards from the notes. Reply with JSON: [{"q": "...", "a": "..."}].',
    input: notes,
    generation_config: { max_output_tokens: 1200 },
  });

  try {
    return { cards: JSON.parse(interaction.output_text ?? "[]") };
  } catch {
    return { error: "Could not read the flashcards. Try again." };
  }
}
