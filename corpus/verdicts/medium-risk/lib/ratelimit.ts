import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

// Ten summaries a minute, counted per IP address, not per signed-in user.
export const ratelimit = new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(10, "60 s") });
