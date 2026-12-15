"use client";

import { useState } from "react";
import { askAboutTerm } from "@/app/actions/explain";

// Asks a server action; the Gemini key stays on the server.

export function ExplainButton({ term }: { term: string }) {
  const [text, setText] = useState("");

  async function explain() {
    setText(await askAboutTerm(term));
  }

  return (
    <span>
      <button onClick={explain}>Explain {term}</button> {text}
    </span>
  );
}
