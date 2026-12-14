"use server";

import { generateText } from "ai";
import { headers } from "next/headers";
import { fastModel } from "@/lib/ai/models";
import { auth } from "@/lib/auth";
import { ratelimit } from "@/lib/ratelimit";

const STYLES = {
  concise: "Make it shorter and plainer. Keep every fact.",
  formal: "Make it formal and precise, suitable for a report.",
  friendly: "Make it warm and conversational.",
} as const;

type Style = keyof typeof STYLES;

export type RewriteState = { rewritten?: string; error?: string };

export async function rewriteParagraph(
  _prev: RewriteState,
  formData: FormData,
): Promise<RewriteState> {
  // Server Functions are reachable by direct POST, so check the session here, not only in the UI.
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    return { error: "Please sign in." };
  }

  const { success } = await ratelimit.limit(session.user.id);
  if (!success) {
    return { error: "Too many rewrites. Try again in a minute." };
  }

  const text = String(formData.get("text") ?? "").trim();
  const style = String(formData.get("style") ?? "concise") as Style;
  if (!text) {
    return { error: "Paste a paragraph first." };
  }

  const { text: rewritten } = await generateText({
    model: fastModel,
    system: `Rewrite the user's paragraph. ${STYLES[style] ?? STYLES.concise} Reply with the paragraph only.`,
    prompt: text,
    maxOutputTokens: 800,
  });

  return { rewritten };
}
