import { ToolLoopAgent, tool } from "ai";
import { z } from "zod";
import { researchModel } from "@/lib/ai/models";
import { pool } from "@/lib/db";

export function createResearchAgent(userId: string) {
  return new ToolLoopAgent({
    model: researchModel,
    instructions:
      "You research questions for a writer. Search their notes first, read web pages only when the notes are not enough, and answer with sources.",
    maxOutputTokens: 1500,
    tools: {
      searchNotes: tool({
        description: "Full-text search over the user's saved notes.",
        inputSchema: z.object({ query: z.string().min(2).max(200) }),
        execute: async ({ query }) => {
          const { rows } = await pool.query(
            "select id, title, left(body, 2000) as body from notes where user_id = $1 and body ilike $2 order by updated_at desc limit 5",
            [userId, `%${query}%`],
          );
          return rows;
        },
      }),
      readPage: tool({
        description: "Fetch a public web page and return its text.",
        inputSchema: z.object({ url: z.string().url() }),
        execute: async ({ url }) => {
          const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
          const html = await res.text();
          return html.replace(/<[^>]+>/g, " ").slice(0, 8000);
        },
      }),
    },
  });
}
