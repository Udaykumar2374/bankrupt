import type { NextFunction, Request, Response } from "express";
import { Redis } from "ioredis";
import { RateLimiterRedis } from "rate-limiter-flexible";

const redis = new Redis(process.env.REDIS_URL!, { enableOfflineQueue: false });

// 20 AI generations per user per hour.
const limiter = new RateLimiterRedis({
  storeClient: redis,
  keyPrefix: "cvforge:ai",
  points: 20,
  duration: 3600,
});

export async function perUserLimit(req: Request, res: Response, next: NextFunction) {
  try {
    await limiter.consume(req.user!.id);
    next();
  } catch {
    res.status(429).json({ error: "Hourly limit reached. Try again later." });
  }
}
