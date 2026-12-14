import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

// 30 model requests per user per hour.
export const ratelimit = new Ratelimit({
  redis: Redis.fromEnv(),
  limiter: Ratelimit.slidingWindow(30, "1 h"),
  prefix: "docbot",
});
