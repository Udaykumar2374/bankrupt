import { anthropic } from "@ai-sdk/anthropic";
import { openai } from "@ai-sdk/openai";

// Main drafting model for the editor chat.
export const writingModel = anthropic("claude-sonnet-5-5");

// Cheap model for one-shot rewrites.
export const fastModel = openai("gpt-6-luna");

// Research agent.
export const researchModel = anthropic("claude-haiku-5-5");
