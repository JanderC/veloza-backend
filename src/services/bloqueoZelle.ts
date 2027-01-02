// Los dos bloqueos de Zelle al guardar un movimiento: uno marcado ROJO, o plata que entra pero fue a una cuenta que
// no es de la casa. Solo David puede autorizar la excepción, o marcar como falso uno que el verificador dejó pasar.
import { pool } from "../db/pool";

// Correos o teléfonos Zelle donde recibe la casa. Vacía = el bloqueo por destinatario todavía no está activo.
export const CUENTAS_ZELLE_PROPIAS: string[] = [];
const AUTORIZAN = ["velozaiduar@gmail.com"];

type Consultor = { query: (sql: string, valores?: unknown[]) => Promise<{ rows: any[] }> };

function errorHttp(mensaje: string, status: number) {
  return Object.assign(new Error(mensaje), { status });
}

const plano = (v: string) => (v.includes("@") ? v.trim().toLowerCase() : v.replace(/\D/g, "").slice(-10));

/** El destinatario leído de la captura no es ninguna cuenta de la casa (si no se leyó o no hay lista, no se juzga). */
export function destinoAjeno(destinatario: string | null | undefined, propias = CUENTAS_ZELLE_PROPIAS) {
  return !!destinatario && propias.length > 0 && !propias.map(plano).includes(plano(destinatario));
}

export async function puedeAutorizarZelle(usuarioId: number) {
  const r = await pool.query(`SELECT 1 FROM usuarios WHERE id = $1 AND activo AND lower(email) = ANY($2::text[])`, [usuarioId, AUTORIZAN]);
  return !!r.rows[0];
}

/** Por qué no se puede guardar un movimiento que trae estos números (null = se puede). `entrada`: plata que nos mandan. */
export async function motivoDeBloqueo(db: Consultor, texto: string, entrada: boolean, propias = CUENTAS_ZELLE_PROPIAS) {
  const r = await db.query(
    `SELECT numero, nivel, datos FROM verificaciones_zelle
     WHERE length(numero) >= 6 AND position(lower(numero) in lower($1)) > 0 AND datos->>'autorizado_por' IS NULL`,
    [texto]
  );
  const roja = r.rows.find((f) => f.nivel === "ROJO");
  if (roja) return `El Zelle ${roja.numero} salió ROJO (posible fraude): no se guarda. Solo David puede autorizarlo.`;
  const ajena = entrada ? r.rows.find((f) => destinoAjeno(f.datos?.destinatario_correo, propias)) : undefined;
  if (ajena) return `El Zelle ${ajena.numero} fue a ${ajena.datos.destinatario_correo}, que no es una cuenta de la casa: no se guarda. Solo David puede autorizarlo.`;
  return null;
}

export async function revisarZelleAlGuardar(db: Consultor, texto: string, entrada: boolean) {
  const motivo = await motivoDeBloqueo(db, texto, entrada);
  if (motivo) throw errorHttp(motivo, 409);
}

/** David dice que ese comprobante es falso: desde ahí sale ROJO y no se guarda, para nadie. */
export async function marcarZelleFalso(numero: string, usuarioId: number) {
  if (!(await puedeAutorizarZelle(usuarioId))) throw errorHttp("Solo David puede marcar un Zelle como falso", 403);
  const r = await pool.query(
    `UPDATE verificaciones_zelle SET nivel = 'ROJO', puntaje = 100,
       datos = (datos - 'autorizado_por' - 'autorizado_en') || jsonb_build_object('marcado_falso', true, 'marcado_falso_por', $2::int, 'marcado_falso_en', now())
     WHERE lower(numero) = lower($1) RETURNING id`,
    [numero, usuarioId]
  );
  if (!r.rows.length) throw errorHttp("Ese Zelle no se ha revisado", 404);
}

/** David autoriza lo revisado hasta ahora de ese número; si llega otra captura mala, vuelve a bloquear. */
export async function autorizarZelle(numero: string, usuarioId: number) {
  if (!(await puedeAutorizarZelle(usuarioId))) throw errorHttp("Solo David puede autorizar un Zelle bloqueado", 403);
  const r = await pool.query(
    `UPDATE verificaciones_zelle SET datos = datos || jsonb_build_object('autorizado_por', $2::int, 'autorizado_en', now())
     WHERE lower(numero) = lower($1) AND datos->>'autorizado_por' IS NULL RETURNING id`,
    [numero, usuarioId]
  );
  if (!r.rows.length) throw errorHttp("No hay nada por autorizar con ese número", 404);
}
