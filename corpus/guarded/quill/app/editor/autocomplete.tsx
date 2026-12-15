"use client";

import { useState } from "react";

// Asks the app's own signed-in, rate-limited API; the provider key stays on the server.

export function Autocomplete() {
  const [hint, setHint] = useState("");

  async function suggest(text: string) {
    const res = await fetch("/api/title", {
      method: "POST",
      body: JSON.stringify({ text }),
    });
    const { title } = await res.json();
    setHint(title);
  }

  return <textarea onChange={(e) => suggest(e.target.value)} placeholder={hint} />;
}
