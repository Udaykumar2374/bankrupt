import { openai, GRADER_MODEL, WRITER_MODEL } from "../lib/openai.js";

const TARGET_SCORE = 8;
const MAX_ROUNDS = 3;

async function grade(resume: string, jobAd: string): Promise<number> {
  const response = await openai.responses.create({
    model: GRADER_MODEL,
    instructions:
      "Score how well this resume fits the job ad, from 1 to 10. Reply with the number only.",
    input: `JOB AD:\n${jobAd}\n\nRESUME:\n${resume}`,
    max_output_tokens: 5,
  });
  return Number.parseInt(response.output_text, 10) || 0;
}

// Rewrites the resume until the grader says it fits the job ad well enough, at most MAX_ROUNDS times.
export async function polishResume(resume: string, jobAd: string) {
  let draft = resume;
  let score = await grade(draft, jobAd);
  let rounds = 0;

  while (score < TARGET_SCORE && rounds < MAX_ROUNDS) {
    const rewrite = await openai.responses.create({
      model: WRITER_MODEL,
      instructions:
        "Rewrite the resume so it fits the job ad better. Keep every fact true; do not invent experience. Reply with the resume only.",
      input: `JOB AD:\n${jobAd}\n\nRESUME:\n${draft}`,
      max_output_tokens: 1500,
    });
    draft = rewrite.output_text;
    score = await grade(draft, jobAd);
    rounds++;
  }

  return { resume: draft, score, rounds };
}
