import type Anthropic from "@anthropic-ai/sdk";
import { anthropic, AGENT_MODEL } from "../lib/anthropic.js";
import { db, type Ticket } from "../lib/db.js";

const SYSTEM_PROMPT = `You are a support agent for an online store. Draft a reply to the customer's ticket.
Look up orders and the knowledge base with the tools before you answer. Never promise refunds over $200.`;

// A normal ticket needs 2-4 tool calls; stop well before a runaway conversation gets expensive.
const MAX_TURNS = 8;

const TOOLS: Anthropic.Tool[] = [
  {
    name: "lookup_order",
    description: "Look up an order by its number. Returns status, items and shipping events.",
    input_schema: {
      type: "object",
      properties: { order_number: { type: "string" } },
      required: ["order_number"],
    },
  },
  {
    name: "search_kb",
    description: "Search the help-centre articles.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
];

async function runTool(orgId: string, name: string, input: Record<string, string>) {
  if (name === "lookup_order") {
    const { rows } = await db.query(
      "select number, status, items, events from orders where org_id = $1 and number = $2",
      [orgId, input.order_number],
    );
    return rows[0] ?? { error: "Order not found" };
  }
  if (name === "search_kb") {
    const { rows } = await db.query(
      "select title, left(body, 1500) as body from kb_articles where org_id = $1 and body ilike $2 limit 3",
      [orgId, `%${input.query}%`],
    );
    return rows;
  }
  return { error: `Unknown tool ${name}` };
}

export async function draftReply(ticket: Ticket): Promise<string> {
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: `Subject: ${ticket.subject}\n\n${ticket.thread}` },
  ];

  let done = false;
  let reply = "";
  let turns = 0;

  while (!done && turns < MAX_TURNS) {
    turns++;
    const response = await anthropic.messages.create({
      model: AGENT_MODEL,
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    });
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "tool_use") {
      const toolUses = response.content.filter(
        (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
      );
      const results: Anthropic.ToolResultBlockParam[] = await Promise.all(
        toolUses.map(async (block) => ({
          type: "tool_result" as const,
          tool_use_id: block.id,
          content: JSON.stringify(
            await runTool(ticket.org_id, block.name, block.input as Record<string, string>),
          ),
        })),
      );
      messages.push({ role: "user", content: results });
    } else {
      reply = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      done = true;
    }
  }

  if (!done) {
    throw new Error(`Agent did not finish within ${MAX_TURNS} turns`);
  }
  return reply;
}
