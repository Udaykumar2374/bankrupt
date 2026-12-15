import Anthropic from "@anthropic-ai/sdk";

export const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

export const AGENT_MODEL = "claude-sonnet-5-5";
export const SUMMARY_MODEL = "claude-opus-5-5";
export const CLASSIFY_MODEL = "claude-haiku-5-5";
