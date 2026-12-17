"use client";

import { useActionState } from "react";
import { rewriteParagraph, type RewriteState } from "@/app/actions/rewrite";

export default function EditorPage() {
  const [state, formAction, pending] = useActionState<RewriteState, FormData>(
    rewriteParagraph,
    {},
  );

  return (
    <main>
      <h1>Rewrite a paragraph</h1>
      <form action={formAction}>
        <label htmlFor="text">Paragraph</label>
        <textarea id="text" name="text" rows={8} />
        <label htmlFor="style">Style</label>
        <select id="style" name="style" defaultValue="concise">
          <option value="concise">Concise</option>
          <option value="formal">Formal</option>
          <option value="friendly">Friendly</option>
        </select>
        <button type="submit" disabled={pending}>
          {pending ? "Rewriting…" : "Rewrite"}
        </button>
      </form>
      {state.error && <p role="alert">{state.error}</p>}
      {state.rewritten && <blockquote>{state.rewritten}</blockquote>}
    </main>
  );
}
