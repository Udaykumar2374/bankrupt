import { ai, ANSWER_MODEL } from "@/lib/genai";

export type Question = { q: string; choices: string[]; answer: number };

function parseQuestions(text: string | undefined): Question[] | null {
  try {
    const parsed = JSON.parse(text ?? "");
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

// The model sometimes answers with prose instead of JSON; ask again, at most twice more.
export async function makeQuiz(notes: string, attempt = 0): Promise<Question[]> {
  const response = await ai.models.generateContent({
    model: ANSWER_MODEL,
    contents: `Write 5 multiple-choice questions on these notes. Reply with JSON only: [{"q": "...", "choices": ["..."], "answer": 0}].\n\n${notes}`,
    config: { maxOutputTokens: 1500 },
  });
  const questions = parseQuestions(response.text);
  if (!questions) {
    if (attempt >= 2) throw new Error("The model did not return a valid quiz");
    return makeQuiz(notes, attempt + 1);
  }
  return questions;
}
