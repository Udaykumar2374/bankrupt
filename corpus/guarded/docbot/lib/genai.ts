import { GoogleGenAI } from "@google/genai";

export const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export const ANSWER_MODEL = "gemini-4-hydrogen";
export const DIGEST_MODEL = "gemini-3.8-flash";
