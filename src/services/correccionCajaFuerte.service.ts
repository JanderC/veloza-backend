import Decimal from "decimal.js";
import type { PoolClient } from "pg";
import { pool } from "../db/pool";

// Quiénes pueden corregir o eliminar en la Caja Fuerte: David (el dueño) y Yisel. Nadie más, aunque sea administrador.
const PUEDEN_CORREGIR = ["velozaiduar@gmail.com", "yiselc@velozalcambio.com"];
const MONEDAS = ["USD", "COP", "EUR"];

function errorHttp(mensaje: string, status: number) {
  return Object.assign(new Error(mensaje), { status });
}

/** Se mira en la base, no en lo que diga la sesión: el correo y que siga activo. */
export async function puedeCorregirCajaFuerte(usuarioId: number) {
  const r = await pool.query(`SELECT 1 FROM usuarios WHERE id = $1 AND activo AND lower(email) = ANY($2::text[])`, [usuarioId, PUEDEN_CORREGIR]);
  return !!r.rows[0];
}

/**
 * Solo lo cargado a mano en la Caja Fuerte (k es el movimiento). Lo que generó un cliente, la ventanilla, una
 * transferencia entre cajas o un gasto se corrige donde nació: cambiarlo acá descuadraría la otra cuenta.
 */
export const CARGADO_A_MANO = `(k.transaccion_id IS NULL AND k.observacion IS NOT NULL
  AND k.observacion NOT LIKE 'Se borró el gasto:%'
  AND EXISTS (SELECT 1 FROM cajas f WHERE f.id = k.caja_id AND f.tipo = 'FUERTE')
  AND NOT EXISTS (SELECT 1 FROM movimientos_cuenta_corriente x WHERE x.movimiento_caja_id = k.id)
  AND NOT EXISTS (SELECT 1 FROM gastos g WHERE k.id = ANY(g.movimientos_caja)))`;

export interface CambioCajaFuerte {
  tipo: "INGRESO" | "EGRESO";
  monedaCodigo: string;
  monto: string;
  concepto: string;
}

const conSigno = (tipo: string, monto: Decimal) => (tipo === "INGRESO" ? monto : monto.negated());

/** El saldo guardado de la caja en una moneda, bloqueado mientras dura la corrección. */
async function saldoBloqueado(client: PoolClient, cajaId: number, monedaId: number) {
  await client.query(`INSERT INTO saldos_caja (caja_id, moneda_id, monto) SELECT $1, $2, 0 WHERE NOT EXISTS (SELECT 1 FROM saldos_caja WHERE caja_id = $1 AND moneda_id = $2)`, [cajaId, monedaId]);
  const r = await client.query(`SELECT id, monto FROM saldos_caja WHERE caja_id = $1 AND moneda_id = $2 FOR UPDATE`, [cajaId, monedaId]);
  return { id: r.rows[0].id as number, monto: new Decimal(r.rows[0].monto) };
}

/** Corre el saldo actual y el de los movimientos posteriores a este. */
async function correr(client: PoolClient, cajaId: number, moneda: { id: number; codigo: string }, movimientoId: number, cuanto: Decimal) {
  if (cuanto.isZero()) return;
  const saldo = await saldoBloqueado(client, cajaId, moneda.id);
  const nuevo = saldo.monto.plus(cuanto);
  if (nuevo.isNegative()) throw errorHttp(`No se puede: la Caja Fuerte quedaría en negativo en ${moneda.codigo}`, 409);
  await client.query(`UPDATE saldos_caja SET monto = $1 WHERE id = $2`, [nuevo.toFixed(4), saldo.id]);
  await client.query(`UPDATE movimientos_caja SET saldo_anterior = saldo_anterior + $1::numeric, saldo_nuevo = saldo_nuevo + $1::numeric WHERE caja_id = $2 AND moneda_id = $3 AND id > $4`, [
    cuanto.toFixed(4),
    cajaId,
    moneda.id,
    movimientoId,
  ]);
}

