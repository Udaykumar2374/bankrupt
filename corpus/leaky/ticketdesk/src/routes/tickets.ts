import { Router } from "express";
import Anthropic from "@anthropic-ai/sdk";
import { anthropic, SUMMARY_MODEL } from "../lib/anthropic.js";
import { getTicket } from "../lib/db.js";
import { requireAuth } from "../middleware/auth.js";
import { aiLimiter } from "../middleware/rate-limit.js";
import { draftReply } from "../services/support-agent.js";

export const ticketsRouter = Router();

ticketsRouter.use(requireAuth, aiLimiter);

ticketsRouter.post("/:id/draft-reply", async (req, res) => {
  const ticket = await getTicket(req.user!.orgId, req.params.id);
  if (!ticket) {
    return res.status(404).json({ error: "Ticket not found" });
  }

  const reply = await draftReply(ticket);
  res.json({ reply });
});

ticketsRouter.post("/:id/summary", async (req, res) => {
  const ticket = await getTicket(req.user!.orgId, req.params.id);
  if (!ticket) {
    return res.status(404).json({ error: "Ticket not found" });
  }

  // The API is sometimes overloaded at peak; try up to three times.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const message = await anthropic.messages.create({
        model: SUMMARY_MODEL,
        max_tokens: 128000,
        system: "Summarise this support thread for the next agent: problem, what was tried, what is pending.",
        messages: [{ role: "user", content: ticket.thread }],
      });
      const summary = message.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      return res.json({ summary });
    } catch (err) {
      if (!(err instanceof Anthropic.APIError) || err.status !== 529 || attempt === 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
});
