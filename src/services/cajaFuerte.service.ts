import Decimal from "decimal.js";
import { pool } from "../db/pool";
import { abrirTurnoSiFalta } from "./cierreCaja.service";
import { CARGADO_A_MANO, puedeCorregirCajaFuerte } from "./correccionCajaFuerte.service";

const ZONA = "America/Bogota";
// Lo que se lleva en la Caja Fuerte: dólares, pesos colombianos y euros
const MONEDAS_CAJA_FUERTE = ["USD", "COP", "EUR"] as const;
type CodigoMoneda = (typeof MONEDAS_CAJA_FUERTE)[number];

function errorHttp(mensaje: string, status: number) {
  return Object.assign(new Error(mensaje), { status });
}

async function cajaFuerte() {
  const r = await pool.query(`SELECT id, nombre FROM cajas WHERE tipo = 'FUERTE' AND activo ORDER BY es_principal DESC, id LIMIT 1`);
  if (!r.rows[0]) throw errorHttp("No hay una Caja Fuerte configurada", 409);
  return r.rows[0] as { id: number; nombre: string };
}

export interface FiltrosCajaFuerte {
  pagina?: number;
  porPagina?: number;
  moneda?: CodigoMoneda;
  tipo?: "INGRESO" | "EGRESO";
  cajaId?: number; // ver los movimientos de otra caja (por defecto, los de la Caja Fuerte)
  buscar?: string; // cliente, referencia, descripción o quién lo hizo
}

/**
 * La Caja Fuerte: cuánto hay en dólares, pesos y euros, lo que entró y salió hoy, y sus movimientos paginados
 * (los más nuevos primero). Cada movimiento trae cómo quedaron los tres saldos después de él.
 */
export async function obtenerCajaFuerte(filtros: FiltrosCajaFuerte = {}, usuarioId?: number) {
  const caja = await cajaFuerte();
  const codigos = MONEDAS_CAJA_FUERTE as unknown as string[];

  const saldos = await pool.query(
    `SELECT m.codigo, m.decimales, COALESCE(s.monto, 0) AS monto
     FROM monedas m LEFT JOIN saldos_caja s ON s.moneda_id = m.id AND s.caja_id = $1
     WHERE m.codigo = ANY($2::text[]) ORDER BY array_position($2::text[], m.codigo::text)`,
    [caja.id, codigos]
  );
  // Lo que entró y salió hoy, por moneda
  const hoy = await pool.query(
    `SELECT m.codigo, k.tipo::text AS tipo, COALESCE(sum(k.monto), 0) AS total
     FROM movimientos_caja k JOIN monedas m ON m.id = k.moneda_id
     WHERE k.caja_id = $1 AND m.codigo = ANY($2::text[]) AND (k.created_at AT TIME ZONE '${ZONA}')::date = (now() AT TIME ZONE '${ZONA}')::date
     GROUP BY 1, 2`,
    [caja.id, codigos]
  );

  // Todas las cajas creadas, con los mismos tres saldos: la Caja Fuerte primero, después las taquillas y el resto
  const cajas = await pool.query(
    `SELECT c.id, c.nombre, c.tipo::text AS tipo,
            COALESCE(sum(s.monto) FILTER (WHERE m.codigo = 'USD'), 0) AS usd,
            COALESCE(sum(s.monto) FILTER (WHERE m.codigo = 'COP'), 0) AS cop,
            COALESCE(sum(s.monto) FILTER (WHERE m.codigo = 'EUR'), 0) AS eur
     FROM cajas c
     LEFT JOIN saldos_caja s ON s.caja_id = c.id
     LEFT JOIN monedas m ON m.id = s.moneda_id
     WHERE c.activo
     GROUP BY c.id
     ORDER BY (c.id = $1) DESC, c.taquilla_numero NULLS LAST, (c.tipo::text = 'BANCO'), c.nombre`,
    [caja.id]
  );
  // De qué caja se listan los movimientos
  const vista = filtros.cajaId ? cajas.rows.find((c) => c.id === filtros.cajaId) : undefined;
  if (filtros.cajaId && !vista) throw errorHttp("Caja no encontrada", 404);
  const cajaMovimientos = vista ? { id: vista.id as number, nombre: vista.nombre as string } : caja;

  const libro = await movimientosDeCaja(cajaMovimientos.id, filtros);

  const fijo = (v: unknown) => new Decimal((v as string | null) ?? 0).toFixed(4);
  return {
    // si quien mira puede corregir o eliminar lo cargado a mano
    puedeCorregir: usuarioId !== undefined && (await puedeCorregirCajaFuerte(usuarioId)),
    caja,
    cajaMovimientos,
    cajas: cajas.rows.map((c) => ({ id: c.id as number, nombre: c.nombre as string, tipo: c.tipo as string, esFuerte: c.id === caja.id, usd: fijo(c.usd), cop: fijo(c.cop), eur: fijo(c.eur) })),
    saldos: saldos.rows.map((s) => {
      const de = (tipo: string) => fijo(hoy.rows.find((h) => h.codigo === s.codigo && h.tipo === tipo)?.total);
      return { codigo: s.codigo as CodigoMoneda, decimales: Number(s.decimales), monto: fijo(s.monto), entroHoy: de("INGRESO"), salioHoy: de("EGRESO") };
    }),
    ...libro,
  };
}

