import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from "ai";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { writingModel } from "@/lib/ai/models";
import { ratelimit } from "@/lib/ratelimit";

export const maxDuration = 60;

export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { success } = await ratelimit.limit(session.user.id);
  if (!success) {
    return new Response("Too many requests", { status: 429 });
  }

  const { messages }: { messages: UIMessage[] } = await req.json();

  const result = streamText({
    model: writingModel,
    system:
      "You are Quill, a writing assistant. Help the user draft, restructure and edit the document they are working on.",
    messages: await convertToModelMessages(messages),
    maxOutputTokens: 2000,
  });

  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream }),
  });
}
