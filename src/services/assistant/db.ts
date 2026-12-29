/** Las tablas de la asistente (migración 062): borradores, consumo y auditoría. */
import { pool } from "../../db/pool";
import { ZONA } from "./textos";

export const MINUTOS_BORRADOR = 30;

export interface Borrador {
  id: string;
  user_id: number;
  conversation_id: string;
  tool: string;
  summary: string;
  request: { params: unknown; details: unknown; calls: unknown; firma?: unknown };
  status: "PENDIENTE" | "EJECUTANDO" | "CONFIRMADO" | "CANCELADO" | "ERROR";
  result: { error?: string; motivo?: string; avisos?: string[] } | null;
  created_at: Date | string;
}

export interface Uso {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

let listas = false;
/** ¿Ya se corrió la migración 062? Hasta entonces la asistente solo saluda. */
export async function tablasListas() {
  if (listas) return true;
  const r = await pool.query<{ hay: boolean }>(
    `SELECT to_regclass('assistant_drafts') IS NOT NULL AND to_regclass('assistant_messages') IS NOT NULL AND to_regclass('assistant_audit') IS NOT NULL AS hay`
  );
  return (listas = !!r.rows[0]?.hay);
}

const INICIO_DIA = `(date_trunc('day', now() AT TIME ZONE '${ZONA}') AT TIME ZONE '${ZONA}')`;

/** Aparta el cupo ANTES de llamar a la IA. null = ya no quedan mensajes hoy. */
export async function abrirMensaje(userId: number, conversationId: string, limite: number): Promise<string | null> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO assistant_messages (user_id, conversation_id)
     SELECT $1::int, $2::uuid WHERE (SELECT count(*) FROM assistant_messages WHERE user_id = $1::int AND created_at >= ${INICIO_DIA}) < $3::int
     RETURNING id`,
    [userId, conversationId, limite]
  );
  return r.rows[0]?.id ?? null;
}

/** Un mensaje que falló sin gastar nada no cuenta para el tope. */
export async function cerrarMensaje(id: string, uso: Uso, ok: boolean) {
  if (!ok && !uso.input && !uso.output && !uso.cacheRead && !uso.cacheWrite) {
    await pool.query(`DELETE FROM assistant_messages WHERE id = $1`, [id]);
    return;
  }
  await pool.query(`UPDATE assistant_messages SET input_tokens = $2, output_tokens = $3, cache_read_tokens = $4, cache_write_tokens = $5 WHERE id = $1`, [
    id,
    uso.input,
    uso.output,
    uso.cacheRead,
    uso.cacheWrite,
  ]);
}

export async function crearBorrador(d: { userId: number; conversationId: string; tool: string; summary: string; request: Borrador["request"] }) {
  const r = await pool.query<Borrador>(
    `INSERT INTO assistant_drafts (user_id, conversation_id, tool, summary, request) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [d.userId, d.conversationId, d.tool, d.summary, JSON.stringify(d.request)]
  );
  return r.rows[0]!;
}

export const vencido = (d: Pick<Borrador, "created_at">) => Date.now() - new Date(d.created_at).getTime() > MINUTOS_BORRADOR * 60_000;

export async function borrador(id: string, userId: number) {
  const r = await pool.query<Borrador>(`SELECT * FROM assistant_drafts WHERE id = $1 AND user_id = $2`, [id, userId]);
  return r.rows[0] ?? null;
}

/** PENDIENTE -> EJECUTANDO en un solo paso: de dos toques seguidos solo uno lo consigue. */
export async function tomarBorrador(id: string, userId: number) {
  const r = await pool.query<Borrador>(
    `UPDATE assistant_drafts SET status = 'EJECUTANDO', decided_at = now()
      WHERE id = $1 AND user_id = $2 AND status = 'PENDIENTE' AND created_at > now() - interval '${MINUTOS_BORRADOR} minutes'
      RETURNING *`,
    [id, userId]
  );
  return r.rows[0] ?? null;
}

export async function terminarBorrador(id: string, status: "CONFIRMADO" | "ERROR", result: unknown) {
  await pool.query(`UPDATE assistant_drafts SET status = $2, result = $3, decided_at = now() WHERE id = $1`, [id, status, JSON.stringify(result ?? null)]);
}

/** Cancela solo lo que sigue pendiente (nunca uno que ya se está ejecutando). */
export async function cancelarBorradores(ids: string[], userId: number, motivo: string) {
  if (!ids.length) return [];
  const r = await pool.query<Borrador>(
    `UPDATE assistant_drafts SET status = 'CANCELADO', result = $3, decided_at = now()
      WHERE id = ANY($1::bigint[]) AND user_id = $2 AND status = 'PENDIENTE' RETURNING *`,
    [ids, userId, JSON.stringify({ motivo })]
  );
  return r.rows;
}

export async function borradoresDeConversacion(conversationId: string, userId: number) {
  const r = await pool.query<Borrador>(`SELECT * FROM assistant_drafts WHERE conversation_id = $1 AND user_id = $2 ORDER BY id`, [conversationId, userId]);
  return r.rows;
}

/** La auditoría nunca tumba la operación, pero si falla queda en el registro del servidor. */
export async function auditar(a: { userId: number; conversationId?: string | null; draftId?: string | null; accion: string; tool: string; params?: unknown; result?: unknown }) {
  try {
    await pool.query(
      `INSERT INTO assistant_audit (user_id, conversation_id, draft_id, accion, tool, params, result) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [a.userId, a.conversationId ?? null, a.draftId ?? null, a.accion, a.tool.slice(0, 80), JSON.stringify(a.params ?? null), a.result == null ? null : String(a.result).slice(0, 2000)]
    );
  } catch (e) {
    console.error("[asistente] auditoría:", (e as Error).message);
  }
}
