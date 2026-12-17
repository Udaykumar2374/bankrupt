import { Router } from "express";
import Anthropic from "@anthropic-ai/sdk";
import { anthropic, CLASSIFY_MODEL } from "../lib/anthropic.js";
import { db } from "../lib/db.js";

const CATEGORIES = ["billing", "shipping", "returns", "account", "other"] as const;

export const widgetRouter = Router();

// Called by the help widget on the store's public site, before a ticket is opened.
widgetRouter.post("/classify", async (req, res) => {
  const { orgId, message } = req.body as { orgId?: string; message?: string };
  if (!orgId || !message) {
    return res.status(400).json({ error: "orgId and message are required" });
  }

  const result = await anthropic.messages.create({
    model: CLASSIFY_MODEL,
    max_tokens: 50,
    system: `Classify the customer's message into one of: ${CATEGORIES.join(", ")}. Reply with the category only.`,
    messages: [{ role: "user", content: message }],
  });

  const text = result.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text.trim().toLowerCase())
    .join("");
  const category = CATEGORIES.find((c) => c === text) ?? "other";

  const { rows } = await db.query(
    "select title, url from kb_articles where org_id = $1 and category = $2 limit 3",
    [orgId, category],
  );
  res.json({ category, suggestions: rows });
});
