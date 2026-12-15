import { Router } from "express";
import { openai, WRITER_MODEL } from "../lib/openai.js";
import { requireUser } from "../middleware/require-user.js";
import { perUserLimit } from "../middleware/user-limit.js";

export const coverLettersRouter = Router();

coverLettersRouter.post("/", requireUser, perUserLimit, async (req, res) => {
  const { resume, jobAd, tone = "confident" } = req.body as {
    resume?: string;
    jobAd?: string;
    tone?: string;
  };
  if (!resume || !jobAd) {
    return res.status(400).json({ error: "resume and jobAd are required" });
  }

  const response = await openai.responses.create({
    model: WRITER_MODEL,
    instructions: `Write a cover letter in a ${tone} tone for this applicant and job. Use only facts from the resume.`,
    input: `JOB AD:\n${jobAd}\n\nRESUME:\n${resume}`,
    max_output_tokens: 1200,
  });

  res.json({ letter: response.output_text });
});
