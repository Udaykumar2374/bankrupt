import express from "express";
import { healthRouter } from "./routes/health.js";
import { ticketsRouter } from "./routes/tickets.js";
import { widgetRouter } from "./routes/widget.js";

export const app = express();

app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));

app.use("/health", healthRouter);
app.use("/api/widget", widgetRouter);
app.use("/api/tickets", ticketsRouter);
