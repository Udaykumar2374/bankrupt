"use client";

import { useActionState } from "react";
import { makeFlashcards, type FlashcardState } from "@/app/actions/flashcards";

export default function StudyPage() {
  const [state, formAction, pending] = useActionState<FlashcardState, FormData>(
    makeFlashcards,
    {},
  );

  return (
    <main>
      <h1>Flashcards from your notes</h1>
      <form action={formAction}>
        <label htmlFor="notes">Notes</label>
        <textarea id="notes" name="notes" rows={12} />
        <button type="submit" disabled={pending}>
          {pending ? "Making cards…" : "Make flashcards"}
        </button>
      </form>
      {state.error && <p role="alert">{state.error}</p>}
      <ol>
        {state.cards?.map((card, i) => (
          <li key={i}>
            <strong>{card.q}</strong> {card.a}
          </li>
        ))}
      </ol>
    </main>
  );
}
