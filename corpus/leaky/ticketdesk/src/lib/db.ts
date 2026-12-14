import pg from "pg";

export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export type Ticket = { id: string; org_id: string; subject: string; thread: string };

export async function getTicket(orgId: string, id: string): Promise<Ticket | null> {
  const { rows } = await db.query(
    "select id, org_id, subject, thread from tickets where id = $1 and org_id = $2",
    [id, orgId],
  );
  return rows[0] ?? null;
}
