"use server";

import { auth } from "@clerk/nextjs/server";
import { ai, DIGEST_MODEL } from "@/lib/genai";
import { ratelimit } from "@/lib/ratelimit";

export async function askAboutTerm(term: string): Promise<string> {
  const { userId } = await auth();
  if (!userId) {
    return "Please sign in.";
  }

  const { success } = await ratelimit.limit(userId);
  if (!success) {
    return "You have made too many requests. Try again later.";
  }

  const response = await ai.models.generateContent({
    model: DIGEST_MODEL,
    contents: `Explain "${term.slice(0, 200)}" in two sentences for a student.`,
    config: { maxOutputTokens: 200 },
  });
  return response.text ?? "";
}
