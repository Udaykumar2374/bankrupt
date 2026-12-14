import { answerQuestion } from "@/lib/answer";

export const maxDuration = 60;

// Signed-in users only: proxy.ts protects /api/ask.
export async function POST(req: Request) {
  const { question, documentText } = (await req.json()) as {
    question?: string;
    documentText?: string;
  };
  if (!question || !documentText) {
    return Response.json({ error: "question and documentText are required" }, { status: 400 });
  }

  const answer = await answerQuestion(question, documentText);
  return Response.json({ answer });
}
