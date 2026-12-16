import { pool } from "../db/pool";

// Historial de un módulo (Confirmaciones = CAJA): fila por fila lo que se registró en un día o en un rango,
// de todos los clientes, con las posibles confirmaciones dobles marcadas.
// No entran los pagos automáticos (el ABONO que salda una confirmación), los pagos parciales ni los reversos de un
// anulado: solo las operaciones que cargó una persona.

export type EstadoHistorial = "EN_PROCESO" | "POR_PAGAR" | "PAGADA" | "ANULADA" | "OK";

export interface FiltrosHistorial {
  modulo: "CAJA" | "CORRIENTE" | "POR_COBRAR" | "POR_PAGAR";
  desde: string; // AAAA-MM-DD (día de Bogotá)
  hasta: string;
  buscar?: string;
  medio?: string;
  estado?: EstadoHistorial;
  usuarioId?: number;
  soloDobles?: boolean;
  pagina?: number;
  porPagina?: number;
}

function siguienteDia(dia: string) {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export async function historialDelModulo(f: FiltrosHistorial) {
  const pagina = Math.max(1, f.pagina ?? 1);
  const porPagina = Math.min(500, Math.max(10, f.porPagina ?? 100));
  const desde = `${f.desde}T00:00:00-05:00`;
  const hasta = `${siguienteDia(f.hasta)}T00:00:00-05:00`;

  const sql = `
    WITH base AS (
      SELECT x.id, x.fecha, x.descripcion, x.tipo, x.monto, x.cantidad_base, x.tasa, x.tasa_es_porcentaje,
             x.estado_confirmacion, x.anulado, x.pagado_en, x.pagado_medio, x.cuenta_destino, x.usuario_id,
             cc.id AS cuenta_id, cc.tercero_id, t.nombre AS cliente, t.telefono, m.codigo AS moneda, mb.codigo AS moneda_base,
             coalesce(cm.nombre, cn.nombre) AS medio, u.nombre AS usuario,
             -- el número de la transferencia (6 o más dígitos seguidos en la descripción)
             substring(x.descripcion from '[0-9]{6,}') AS ref_num,
             CASE WHEN x.anulado THEN 'ANULADA'
                  WHEN x.pagado_en IS NOT NULL THEN 'PAGADA'
                  WHEN x.estado_confirmacion = 'EN_PROCESO' THEN 'EN_PROCESO'
                  WHEN x.monto > 0 AND cc.modulo = 'CAJA' THEN 'POR_PAGAR'
                  ELSE 'OK' END AS estado
        FROM movimientos_cuenta_corriente x
        JOIN cuentas_corrientes cc ON cc.id = x.cuenta_corriente_id
        JOIN terceros t ON t.id = cc.tercero_id
        JOIN monedas m ON m.id = cc.moneda_id
        LEFT JOIN monedas mb ON mb.id = x.moneda_base_id
        LEFT JOIN canales_cuenta_corriente cm ON cm.id = x.canal_id
        LEFT JOIN canales_cuenta_corriente cn ON cn.id = cc.canal_id
        LEFT JOIN usuarios u ON u.id = x.usuario_id
       WHERE cc.modulo = $1 AND x.fecha >= $2::timestamptz AND x.fecha < $3::timestamptz
         AND x.reverso_de_id IS NULL AND x.pago_parcial_de_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM movimientos_cuenta_corriente o WHERE o.pagado_movimiento_id = x.id)
    ),
    marcado AS (
      -- se marca sobre todo el período (antes de filtrar), así una doble se ve aunque se busque solo una de las dos
      SELECT b.*,
             (NOT b.anulado AND count(*) FILTER (WHERE NOT b.anulado) OVER (PARTITION BY b.tercero_id, b.moneda, abs(b.monto)) > 1) AS doble_monto,
             (NOT b.anulado AND b.ref_num IS NOT NULL AND count(*) FILTER (WHERE NOT b.anulado) OVER (PARTITION BY b.ref_num) > 1) AS doble_ref
        FROM base b
    ),
    filtrado AS (
      SELECT * FROM marcado
       WHERE ($4::text IS NULL OR concat_ws(' ', cliente, telefono, descripcion, usuario, cuenta_destino) ILIKE '%' || $4 || '%')
         AND ($5::text IS NULL OR medio = $5)
         AND ($6::text IS NULL OR estado = $6)
         AND ($7::int IS NULL OR usuario_id = $7)
         AND (NOT $8::boolean OR doble_monto OR doble_ref)
    )
    SELECT (SELECT count(*) FROM filtrado)::int AS total,
           (SELECT count(*) FROM filtrado WHERE doble_monto OR doble_ref)::int AS dobles,
           (SELECT coalesce(json_agg(json_build_object('moneda', moneda, 'entra', entra::text, 'sale', sale::text) ORDER BY moneda), '[]')
              FROM (SELECT moneda, sum(monto) FILTER (WHERE monto > 0 AND NOT anulado) AS entra, sum(-monto) FILTER (WHERE monto < 0 AND NOT anulado) AS sale
                      FROM filtrado GROUP BY moneda) s) AS totales,
           (SELECT coalesce(json_agg(DISTINCT medio), '[]') FROM marcado WHERE medio IS NOT NULL) AS medios,
           (SELECT coalesce(json_agg(json_build_object('id', usuario_id, 'nombre', usuario)), '[]')
              FROM (SELECT DISTINCT usuario_id, usuario FROM marcado WHERE usuario_id IS NOT NULL ORDER BY usuario) us) AS usuarios,
           (SELECT coalesce(json_agg(r), '[]') FROM (
              SELECT id, fecha, descripcion, tipo, monto::text AS monto, cantidad_base::text AS cantidad_base, tasa::text AS tasa, tasa_es_porcentaje, estado, pagado_medio, cuenta_destino,
                     cuenta_id, cliente, telefono, moneda, moneda_base, medio, usuario, doble_monto, doble_ref
                FROM filtrado ORDER BY fecha DESC, id DESC LIMIT $9 OFFSET $10) r) AS filas`;

  const r = await pool.query(sql, [
    f.modulo,
    desde,
    hasta,
    f.buscar?.trim() || null,
    f.medio || null,
    f.estado || null,
    f.usuarioId ?? null,
    !!f.soloDobles,
    porPagina,
    (pagina - 1) * porPagina,
  ]);
  const fila = r.rows[0];
  return {
    filas: fila.filas,
    totales: fila.totales as { moneda: string; entra: string | null; sale: string | null }[],
    medios: (fila.medios as string[]).sort(),
    usuarios: fila.usuarios as { id: number; nombre: string }[],
    dobles: fila.dobles as number,
    paginacion: { pagina, porPagina, total: fila.total as number, paginas: Math.max(1, Math.ceil(fila.total / porPagina)) },
  };
}
