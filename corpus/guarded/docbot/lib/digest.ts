import { Type, type Content, type FunctionDeclaration } from "@google/genai";
import { ai, DIGEST_MODEL } from "@/lib/genai";
import type { StoredDocument } from "@/lib/documents";

// Each turn reads at most a few sections; 12 turns covers the longest documents we accept.
const MAX_TURNS = 12;

const readSection: FunctionDeclaration = {
  name: "read_section",
  description: "Return the full text of one section of the document, by zero-based index.",
  parameters: {
    type: Type.OBJECT,
    properties: { index: { type: Type.INTEGER } },
    required: ["index"],
  },
};

export async function digestDocument(doc: StoredDocument): Promise<string> {
  const outline = doc.sections.map((s, i) => `${i}: ${s.slice(0, 80)}`).join("\n");
  const contents: Content[] = [
    {
      role: "user",
      parts: [
        {
          text: `Write a study digest of "${doc.title}". Read every section you need with read_section, then write the digest.\n\nOutline:\n${outline}`,
        },
      ],
    },
  ];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await ai.models.generateContent({
      model: DIGEST_MODEL,
      contents,
      config: {
        tools: [{ functionDeclarations: [readSection] }],
        maxOutputTokens: 2048,
      },
    });

    const calls = response.functionCalls ?? [];
    if (calls.length === 0) {
      return response.text ?? "";
    }

    contents.push(response.candidates![0].content!);
    contents.push({
      role: "user",
      parts: calls.map((call) => ({
        functionResponse: {
          name: call.name,
          response: { text: doc.sections[Number(call.args?.index)] ?? "No such section." },
        },
      })),
    });
  }

  throw new Error(`Digest did not finish within ${MAX_TURNS} turns`);
}
