import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
import { createResearchAgent } from "@/lib/agent/research";

export const maxDuration = 120;

export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { success } = await ratelimit.limit(session.user.id);
  if (!success) {
    return new Response("Too many requests", { status: 429 });
  }

  const { question } = (await req.json()) as { question: string };

  const agent = createResearchAgent(session.user.id);
  const result = await agent.generate({ prompt: question });

  return Response.json({ answer: result.text, steps: result.steps.length });
}
