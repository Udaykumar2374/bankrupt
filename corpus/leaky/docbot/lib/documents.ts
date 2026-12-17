import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export type StoredDocument = { id: string; title: string; sections: string[] };

export async function getDocument(userId: string, id: string): Promise<StoredDocument | null> {
  const { rows } = await pool.query(
    "select id, title, sections from documents where id = $1 and owner_id = $2",
    [id, userId],
  );
  return rows[0] ?? null;
}
