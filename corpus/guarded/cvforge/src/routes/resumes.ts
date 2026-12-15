import { Router } from "express";
import { requireUser } from "../middleware/require-user.js";
import { perUserLimit } from "../middleware/user-limit.js";
import { polishResume } from "../services/polish.js";

export const resumesRouter = Router();

resumesRouter.post("/polish", requireUser, perUserLimit, async (req, res) => {
  const { resume, jobAd } = req.body as { resume?: string; jobAd?: string };
  if (!resume || !jobAd) {
    return res.status(400).json({ error: "resume and jobAd are required" });
  }

  const result = await polishResume(resume, jobAd);
  res.json(result);
});
