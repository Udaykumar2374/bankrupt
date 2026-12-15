import { auth } from "@clerk/nextjs/server";
import { getDocument } from "@/lib/documents";
import { digestDocument } from "@/lib/digest";
import { ratelimit } from "@/lib/ratelimit";

export const maxDuration = 300;

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { userId } = await auth.protect();

  const { success } = await ratelimit.limit(userId);
  if (!success) {
    return Response.json({ error: "Too many requests" }, { status: 429 });
  }

  const { id } = await ctx.params;
  const doc = await getDocument(userId, id);
  if (!doc) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  const digest = await digestDocument(doc);
  return Response.json({ digest });
}