/** Ingresar o egresar dinero de la Caja Fuerte, con su concepto. El egreso no puede dejarla en negativo. */
export async function registrarMovimientoCajaFuerte(input: { tipo: "INGRESO" | "EGRESO"; monedaCodigo: string; monto: string; concepto: string; usuarioId: number }) {
  let monto: Decimal;
  try {
    monto = new Decimal(input.monto);
  } catch {
    throw errorHttp("El monto no es un número válido", 400);
  }
  if (!monto.isFinite() || !monto.gt(0)) throw errorHttp("El monto tiene que ser mayor a cero", 400);
  const concepto = input.concepto.trim();
  if (concepto.length < 3) throw errorHttp("Escribí la referencia: de dónde viene o a dónde va el dinero", 400);

  const caja = await cajaFuerte();
  const moneda = (await pool.query(`SELECT id, codigo, decimales FROM monedas WHERE codigo = $1`, [input.monedaCodigo])).rows[0];
  if (!moneda || !(MONEDAS_CAJA_FUERTE as readonly string[]).includes(moneda.codigo)) throw errorHttp("La Caja Fuerte se lleva en dólares, pesos y euros", 400);
  monto = monto.toDecimalPlaces(Number(moneda.decimales), Decimal.ROUND_HALF_UP);
  if (!monto.gt(0)) throw errorHttp("El monto tiene que ser mayor a cero", 400);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await abrirTurnoSiFalta(client, caja.id, moneda.id, input.usuarioId);
    await client.query(`INSERT INTO saldos_caja (caja_id, moneda_id, monto) SELECT $1, $2, 0 WHERE NOT EXISTS (SELECT 1 FROM saldos_caja WHERE caja_id = $1 AND moneda_id = $2)`, [caja.id, moneda.id]);
    const saldo = (await client.query(`SELECT id, monto FROM saldos_caja WHERE caja_id = $1 AND moneda_id = $2 FOR UPDATE`, [caja.id, moneda.id])).rows[0];
    const anterior = new Decimal(saldo.monto);
    const nuevo = input.tipo === "INGRESO" ? anterior.plus(monto) : anterior.minus(monto);
    if (nuevo.isNegative()) throw errorHttp(`La Caja Fuerte no tiene tanto en ${moneda.codigo}: hay ${anterior.toFixed(Number(moneda.decimales))}`, 409);
    await client.query(`UPDATE saldos_caja SET monto = $1 WHERE id = $2`, [nuevo.toFixed(4), saldo.id]);
    await client.query(
      `INSERT INTO movimientos_caja (caja_id, moneda_id, tipo, monto, saldo_anterior, saldo_nuevo, usuario_id, observacion) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [caja.id, moneda.id, input.tipo, monto.toFixed(4), anterior.toFixed(4), nuevo.toFixed(4), input.usuarioId, concepto]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Los movimientos de una caja como hoja de Excel (los más nuevos primero): fecha y hora, cliente, qué fue, si entró
 * o salió, la moneda, la tasa y cómo quedó el saldo. El cliente y la tasa salen de lo que generó el movimiento: un
 * movimiento de un cliente (confirmación pagada, abono, préstamo) o una compra/venta de ventanilla.
 * buscar: por cliente, referencia, descripción o quién lo hizo, en todo el historial.
 */
export async function movimientosDeCaja(cajaId: number, filtros: Omit<FiltrosCajaFuerte, "cajaId"> = {}) {
  const porPagina = Math.min(100, Math.max(5, Math.trunc(filtros.porPagina ?? 10)));
  const pagina = Math.max(1, Math.trunc(filtros.pagina ?? 1));
  const codigos = MONEDAS_CAJA_FUERTE as unknown as string[];
  const BASE = `
    WITH m AS (
      SELECT k.id, k.tipo::text AS tipo, k.monto, k.saldo_nuevo, k.created_at, k.observacion, k.referencia AS ref_caja, mo.codigo,
             k.anulado, ${CARGADO_A_MANO} AS a_mano,
             (SELECT json_agg(json_build_object('accion', e.accion, 'fecha', e.created_at, 'usuario', eu.nombre, 'motivo', e.motivo, 'antes', e.antes, 'despues', e.despues) ORDER BY e.id)
              FROM movimientos_caja_ediciones e LEFT JOIN usuarios eu ON eu.id = e.usuario_id WHERE e.movimiento_id = k.id) AS historial,
             u.nombre AS usuario_nombre, t.tipo::text AS transaccion_tipo, t.observacion AS transaccion_observacion,
             co.nombre AS caja_origen, cd.nombre AS caja_destino,
             cc.cliente AS cc_cliente, cc.modulo AS cc_modulo, cc.descripcion AS cc_descripcion,
             COALESCE(orig.descripcion, cc.descripcion) AS cc_detalle,
             COALESCE(orig.tasa, cc.tasa) AS cc_tasa, COALESCE(orig.cantidad_base, cc.cantidad_base) AS cc_cantidad,
             COALESCE(orig.moneda_base, cc.moneda_base) AS cc_moneda_base, COALESCE(orig.tasa_es_porcentaje, cc.tasa_es_porcentaje) AS cc_pct,
             op.cliente_nombre AS op_cliente, op.descripcion AS op_descripcion, op.tipo AS op_tipo, op.cantidad AS op_cantidad,
             op.moneda_operacion AS op_moneda, op.tasa AS op_tasa, op.divide AS op_divide, op.comision_pct AS op_comision, op.medio AS op_medio
      FROM movimientos_caja k
      JOIN monedas mo ON mo.id = k.moneda_id
      LEFT JOIN usuarios u ON u.id = k.usuario_id
      LEFT JOIN transacciones t ON t.id = k.transaccion_id
      LEFT JOIN cajas co ON co.id = t.caja_id
      LEFT JOIN cajas cd ON cd.id = t.caja_destino_id
      LEFT JOIN LATERAL (
        SELECT mc.id, mc.descripcion, mc.tasa, mc.cantidad_base, mc.tasa_es_porcentaje, mb.codigo AS moneda_base, te.nombre AS cliente, c2.modulo::text AS modulo
        FROM movimientos_cuenta_corriente mc
        JOIN cuentas_corrientes c2 ON c2.id = mc.cuenta_corriente_id
        JOIN terceros te ON te.id = c2.tercero_id
        LEFT JOIN monedas mb ON mb.id = mc.moneda_base_id
        WHERE mc.movimiento_caja_id = k.id ORDER BY mc.id LIMIT 1
      ) cc ON true
      -- el pago de una confirmación: la operación original trae la referencia y la tasa
      LEFT JOIN LATERAL (
        SELECT o.descripcion, o.tasa, o.cantidad_base, o.tasa_es_porcentaje, mb.codigo AS moneda_base
        FROM movimientos_cuenta_corriente o LEFT JOIN monedas mb ON mb.id = o.moneda_base_id
        WHERE cc.id IS NOT NULL AND o.pagado_movimiento_id = cc.id ORDER BY o.id LIMIT 1
      ) orig ON true
      -- compra o venta de ventanilla: se mueve la caja en la misma transacción en que se carga o se confirma
      LEFT JOIN LATERAL (
        SELECT o.* FROM operaciones_taquilla o
        WHERE cc.id IS NULL AND k.transaccion_id IS NULL AND k.observacion IS NULL AND o.caja_id = k.caja_id
          AND (o.confirmado_en = k.created_at OR o.created_at = k.created_at)
        ORDER BY o.id LIMIT 1
      ) op ON true
      WHERE k.caja_id = $1 AND mo.codigo = ANY($2::text[])
    )`;
  const buscar = (filtros.buscar ?? "").trim();
  const FILTRO = `($3::text IS NULL OR codigo = $3) AND ($4::text IS NULL OR tipo = $4)
    AND ($5::text IS NULL OR concat_ws(' ', cc_cliente, op_cliente, cc_detalle, op_descripcion, observacion, ref_caja, transaccion_observacion, usuario_nombre) ILIKE '%' || $5 || '%')`;
  const parametros = [cajaId, codigos, filtros.moneda ?? null, filtros.tipo ?? null, buscar || null];
  const total = Number((await pool.query(`${BASE} SELECT count(*) AS n FROM m WHERE ${FILTRO}`, parametros)).rows[0].n);
  const paginas = Math.max(1, Math.ceil(total / porPagina));
  const actual = Math.min(pagina, paginas);
  // cómo quedó cada saldo después del movimiento: el último saldo_nuevo de esa moneda hasta ahí
  const saldoTras = (codigo: string) =>
    `(SELECT x.saldo_nuevo FROM movimientos_caja x JOIN monedas xm ON xm.id = x.moneda_id WHERE x.caja_id = $1 AND xm.codigo = '${codigo}' AND x.id <= p.id ORDER BY x.id DESC LIMIT 1)`;
  const filas = await pool.query(
    `${BASE}
     SELECT p.*, ${saldoTras("USD")} AS saldo_usd, ${saldoTras("COP")} AS saldo_cop, ${saldoTras("EUR")} AS saldo_eur
     FROM (SELECT * FROM m WHERE ${FILTRO} ORDER BY id DESC LIMIT $6 OFFSET $7) p
     ORDER BY p.id DESC`,
    [...parametros, porPagina, (actual - 1) * porPagina]
  );

  const fijo = (v: unknown) => new Decimal((v as string | null) ?? 0).toFixed(4);
  const numero = (v: unknown) => (v == null ? null : new Decimal(v as string).toString());
  return {
    movimientos: filas.rows.map((f) => {
      const deCliente = f.cc_cliente != null;
      const deVentanilla = !deCliente && f.op_tipo != null;
      // la operación que generó el movimiento: cuánto, en qué moneda y a qué tasa
      const operacion = deVentanilla
        ? { cantidad: numero(f.op_cantidad), moneda: (f.op_moneda as string | null) ?? null, tasa: numero(f.op_tasa), divide: !!f.op_divide, comisionPct: numero(f.op_comision) }
        : deCliente && f.cc_cantidad != null
          ? { cantidad: numero(f.cc_cantidad)?.replace(/^-/, "") ?? null, moneda: (f.cc_moneda_base as string | null) ?? null, tasa: f.cc_pct ? null : numero(f.cc_tasa), divide: false, comisionPct: f.cc_pct ? numero(new Decimal(f.cc_tasa).times(100)) : null }
          : null;
      return {
        id: f.id as number,
        fecha: f.created_at as Date,
        tipo: f.tipo as "INGRESO" | "EGRESO",
        codigo: f.codigo as CodigoMoneda,
        monto: fijo(f.monto),
        cliente: ((f.cc_cliente ?? f.op_cliente) as string | null) ?? null,
        // de dónde vino o a dónde fue: lo escrito al cargarlo, lo del cliente, o la transferencia que lo generó
        concepto:
          (f.observacion as string | null) ??
          (deCliente
            ? ((f.cc_detalle as string | null) ?? "Movimiento de cliente")
            : deVentanilla
              ? `Ventanilla${f.op_descripcion ? ` · ${f.op_descripcion}` : ""}`
              : f.transaccion_tipo === "TRANSFERENCIA_INTERNA"
                ? `${f.transaccion_observacion ?? "Transferencia"} · ${f.tipo === "INGRESO" ? `desde ${f.caja_origen ?? "otra caja"}` : `hacia ${f.caja_destino ?? "otra caja"}`}`
                : f.transaccion_tipo === "FONDEO"
                  ? (f.transaccion_observacion ?? "Fondeo")
                  : (f.transaccion_observacion ?? "Ajuste de saldo")),
        origen: (deCliente ? "CLIENTE" : deVentanilla ? "VENTANILLA" : f.transaccion_tipo === "TRANSFERENCIA_INTERNA" ? "ENTRE_CAJAS" : "MANUAL") as "CLIENTE" | "VENTANILLA" | "ENTRE_CAJAS" | "MANUAL",
        operacion,
        manual: f.transaccion_tipo == null && !deCliente && !deVentanilla,
        corregible: !!f.a_mano && !f.anulado,
        anulado: !!f.anulado,
        historial: (f.historial as unknown[] | null) ?? [],
        usuario: (f.usuario_nombre as string | null) ?? "—",
        saldoUsd: f.saldo_usd != null ? fijo(f.saldo_usd) : null,
        saldoCop: f.saldo_cop != null ? fijo(f.saldo_cop) : null,
        saldoEur: f.saldo_eur != null ? fijo(f.saldo_eur) : null,
      };
    }),
    paginacion: { pagina: actual, porPagina, total, paginas },
  };
}
