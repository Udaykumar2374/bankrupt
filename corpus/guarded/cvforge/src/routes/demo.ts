import { Router } from "express";
import { openai, DEMO_MODEL } from "../lib/openai.js";
import { requireUser } from "../middleware/require-user.js";
import { perUserLimit } from "../middleware/user-limit.js";

export const demoRouter = Router();

// "Try it" box for free accounts: turns one job description into resume bullets.
demoRouter.post("/bullets", requireUser, perUserLimit, async (req, res) => {
  const { duties } = req.body as { duties?: string };
  if (!duties) {
    return res.status(400).json({ error: "duties is required" });
  }

  const response = await openai.responses.create({
    model: DEMO_MODEL,
    instructions: "Turn these job duties into three strong resume bullet points with measurable results.",
    input: duties,
    max_output_tokens: 300,
  });

  res.json({ bullets: response.output_text.split("\n").filter(Boolean) });
});
