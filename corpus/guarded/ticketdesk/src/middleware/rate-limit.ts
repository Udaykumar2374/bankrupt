import { rateLimit } from "express-rate-limit";

// 30 AI requests per user per minute. Mount after requireAuth so req.user is set.
export const aiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => req.user!.sub,
});
