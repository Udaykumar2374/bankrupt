import { createOpenAI } from "@ai-sdk/openai";

// Any OpenAI-compatible server: the base URL is set when the app is deployed.
export const llm = createOpenAI({ baseURL: process.env.LLM_BASE_URL, apiKey: process.env.LLM_API_KEY });
