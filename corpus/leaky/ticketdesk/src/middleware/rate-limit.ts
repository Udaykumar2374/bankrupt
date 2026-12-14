import { rateLimit } from "express-rate-limit";

// 30 AI requests per minute.
export const aiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});
