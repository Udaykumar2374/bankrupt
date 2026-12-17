"use client";

import { useState } from "react";
import { GoogleGenAI } from "@google/genai";

// Explains a term in the browser, so the page does not wait on the server.
const ai = new GoogleGenAI({ apiKey: process.env.NEXT_PUBLIC_GEMINI_API_KEY });

export function ExplainButton({ term }: { term: string }) {
  const [text, setText] = useState("");

  async function explain() {
    const response = await ai.models.generateContent({
      model: "gemini-3.8-flash",
      contents: `Explain "${term}" in two sentences for a student.`,
      config: { maxOutputTokens: 200 },
    });
    setText(response.text ?? "");
  }

  return (
    <span>
      <button onClick={explain}>Explain {term}</button> {text}
    </span>
  );
}
