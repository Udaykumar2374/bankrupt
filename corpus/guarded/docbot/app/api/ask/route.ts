import { auth } from "@clerk/nextjs/server";
import { answerQuestion } from "@/lib/answer";
import { ratelimit } from "@/lib/ratelimit";

export const maxDuration = 60;

export async function POST(req: Request) {
  // proxy.ts is only an optimistic check; verify the session in the handler too.
  const { userId } = await auth.protect();

  const { success } = await ratelimit.limit(userId);
  if (!success) {
    return Response.json({ error: "Too many requests" }, { status: 429 });
  }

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
