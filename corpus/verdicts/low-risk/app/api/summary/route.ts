import { headers } from "next/headers";
import { generateText } from "ai";
import { llm } from "@/lib/llm";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";

export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return new Response("Sign in first", { status: 401 });
  const { success } = await ratelimit.limit(req.headers.get("x-forwarded-for") ?? "anonymous");
  if (!success) return new Response("Too many requests", { status: 429 });
  const { notes } = await req.json();
  const { text } = await generateText({ model: llm("gpt-6-luna"), prompt: `Summarise: ${notes}`, maxOutputTokens: 300 });
  return Response.json({ summary: text });
}