/** Corregir (cambio) o eliminar (cambio = null) un movimiento, con el motivo. */
export async function corregirMovimientoCajaFuerte(movimientoId: number, cambio: CambioCajaFuerte | null, motivo: string, usuarioId: number) {
  if (!(await puedeCorregirCajaFuerte(usuarioId))) throw errorHttp("No tenés permiso para corregir movimientos de la Caja Fuerte", 403);
  const porque = motivo.trim();
  if (porque.length < 3) throw errorHttp("Escribí el motivo de la corrección", 400);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const m = (
      await client.query(
        `SELECT k.id, k.caja_id, k.moneda_id, k.tipo::text AS tipo, k.monto, k.saldo_anterior, k.observacion, k.anulado, mo.codigo, ${CARGADO_A_MANO} AS a_mano
         FROM movimientos_caja k JOIN monedas mo ON mo.id = k.moneda_id WHERE k.id = $1 FOR UPDATE OF k`,
        [movimientoId]
      )
    ).rows[0];
    if (!m) throw errorHttp("Movimiento no encontrado", 404);
    if (m.anulado) throw errorHttp("Ese movimiento ya está eliminado", 409);
    if (!m.a_mano) throw errorHttp("Ese movimiento no se cargó a mano en la Caja Fuerte: se corrige donde se hizo", 409);

    const vieja = { id: m.moneda_id as number, codigo: m.codigo as string };
    const montoViejo = new Decimal(m.monto);
    const antes = { tipo: m.tipo as string, moneda: vieja.codigo, monto: montoViejo.toFixed(4), concepto: m.observacion as string };

    let nueva = vieja;
    let tipo = m.tipo as string;
    let monto = new Decimal(0);
    let concepto = m.observacion as string;
    if (cambio) {
      const moneda = (await client.query(`SELECT id, codigo, decimales FROM monedas WHERE codigo = $1`, [cambio.monedaCodigo])).rows[0];
      if (!moneda || !MONEDAS.includes(moneda.codigo)) throw errorHttp("La Caja Fuerte se lleva en dólares, pesos y euros", 400);
      try {
        monto = new Decimal(cambio.monto).toDecimalPlaces(Number(moneda.decimales), Decimal.ROUND_HALF_UP);
      } catch {
        throw errorHttp("El monto no es un número válido", 400);
      }
      if (!monto.isFinite() || !monto.gt(0)) throw errorHttp("El monto tiene que ser mayor a cero", 400);
      concepto = cambio.concepto.trim();
      if (concepto.length < 3) throw errorHttp("Escribí la referencia: de dónde viene o a dónde va el dinero", 400);
      nueva = { id: moneda.id, codigo: moneda.codigo };
      tipo = cambio.tipo;
      if (nueva.id === vieja.id && tipo === m.tipo && monto.eq(montoViejo) && concepto === m.observacion) throw errorHttp("No cambiaste nada", 400);
    }

    const efectoViejo = conSigno(m.tipo, montoViejo);
    const efectoNuevo = conSigno(tipo, monto);
    let anterior = new Decimal(m.saldo_anterior);
    if (nueva.id === vieja.id) {
      await correr(client, m.caja_id, vieja, movimientoId, efectoNuevo.minus(efectoViejo));
    } else {
      // cambió de moneda: se saca de una y se pone en la otra, en el mismo punto de la historia
      const saldo = await saldoBloqueado(client, m.caja_id, nueva.id);
      const previo = (await client.query(`SELECT saldo_nuevo AS v FROM movimientos_caja WHERE caja_id = $1 AND moneda_id = $2 AND id < $3 ORDER BY id DESC LIMIT 1`, [m.caja_id, nueva.id, movimientoId])).rows[0];
      const siguiente = (await client.query(`SELECT saldo_anterior AS v FROM movimientos_caja WHERE caja_id = $1 AND moneda_id = $2 AND id > $3 ORDER BY id LIMIT 1`, [m.caja_id, nueva.id, movimientoId])).rows[0];
      anterior = new Decimal((previo ?? siguiente)?.v ?? saldo.monto);
      await correr(client, m.caja_id, vieja, movimientoId, efectoViejo.negated());
      await correr(client, m.caja_id, nueva, movimientoId, efectoNuevo);
    }

    await client.query(
      `UPDATE movimientos_caja SET moneda_id = $2, tipo = $3, monto = $4, saldo_anterior = $5, saldo_nuevo = $6, observacion = $7, anulado = $8 WHERE id = $1`,
      [movimientoId, nueva.id, tipo, monto.toFixed(4), anterior.toFixed(4), anterior.plus(efectoNuevo).toFixed(4), concepto, !cambio]
    );
    await client.query(`INSERT INTO movimientos_caja_ediciones (movimiento_id, accion, antes, despues, motivo, usuario_id) VALUES ($1, $2, $3, $4, $5, $6)`, [
      movimientoId,
      cambio ? "EDITADO" : "ELIMINADO",
      JSON.stringify(antes),
      cambio ? JSON.stringify({ tipo, moneda: nueva.codigo, monto: monto.toFixed(4), concepto }) : null,
      porque.slice(0, 300),
      usuarioId,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
