import type { NextFunction, Request, Response } from "express";
import { jwtVerify } from "jose";

const secret = new TextEncoder().encode(process.env.JWT_SECRET);

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: "Missing bearer token" });
  }

  try {
    const { payload } = await jwtVerify(token, secret, { issuer: process.env.JWT_ISSUER });
    req.user = {
      sub: String(payload.sub),
      email: payload.email as string | undefined,
      orgId: String(payload.org_id),
    };
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}
