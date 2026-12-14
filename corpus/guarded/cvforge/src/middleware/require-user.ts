import type { NextFunction, Request, Response } from "express";
import { supabase } from "../lib/supabase.js";

export async function requireUser(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer /, "");
  if (!token) {
    return res.status(401).json({ error: "Sign in first" });
  }

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return res.status(401).json({ error: "Session expired" });
  }

  req.user = { id: data.user.id, email: data.user.email };
  next();
}
