import { pool } from "../../db/pool";
import { idsConAcceso } from "./config";

export interface Dueno {
  /** Cómo le habla la asistente: su primer nombre. */
  trato: string;
}

const primerNombre = (nombre: string) => {
  const n = nombre.trim().split(/\s+/)[0] ?? "";
  return n ? n[0]!.toUpperCase() + n.slice(1) : "jefe";
};

/**
 * El asistente es solo para los dueños. El token dura un año y trae el rol adentro, así que se mira la tabla:
 * tiene que estar en la lista, seguir activo y seguir siendo ADMIN.
 */
export async function duenoActivo(id: number): Promise<Dueno | null> {
  if (!idsConAcceso().includes(id)) return null;
  const r = await pool.query<{ nombre: string; rol: string; activo: boolean }>(
    "SELECT nombre, rol, activo FROM usuarios WHERE id = $1",
    [id]
  );
  const u = r.rows[0];
  if (!u || !u.activo || u.rol !== "ADMIN") return null;
  return { trato: primerNombre(u.nombre) };
}
