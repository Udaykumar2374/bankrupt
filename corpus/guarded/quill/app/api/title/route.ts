import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";
import { generateTitle } from "@/lib/title";

// Suggests a title for the document being edited.
export async function POST(req: Request) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { success } = await ratelimit.limit(session.user.id);
  if (!success) {
    return new Response("Too many requests", { status: 429 });
  }

  const { text }: { text: string } = await req.json();
  const title = await generateTitle(text.slice(0, 8000));
  return Response.json({ title });
}
