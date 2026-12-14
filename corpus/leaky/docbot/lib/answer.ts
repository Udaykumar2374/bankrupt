import { ai, ANSWER_MODEL } from "@/lib/genai";

const SYSTEM = `You answer questions about a document the user pasted.
Quote the passage you rely on. If the document does not answer the question, say so.`;

export async function answerQuestion(question: string, documentText: string) {
  const interaction = await ai.interactions.create({
    model: ANSWER_MODEL,
    system_instruction: SYSTEM,
    input: `<document>\n${documentText}\n</document>\n\nQuestion: ${question}`,
    generation_config: {
      // Long answers kept getting cut off, so allow the full output window.
      max_output_tokens: 65536,
      thinking_level: "low",
    },
  });

  return interaction.output_text ?? "";
}
