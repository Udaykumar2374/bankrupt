import OpenAI from "openai";

export const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

export const WRITER_MODEL = "gpt-6.2-sol";
export const GRADER_MODEL = "gpt-6.1-terra";
export const DEMO_MODEL = "gpt-6-luna";
