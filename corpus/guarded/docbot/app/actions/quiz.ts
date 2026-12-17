"use server";

import { auth } from "@clerk/nextjs/server";
import { ratelimit } from "@/lib/ratelimit";
import { makeQuiz, type Question } from "@/lib/quiz";

export type QuizState = { questions?: Question[]; error?: string };

export async function quizFromNotes(_prev: QuizState, formData: FormData): Promise<QuizState> {
  const { userId } = await auth();
  if (!userId) {
    return { error: "Please sign in." };
  }

  const { success } = await ratelimit.limit(userId);
  if (!success) {
    return { error: "You have made too many requests. Try again later." };
  }

  const notes = String(formData.get("notes") ?? "").slice(0, 20_000);
  return { questions: await makeQuiz(notes) };
}
