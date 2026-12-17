import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

// 20 AI requests per user per minute.
export const ratelimit = new Ratelimit({
  redis: Redis.fromEnv(),
  limiter: Ratelimit.slidingWindow(20, "1 m"),
  prefix: "quill:ai",
});
