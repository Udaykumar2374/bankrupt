"use client";

import { useState } from "react";
import { generateText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";

// Calls the model straight from the browser, so the suggestion appears without a round trip.
const openai = createOpenAI({ apiKey: process.env.NEXT_PUBLIC_OPENAI_API_KEY });

export function Autocomplete() {
  const [hint, setHint] = useState("");

  async function suggest(text: string) {
    const { text: next } = await generateText({
      model: openai("gpt-6-luna"),
      prompt: `Continue this sentence in a few words: ${text}`,
      maxOutputTokens: 40,
    });
    setHint(next);
  }

  return <textarea onChange={(e) => suggest(e.target.value)} placeholder={hint} />;
}
