import { Router } from "express";
import { db } from "../lib/db.js";

export const healthRouter = Router();

healthRouter.get("/", async (_req, res) => {
  await db.query("select 1");
  res.json({ ok: true });
});
