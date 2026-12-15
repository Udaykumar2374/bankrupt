import express from "express";
import { coverLettersRouter } from "./routes/cover-letters.js";
import { demoRouter } from "./routes/demo.js";
import { resumesRouter } from "./routes/resumes.js";

export const app = express();

app.use(express.json({ limit: "200kb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.use("/api/demo", demoRouter);
app.use("/api/cover-letters", coverLettersRouter);
app.use("/api/resumes", resumesRouter);
