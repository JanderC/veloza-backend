import { revisarZelleAlGuardar } from "./bloqueoZelle";
import { PoolClient } from "pg";
import Decimal from "decimal.js";
import * as XLSX from "xlsx";
import { pool } from "../db/pool";
import { libroListo, revisarReferenciaEnBanco } from "./libroBancos.service";
import { ENVIOS_BOLIVARES, comisionBolivares, type EnvioBolivares } from "./comisionesBolivares";
import { abrirTurnoSiFalta } from "./cierreCaja.service";
import { enviarMensaje } from "./whatsapp/envio";
import { asegurarChat } from "./whatsapp/mensajes";
import { claveDeChat, jidDeTelefono, type Linea } from "./whatsapp/transporte";
import { generarUrlTemporal, subirArchivo } from "./almacenamiento.service";
import { nombrePropio } from "../utils/nombres";

interface RegistrarMovimientoCCInput {
  // Lo cargó una persona (no un pago automático): en Confirmaciones no puede repetir una referencia ya registrada
  revisarReferencia?: boolean;
  // SHA-256 de las fotos del comprobante: la misma foto no entra dos veces
  huellasComprobante?: string[];
  // la persona ya vio el aviso de "parece repetida" y dijo que es otra transferencia
  confirmarDoble?: boolean;
  // La cuenta exacta: el mismo cliente puede tener cuenta en varios módulos con el mismo medio y moneda. Si no se
  // manda, se busca por tercero + medio + moneda (y el módulo, si viene).
  cuentaId?: number;
  modulo?: "CORRIENTE" | "POR_COBRAR" | "POR_PAGAR" | "CAJA";
  terceroId: number;
  canalId: number;
  monedaId: number; // moneda del saldo de la cuenta corriente (COP o USD, según la fase del Excel)
  tipo: "COMPRA" | "VENTA" | "ABONO" | "CARGO" | "AJUSTE";
  // CON SIGNO: + aumenta el saldo, - lo reduce (igual que el Excel).
  // Si no se manda, se calcula como cantidadBase x tasa (la columna MONTO del Excel).
  monto?: string;
  descripcion?: string;
  cantidadBase?: string;
  monedaBaseId?: number;
  tasa?: string;
  // true si la tasa es una comisión en % (viaja como fracción: 3% = "0.03")
  tasaEsPorcentaje?: boolean;
  transaccionId?: number;
  usuarioId: number;
  fecha?: string;
  categoriaId?: number;
  // --- Opcional: si este movimiento TAMBIÉN es un ingreso/egreso real de
  // efectivo (la columna "TOTAL DE PESOS" del Excel), se registra en la
  // misma transacción SQL, todo o nada.
  cajaId?: number;
  montoCaja?: string; // con signo, en la moneda de la caja (normalmente COP)
  monedaCajaId?: number; // moneda de la caja; si no se manda, se usa monedaId
  metodoPagoId?: number;
  observacionCaja?: string; // qué fue, en el movimiento de la caja
  // la referencia del banco o del capture: queda en el libro de la cuenta y no se repite para otro cliente
  referenciaCaja?: string;
  reversoDeId?: number;
  cuentaDestino?: string; // a qué cuenta del cliente se le pagó (opcional)
  // Comisión descontada del monto: la tasa viaja como factor (4% -> "0.96") y cantidad × factor = lo que queda
  comisionDescontada?: boolean;
  comisionIncluida?: boolean; // el % ya venía sumado en lo enviado: la tasa es 1 / (1 + %)
  // Confirmaciones: el medio de ESTE movimiento. El cliente se registra una sola vez y cada movimiento lleva su medio
  // (hoy Nequi, mañana Bancolombia). Sin él, vale el medio de la cuenta.
  canalMovimientoId?: number;
  // Confirmación de la transferencia: entra ya confirmada, o pendiente hasta que se verifique (ej. Western Union)
  estadoConfirmacion?: "EN_PROCESO" | "CONFIRMADA";
  // Confirmaciones: las transferencias con que se armó (cada una con su fórmula). Sus resultados suman el monto.
  transferencias?: TransferenciaInput[];
  // lo que suman las transferencias (lo que envió el cliente), antes de la comisión o la tasa
  totalEnviado?: string;
}

export interface TransferenciaInput {
  referencia?: string;
  remitente?: string;
  cantidad: string;
  formula: "TASA" | "DIVIDIR" | "COMISION" | "DIRECTO";
  valor?: string;
  resultado: string;
}

// El nombre para comparar: sin mayúsculas, tildes ni espacios de más ("Raúl  Sánchez" = "raul sanchez")
const normalizarSql = (expr: string) => `regexp_replace(translate(lower(trim(${expr})), 'áéíóúüñ', 'aeiouun'), '\\s+', ' ', 'g')`;
const NOMBRE_NORMALIZADO = normalizarSql("nombre");

function errorHttp(mensaje: string, status: number) {
  return Object.assign(new Error(mensaje), { status });
}

function aDecimal(valor: string, campo: string) {
  try {
    const d = new Decimal(valor);
    if (!d.isFinite()) throw new Error();
    return d;
  } catch {
    throw errorHttp(`${campo} no es un número válido`, 400);
  }
}

/** Los números de referencia de la descripción "Operación · referencia y quién (cantidad a tasa)": 6 o más caracteres con un dígito. */
export function codigosDeLaDescripcion(descripcion: string): string[] {
  const i = descripcion.indexOf(" · ");
  if (i < 0) return [];
  const parte = descripcion.slice(i + 3).replace(/ \([0-9.,]+ [A-Z]{3,5} a [0-9.,]+\)$/, "");
  const codigos = parte
    .split(/[\s/,;]+/)
    .map((p) => p.replace(/[^A-Za-z0-9]/g, "").toLowerCase())
    .filter((c) => c.length >= 6 && /[0-9]/.test(c));
  return [...new Set(codigos)];
}

/**
 * Confirmaciones: la misma referencia no puede entrar dos veces por el mismo medio (dos personas cargando el mismo
 * comprobante a la vez pasaban las dos: la pantalla revisa antes de guardar, pero no ve lo que otra está guardando).
 * Se bloquea con un candado por referencia, así la segunda espera a la primera y la ve.
 * Bancolombia numera los comprobantes por cuenta: ahí el mismo número puede ser otra transferencia y no se bloquea.
 * Excepción: un pago repartido en varias monedas es la misma referencia en las cuentas de otra moneda del cliente,
 * cargada por la misma persona en el momento: eso sí entra.
 * También cuenta como la misma una que empieza igual que otra ya registrada (desde 10 caracteres): "05913223860400",
 * con "00" de más al final, es la referencia 059132238604.
 */
async function revisarReferenciaRepetida(client: PoolClient, d: { descripcion: string; canalId: number; cuentaId: number; usuarioId: number }) {
  const codigos = codigosDeLaDescripcion(d.descripcion);
  if (!codigos.length) return;
  const canal = await client.query(`SELECT nombre FROM canales_cuenta_corriente WHERE id = $1`, [d.canalId]);
  if (canal.rows[0]?.nombre === "BANCOLOMBIA") return;
  const normal = codigos.map((c) => c.replace(/^0+/, "")).filter(Boolean);
  // el candado va por los primeros 10 caracteres: una referencia y la misma con algo de más esperan al mismo
  for (const c of [...new Set(normal.map((c) => c.slice(0, 10)))].sort()) await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ref-conf:${d.canalId}:${c}`]);
  const r = await client.query(
    `SELECT mc.fecha, t.nombre AS cliente, u.nombre AS usuario, w.clave
       FROM movimientos_cuenta_corriente mc
       JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
       JOIN terceros t ON t.id = cc.tercero_id
       LEFT JOIN usuarios u ON u.id = mc.usuario_id,
            LATERAL (SELECT lower(regexp_replace(p, '[^A-Za-z0-9]', '', 'g')) AS clave
                       FROM regexp_split_to_table(regexp_replace(split_part(mc.descripcion, ' · ', 2), ' \\([0-9.,]+ [A-Z]{3,5} a [0-9.,]+\\)$', ''), '[[:space:]/,;]+') AS p) w
      WHERE cc.modulo = 'CAJA' AND NOT mc.anulado AND mc.reverso_de_id IS NULL AND mc.pago_parcial_de_id IS NULL
        AND position(' · ' in mc.descripcion) > 0
        AND COALESCE(mc.canal_id, cc.canal_id) = $2
        AND NOT EXISTS (SELECT 1 FROM movimientos_cuenta_corriente p WHERE p.pagado_movimiento_id = mc.id)
        AND (ltrim(w.clave, '0') = ANY($1::text[])
             OR (length(ltrim(w.clave, '0')) >= 10
                 AND EXISTS (SELECT 1 FROM unnest($1::text[]) c WHERE length(c) >= 10 AND (ltrim(w.clave, '0') LIKE c || '%' OR c LIKE ltrim(w.clave, '0') || '%'))))
        -- pago repartido: la misma persona, en el momento, en otra cuenta (otra moneda) del cliente
        AND NOT (mc.usuario_id = $3 AND mc.cuenta_corriente_id <> $4 AND mc.fecha > now() - interval '30 minutes')
        -- pago repartido en la misma cuenta: "… · parte 2 de 2" lleva la referencia de la "parte 1 de 2" (misma
        -- persona, mismo cliente, en el momento). Otra parte del mismo reparto no es un doble; la MISMA parte sí.
        AND NOT ($5::text IS NOT NULL AND mc.usuario_id = $3 AND cc.tercero_id = (SELECT tercero_id FROM cuentas_corrientes WHERE id = $4)
                 AND mc.created_at > now() - interval '30 minutes'
                 AND substring(mc.descripcion from ' · parte ([0-9]+) de [0-9]+') IS NOT NULL
                 AND substring(mc.descripcion from ' · parte ([0-9]+) de [0-9]+') <> $5)
      ORDER BY mc.fecha DESC LIMIT 1`,
    [normal, d.canalId, d.usuarioId, d.cuentaId, /· parte (\d+) de \d+/.exec(d.descripcion)?.[1] ?? null]
  );
  const ya = r.rows[0];
  if (!ya) return;
  throw errorHttp(
    `La referencia ${ya.clave} ya está registrada por este medio: ${ya.cliente}, ${cuandoFue(ya.fecha)}${ya.usuario ? `, la cargó ${ya.usuario}` : ""}. No se guardó para no duplicarla.`,
    409
  );
}

const cuandoFue = (f: Date | string) =>
  new Date(f).toLocaleString("es-CO", { timeZone: "America/Bogota", day: "2-digit", month: "2-digit", hour: "numeric", minute: "2-digit" });

// Las tablas de la migración 061: mientras no estén, la foto no se revisa (lo demás sí)
let proteccionOk = false;
async function proteccionLista() {
  if (!proteccionOk) proteccionOk = (await pool.query(`SELECT to_regclass('public.huellas_comprobantes') IS NOT NULL AS hay`)).rows[0].hay as boolean;
  return proteccionOk;
}

/** La misma foto del comprobante (misma huella) no puede quedar en dos confirmaciones vigentes, sea cual sea el medio. */
async function revisarFotoRepetida(client: PoolClient, huellas: string[]) {
  if (!huellas.length || !(await proteccionLista())) return;
  for (const h of [...huellas].sort()) await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`foto-conf:${h}`]);
  const r = await client.query(
    `SELECT mc.created_at, t.nombre AS cliente, u.nombre AS usuario, cn.nombre AS medio
       FROM huellas_comprobantes h
       JOIN movimientos_cuenta_corriente mc ON mc.id = h.movimiento_id
       JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
       JOIN terceros t ON t.id = cc.tercero_id
       LEFT JOIN canales_cuenta_corriente cn ON cn.id = COALESCE(mc.canal_id, cc.canal_id)
       LEFT JOIN usuarios u ON u.id = mc.usuario_id
      WHERE h.huella = ANY($1::text[]) AND NOT mc.anulado
      ORDER BY mc.created_at DESC LIMIT 1`,
    [huellas]
  );
  const ya = r.rows[0];
  if (!ya) return;
  throw errorHttp(
    `Esta misma foto del comprobante ya está en otra confirmación: ${ya.cliente}${ya.medio ? ` por ${ya.medio}` : ""}, ${cuandoFue(ya.created_at)}${ya.usuario ? `, la cargó ${ya.usuario}` : ""}. No se guardó para no duplicarla.`,
    409
  );
}

/**
 * El mismo cliente, por el mismo medio y en la misma moneda, con el mismo monto cargado en las últimas 12 horas:
 * puede ser otra transferencia de verdad, pero casi siempre es la misma cargada dos veces (Bancolombia no tiene
 * referencia que la delate). No se guarda hasta que la persona diga que es otra; eso queda anotado.
 * Devuelve el movimiento parecido cuando la persona ya lo confirmó.
 */
async function revisarPosibleDoble(
  client: PoolClient,
  d: { terceroId: number; monedaId: number; canalId: number; monto: Decimal; confirmado: boolean; descripcion: string }
): Promise<number | null> {
  if (d.monto.isZero()) return null;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`doble-conf:${d.terceroId}:${d.monedaId}:${d.monto.abs().toFixed(2)}`]);
  const r = await client.query(
    `SELECT mc.id, mc.created_at, mc.descripcion, mc.pagado_en IS NOT NULL AS pagada, u.nombre AS usuario, t.nombre AS cliente, cn.nombre AS medio
       FROM movimientos_cuenta_corriente mc
       JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
       JOIN terceros t ON t.id = cc.tercero_id
       LEFT JOIN canales_cuenta_corriente cn ON cn.id = COALESCE(mc.canal_id, cc.canal_id)
       LEFT JOIN usuarios u ON u.id = mc.usuario_id
      WHERE cc.tercero_id = $1 AND cc.modulo = 'CAJA' AND cc.moneda_id = $2 AND COALESCE(mc.canal_id, cc.canal_id) = $3
        AND mc.monto = $4::numeric AND NOT mc.anulado AND mc.reverso_de_id IS NULL AND mc.pago_parcial_de_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM movimientos_cuenta_corriente p WHERE p.pagado_movimiento_id = mc.id)
        AND mc.fecha > now() - interval '3 days' AND mc.created_at > now() - interval '12 hours'
      ORDER BY mc.created_at DESC`,
    [d.terceroId, d.monedaId, d.canalId, d.monto.toFixed(4)]
  );
  // Con referencias distintas es otra transferencia (la misma referencia ya la frena revisarReferenciaRepetida):
  // solo se pregunta cuando no hay referencia con qué comparar
  const nuevas = codigosDeLaDescripcion(d.descripcion).map((c) => c.replace(/^0+/, ""));
  const distinta = (desc: string) => {
    const otras = codigosDeLaDescripcion(desc ?? "").map((c) => c.replace(/^0+/, ""));
    return nuevas.length > 0 && otras.length > 0 && !nuevas.some((c) => otras.some((o) => o === c || o.startsWith(c) || c.startsWith(o)));
  };
  const ya = r.rows.find((x) => !distinta(x.descripcion));
  if (!ya) return null;
  if (d.confirmado) return ya.id;
  const monto = d.monto.abs().toNumber().toLocaleString("es-CO", { maximumFractionDigits: 2 });
  throw Object.assign(
    new Error(
      `¿Confirmación repetida? ${ya.cliente} ya tiene ${monto} por ${ya.medio ?? "este medio"} cargada ${cuandoFue(ya.created_at)}` +
        `${ya.usuario ? ` por ${ya.usuario}` : ""} (${String(ya.descripcion ?? "").slice(0, 80)})${ya.pagada ? ", y ya está PAGADA" : ""}.`
    ),
    { status: 409, codigo: "POSIBLE_DOBLE" }
  );
}

/**
 * Registra un movimiento de cuenta corriente y, si corresponde, el
 * movimiento de caja asociado -- de forma ATÓMICA. Si algo falla en
 * cualquiera de los dos, no queda ninguno aplicado.
 */
/** "Bancolombia" (la genérica) es solo un método de pago: se anota por dónde se pagó, pero no mueve el saldo de ninguna cuenta. */
export const CUENTA_SOLO_METODO = /^\s*(bancolombia|bol[ií]vares)\s*$/i;
/** Cuentas que no llevan saldo en el sistema: las genéricas (Bancolombia, Bolívares), las de bolívares y las de pesos.
 *  Lo que se paga por ahí queda anotado en la hoja del cliente; el saldo se cuadra a mano con el cierre de Capital. */
export async function esCuentaSinSaldo(db: { query: typeof pool.query }, cajaId: number) {
  const c = (await db.query(`SELECT c.nombre, c.tipo, m.codigo FROM cajas c LEFT JOIN monedas m ON m.id = c.moneda_id WHERE c.id = $1`, [cajaId])).rows[0];
  // las de bolívares y las de pesos (Bancolombia, Nequi…); las de dólares/euros (Zelle…) sí llevan saldo
  return !!c && c.tipo === "BANCO" && (CUENTA_SOLO_METODO.test(c.nombre) || !c.codigo || c.codigo === "VES" || c.codigo === "COP");
}

export async function registrarMovimientoCuentaCorriente(input: RegistrarMovimientoCCInput) {
  const cantidad = input.cantidadBase !== undefined ? aDecimal(input.cantidadBase, "La cantidad") : null;
  const tasa = input.tasa !== undefined ? aDecimal(input.tasa, "La tasa") : null;
  if (tasa && tasa.lte(0)) throw errorHttp("La tasa debe ser mayor a cero", 400);
  if (input.monto === undefined && !(cantidad && tasa)) {
    throw errorHttp("Indicá el monto, o la cantidad y la tasa para calcularlo", 400);
  }

  const client: PoolClient = await pool.connect();

  try {
    await client.query("BEGIN");

    // MONTO = CANTIDAD x TASA, redondeado a los decimales de la moneda de la cuenta
    const monedaResult = await client.query(`SELECT decimales FROM monedas WHERE id = $1`, [input.monedaId]);
    if (!monedaResult.rows[0]) throw errorHttp("Moneda no encontrada", 404);
    const decimales = Number(monedaResult.rows[0].decimales);
    const calculado = cantidad && tasa ? cantidad.times(tasa).toDecimalPlaces(decimales, Decimal.ROUND_HALF_UP) : null;
    const monto = input.monto !== undefined ? aDecimal(input.monto, "El monto") : calculado!;
    if (input.monto !== undefined && calculado && !monto.eq(calculado)) {
      throw errorHttp(`El monto (${monto.toString()}) no coincide con cantidad x tasa (${calculado.toString()})`, 400);
    }
    if (monto.isZero()) throw errorHttp("El monto no puede ser cero", 400);

    // ---------- 1) Cuenta corriente (get-or-create + lock) ----------
    const cuentaResult = input.cuentaId
      ? await client.query(`SELECT * FROM cuentas_corrientes WHERE id = $1 FOR UPDATE`, [input.cuentaId])
      : await client.query(
          `SELECT * FROM cuentas_corrientes
           WHERE tercero_id = $1 AND canal_id = $2 AND moneda_id = $3 AND ($4::text IS NULL OR modulo = $4)
           FOR UPDATE`,
          [input.terceroId, input.canalId, input.monedaId, input.modulo ?? null]
        );
    if (input.cuentaId && !cuentaResult.rows[0]) throw errorHttp("Cuenta no encontrada", 404);
    // el mismo cliente con cuenta en dos módulos (mismo medio y moneda): sin decir cuál, no se adivina
    if (cuentaResult.rows.length > 1) throw errorHttp("Ese cliente tiene cuenta en varios módulos con ese medio y moneda: recargá la página (F5) y volvé a intentar", 409);

    let cuenta;
    if (cuentaResult.rows.length === 0) {
      const insert = await client.query(
        `INSERT INTO cuentas_corrientes (tercero_id, canal_id, moneda_id, saldo_actual, modulo)
         VALUES ($1, $2, $3, 0, $4) RETURNING *`,
        [input.terceroId, input.canalId, input.monedaId, input.modulo ?? "CORRIENTE"]
      );
      cuenta = insert.rows[0];
    } else {
      cuenta = cuentaResult.rows[0];
    }
    if (cuenta.estado !== "DISPONIBLE") {
      throw errorHttp(`La cuenta está ${String(cuenta.estado).toLowerCase()}: no admite movimientos`, 409);
    }
    // Confirmaciones cargadas por una persona: ni la misma referencia, ni la misma foto, ni (sin que lo confirme) el
    // mismo monto del mismo cliente por el mismo medio en el día
    const revisarDobles = !!input.revisarReferencia && cuenta.modulo === "CAJA" && !input.reversoDeId;
    let parecidoConfirmado: number | null = null;
    if (revisarDobles) {
      const canalMov = input.canalMovimientoId ?? cuenta.canal_id;
      await revisarReferenciaRepetida(client, { descripcion: input.descripcion ?? "", canalId: canalMov, cuentaId: cuenta.id, usuarioId: input.usuarioId });
      await revisarFotoRepetida(client, input.huellasComprobante ?? []);
      parecidoConfirmado = await revisarPosibleDoble(client, {
        terceroId: cuenta.tercero_id,
        monedaId: cuenta.moneda_id,
        canalId: canalMov,
        monto,
        confirmado: !!input.confirmarDoble,
        descripcion: input.descripcion ?? "",
      });
    }

    // Zelle marcado como fraude, o plata que entra y fue a una cuenta ajena: no se guarda sin la autorización de David
    if (!input.reversoDeId) {
      const numeros = [input.descripcion, ...(input.transferencias ?? []).map((t) => t.referencia)].filter(Boolean).join(" ");
      await revisarZelleAlGuardar(client, numeros, cuenta.modulo === "CAJA" ? monto.isPositive() : monto.isNegative());
    }

    const saldoAnterior = new Decimal(cuenta.saldo_actual);
    const saldoNuevo = saldoAnterior.plus(monto);

    await client.query(`UPDATE cuentas_corrientes SET saldo_actual = $1 WHERE id = $2`, [
      saldoNuevo.toFixed(4),
      cuenta.id,
    ]);

        const movResult = await client.query(
      `INSERT INTO movimientos_cuenta_corriente
        (cuenta_corriente_id, fecha, descripcion, tipo, cantidad_base, moneda_base_id, tasa, monto, saldo_anterior, saldo_nuevo, transaccion_id, usuario_id, categoria_id, reverso_de_id, anulado, tasa_es_porcentaje, cuenta_destino, comision_descontada, estado_confirmacion, comision_incluida, canal_id)
       VALUES ($1, COALESCE($2::timestamptz, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::int, $14::int IS NOT NULL, $15, $16, $17, $18, $19, $20)
       RETURNING *`,
      [
        cuenta.id, input.fecha ?? null, input.descripcion ?? null, input.tipo,
        input.cantidadBase ?? null, input.monedaBaseId ?? null, input.tasa ?? null,
        monto.toFixed(4), saldoAnterior.toFixed(4), saldoNuevo.toFixed(4),
        input.transaccionId ?? null, input.usuarioId, input.categoriaId ?? null, input.reversoDeId ?? null,
        !!((input.tasaEsPorcentaje || input.comisionDescontada) && tasa),
        input.cuentaDestino?.trim() || null,
        !!(input.comisionDescontada && tasa),
        input.reversoDeId ? null : (input.estadoConfirmacion ?? null),
        !!(input.comisionDescontada && input.comisionIncluida && tasa),
        input.canalMovimientoId ?? null,
      ]
    );

    if (revisarDobles) {
      const movId = movResult.rows[0].id;
      const huellas = input.huellasComprobante ?? [];
      if (huellas.length && (await proteccionLista()))
        await client.query(`INSERT INTO huellas_comprobantes (huella, movimiento_id) SELECT unnest($1::text[]), $2 ON CONFLICT DO NOTHING`, [huellas, movId]);
      if (parecidoConfirmado && (await proteccionLista()))
        await client.query(`INSERT INTO dobles_confirmados (movimiento_id, parecido_id, usuario_id) VALUES ($1, $2, $3)`, [movId, parecidoConfirmado, input.usuarioId]);
    }

    // La fórmula del cliente se guarda con su primer movimiento: por tasa o con comisión descontada
    if (cuenta.formula == null && tasa && !input.reversoDeId) {
      if (input.comisionDescontada) {
        await client.query(`UPDATE cuentas_corrientes SET formula = 'COMISION', comision_pct = $1 WHERE id = $2`, [
          // el % del cliente: descontado es 1 - factor; ya sumado en lo enviado es 1/factor - 1
          (input.comisionIncluida ? new Decimal(1).div(tasa).minus(1) : new Decimal(1).minus(tasa)).times(100).toFixed(4),
          cuenta.id,
        ]);
      } else if (!input.tasaEsPorcentaje) {
        await client.query(`UPDATE cuentas_corrientes SET formula = 'TASA', tasa_habitual = COALESCE(tasa_habitual, $1) WHERE id = $2`, [tasa.toFixed(8), cuenta.id]);
      }
    }

    // ---------- 2) Caja física, SOLO si este movimiento también mueve efectivo ----------
    let movimientoCaja = null;
    const soloMetodo = !!input.cajaId && (await esCuentaSinSaldo(client, input.cajaId));
    if (input.cajaId && !soloMetodo) {
      const montoCaja = input.montoCaja !== undefined ? aDecimal(input.montoCaja, "El monto de caja") : monto;
      const monedaCajaId = input.monedaCajaId ?? input.monedaId;
      const tipoMovimiento = montoCaja.isPositive() ? "INGRESO" : "EGRESO";
      const montoAbsoluto = montoCaja.abs();

      // Cuenta de banco de la empresa (Confirmaciones): la referencia no entra dos veces para dos clientes, y si esa
      // plata ya está en el libro porque vino en un estado de cuenta, se enlaza con ese movimiento (no se suma otra vez)
      const esBanco = (await client.query(`SELECT tipo FROM cajas WHERE id = $1`, [input.cajaId])).rows[0]?.tipo === "BANCO";
      const conLibro = esBanco && (await libroListo());
      if (conLibro && !input.reversoDeId) {
        const { enlazarCon } = await revisarReferenciaEnBanco(client, {
          cajaId: input.cajaId,
          referencia: input.referenciaCaja ?? null,
          tipo: tipoMovimiento,
          monto: montoAbsoluto.toFixed(4),
        });
        if (enlazarCon) {
          await client.query(`UPDATE movimientos_cuenta_corriente SET movimiento_caja_id = $1 WHERE id = $2`, [enlazarCon, movResult.rows[0].id]);
          if (input.observacionCaja) await client.query(`UPDATE movimientos_caja SET observacion = $1 WHERE id = $2`, [input.observacionCaja, enlazarCon]);
          movimientoCaja = (await client.query(`SELECT * FROM movimientos_caja WHERE id = $1`, [enlazarCon])).rows[0];
        }
      }
    if (!movimientoCaja) {
      // Como en los fondeos: si la caja no tiene turno abierto en esa moneda, se abre con este movimiento
      await abrirTurnoSiFalta(client, input.cajaId, monedaCajaId, input.usuarioId);

      const saldoCajaResult = await client.query(
        `SELECT id, monto FROM saldos_caja WHERE caja_id = $1 AND moneda_id = $2 FOR UPDATE`,
        [input.cajaId, monedaCajaId]
      );

      let saldoCajaAnterior: Decimal;
      let saldoCajaId: number;

      if (saldoCajaResult.rows.length === 0) {
        saldoCajaAnterior = new Decimal(0);
        const insertSaldo = await client.query(
          `INSERT INTO saldos_caja (caja_id, moneda_id, monto) VALUES ($1, $2, 0) RETURNING id`,
          [input.cajaId, monedaCajaId]
        );
        saldoCajaId = insertSaldo.rows[0].id;
      } else {
        saldoCajaAnterior = new Decimal(saldoCajaResult.rows[0].monto);
        saldoCajaId = saldoCajaResult.rows[0].id;
      }

      const saldoCajaNuevo =
        tipoMovimiento === "INGRESO" ? saldoCajaAnterior.plus(montoAbsoluto) : saldoCajaAnterior.minus(montoAbsoluto);

      // Una caja física no puede quedar en negativo. Una cuenta de banco de la empresa sí: su saldo real no se carga
      // en el sistema, y lo que se paga por ahí (una confirmación pagada por Bancolombia, por ejemplo) igual se anota.
      const tipoCaja = (await client.query(`SELECT tipo FROM cajas WHERE id = $1`, [input.cajaId])).rows[0]?.tipo;
      if (saldoCajaNuevo.isNegative() && tipoCaja !== "BANCO") {
        throw Object.assign(new Error("Saldo insuficiente en caja para este movimiento"), { status: 409 });
      }

      await client.query(`UPDATE saldos_caja SET monto = $1 WHERE id = $2`, [saldoCajaNuevo.toFixed(4), saldoCajaId]);

      const movCajaResult = await client.query(
        `INSERT INTO movimientos_caja
          (caja_id, moneda_id, metodo_pago_id, tipo, monto, saldo_anterior, saldo_nuevo, usuario_id, observacion)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [
          input.cajaId,
          monedaCajaId,
          input.metodoPagoId ?? null,
          tipoMovimiento,
          montoAbsoluto.toFixed(4),
          saldoCajaAnterior.toFixed(4),
          saldoCajaNuevo.toFixed(4),
          input.usuarioId,
          input.observacionCaja ?? null,
        ]
      );
      movimientoCaja = movCajaResult.rows[0];
      if (conLibro && input.referenciaCaja?.trim()) {
        await client.query(`UPDATE movimientos_caja SET referencia = $1 WHERE id = $2`, [input.referenciaCaja.trim().slice(0, 60), movimientoCaja.id]);
      }
      await client.query(`UPDATE movimientos_cuenta_corriente SET movimiento_caja_id = $1 WHERE id = $2`, [
        movimientoCaja.id,
        movResult.rows[0].id,
      ]);
    }
    }
    if (input.reversoDeId) {
      await client.query(`UPDATE movimientos_cuenta_corriente SET anulado = true WHERE id = $1`, [input.reversoDeId]);
    }

    // Las transferencias con que se armó: cada una con su resultado; entre todas tienen que dar el monto
    const transferencias: { id: number; orden: number }[] = [];
    if (input.transferencias?.length) {
      // lo que suman tiene que ser lo enviado (la comisión o la tasa se aplica una vez sobre ese total)
      const suma = input.transferencias.reduce((s, t) => s.plus(aDecimal(t.cantidad, "La cantidad de una transferencia").abs()), new Decimal(0));
      const objetivo = input.totalEnviado !== undefined ? aDecimal(input.totalEnviado, "El total enviado").abs() : monto.abs();
      if (suma.minus(objetivo).abs().gt(new Decimal(0.01).times(input.transferencias.length))) {
        throw errorHttp(`Las transferencias suman ${suma.toFixed(2)} y el total enviado es ${objetivo.toFixed(2)}`, 400);
      }
      for (const [i, t] of input.transferencias.entries()) {
        const r = await client.query(
          `INSERT INTO movimiento_transferencias (movimiento_id, orden, referencia, remitente, cantidad, formula, valor, resultado) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, orden`,
          [
            movResult.rows[0].id,
            i + 1,
            t.referencia?.trim() || null,
            t.remitente?.trim() || null,
            aDecimal(t.cantidad, "La cantidad de una transferencia").abs().toFixed(8),
            t.formula,
            t.valor ? aDecimal(t.valor, "La tasa de una transferencia").abs().toFixed(8) : null,
            aDecimal(t.resultado, "El resultado de una transferencia").abs().toFixed(4),
          ]
        );
        transferencias.push(r.rows[0]);
      }
    }

    await client.query("COMMIT");
    return { movimiento: movResult.rows[0], saldoNuevo: saldoNuevo.toFixed(4), movimientoCaja, transferencias };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function cambiarEstadoCuentaCorriente(id: number, estado: "DISPONIBLE" | "BLOQUEADA" | "CERRADA") {
  const result = await pool.query(`UPDATE cuentas_corrientes SET estado = $1 WHERE id = $2 RETURNING *`, [
    estado,
    id,
  ]);
  if (result.rows.length === 0) {
    throw Object.assign(new Error("Cuenta corriente no encontrada"), { status: 404 });
  }
  return result.rows[0];
}

// ---------- Abrir una cuenta (proveedor o cliente + canal de pago + moneda) ----------
const ZONA = "America/Bogota";

interface CrearCuentaInput {
  terceroId?: number;
  nuevoTercero?: { nombre: string; tipo: "CLIENTE" | "PROVEEDOR" | "MIXTO" | "AMIGO" | "EVENTUAL"; identificacion?: string; telefono?: string };
  canalId?: number; // opcional: sin banco, la cuenta queda en el canal SIN_BANCO
  // Si se le cobra en otra moneda que la de la contabilidad (ej. cuenta en USD, se cobra en COP): cuál y a qué tasa manual
  monedaCobroId?: number;
  tasaCobro?: string;
  modulo?: ModuloCuenta; // dónde se lleva: Cuentas Corrientes (por defecto), Cuentas por Cobrar o Cajas y Confirmaciones
  referencia?: string; // dato libre del cliente (Cajas y Confirmaciones)
  grupoCobro?: string; // Cuentas por Cobrar: en qué grupo va ("Cerveloza", "Zelle", "Préstamos"...)
  // Confirmaciones: si ya hay un cliente con ese nombre, se usa ese (y su cuenta con ese medio y moneda, o se le abre una)
  // en vez de rechazarlo. La pantalla lo manda después de preguntar "ya existe, ¿es el mismo?".
  usarExistente?: boolean;
  monedaId: number;
  // con signo, como el "Saldo pendiente" con el que arranca la hoja del Excel: + me debe, - yo le debo
  saldoInicial?: string;
  usuarioId: number;
}

/** El teléfono identifica al cliente: el que ya tiene ese número (los últimos 10 dígitos), sin contar a "excluirId". */
export async function clienteConTelefono(telefono: string | null | undefined, excluirId?: number) {
  const digitos = (telefono ?? "").replace(/\D/g, "").slice(-10);
  if (digitos.length < 7) return null;
  const r = await pool.query(
    `SELECT id, nombre FROM terceros WHERE activo AND right(regexp_replace(coalesce(telefono, ''), '\\D', '', 'g'), 10) = $1 AND id <> $2 ORDER BY id LIMIT 1`,
    [digitos, excluirId ?? 0]
  );
  return (r.rows[0] as { id: number; nombre: string } | undefined) ?? null;
}

export const CANAL_SIN_BANCO = "SIN_BANCO";
export type ModuloCuenta = "CORRIENTE" | "POR_COBRAR" | "POR_PAGAR" | "CAJA";

/** Cobrar en la misma moneda de la contabilidad no necesita tasa; en otra, la tasa manual es obligatoria. */
function validarCobro(monedaId: number, monedaCobroId: number | null, tasaCobro?: string) {
  if (!monedaCobroId || monedaCobroId === monedaId) return { monedaCobroId: null, tasaCobro: null };
  const tasa = tasaCobro !== undefined ? aDecimal(tasaCobro, "La tasa de cobro") : null;
  if (!tasa || tasa.lte(0)) throw errorHttp("Para cobrar en otra moneda hace falta la tasa", 400);
  return { monedaCobroId, tasaCobro: tasa.toFixed(8) };
}

/** Cambiar en qué moneda se le cobra a la cuenta y a qué tasa. No toca el saldo: la contabilidad sigue en su moneda. */
export async function configurarCobroCuenta(id: number, datos: { monedaCobroId: number | null; tasaCobro?: string }) {
  const cuenta = await obtenerCuentaCorriente(id);
  const cobro = validarCobro(cuenta.moneda_id, datos.monedaCobroId, datos.tasaCobro);
  await pool.query(`UPDATE cuentas_corrientes SET moneda_cobro_id = $1, tasa_cobro = $2 WHERE id = $3`, [cobro.monedaCobroId, cobro.tasaCobro, id]);
  return obtenerCuentaCorriente(id);
}

export async function crearCuentaCorriente(input: CrearCuentaInput) {
  const saldoInicial = input.saldoInicial !== undefined ? aDecimal(input.saldoInicial, "El saldo inicial") : null;
  const canalId = input.canalId ?? ((await crearCanal(CANAL_SIN_BANCO)).id as number);
  const cobro = validarCobro(input.monedaId, input.monedaCobroId ?? null, input.tasaCobro);
  let terceroId = input.terceroId;
  let usarExistente = input.usarExistente;
  if (!terceroId) {
    const n = input.nuevoTercero;
    if (!n?.nombre.trim()) throw errorHttp("Elegí un tercero o escribí el nombre del nuevo", 400);
    // El cliente es uno solo para todos los módulos: el mismo nombre no se crea dos veces (ni en otro módulo)
    // ...y el teléfono identifica al cliente: con ese número es él, esté en el módulo que esté. No se pregunta ni se
    // crea otro: se usa ese cliente y se le abre su cuenta aquí.
    const delTelefono = await clienteConTelefono(n.telefono);
    if (delTelefono) usarExistente = true;
    // ...y la cédula también: una cédula es de una sola persona (antes chocaba con "terceros_identificacion_key")
    const cedula = n.identificacion?.trim() || null;
    const deLaCedula =
      !delTelefono && cedula && /\d/.test(cedula)
        ? (
            await pool.query(
              `SELECT id, nombre, ${NOMBRE_NORMALIZADO} = ${normalizarSql("$2")} AS mismo_nombre FROM terceros
                WHERE identificacion = $1 OR regexp_replace(identificacion, '\\D', '', 'g') = regexp_replace($1, '\\D', '', 'g')
                ORDER BY activo DESC, id LIMIT 1`,
              [cedula, n.nombre.trim()]
            )
          ).rows[0]
        : null;
    // ...pero solo si es la misma persona: con otro nombre es un error de tipeo, no se mezcla con ese cliente
    if (deLaCedula && !deLaCedula.mismo_nombre)
      throw errorHttp(`La cédula ${cedula} ya está registrada a nombre de ${deLaCedula.nombre}. Revisá la cédula o dejala vacía.`, 409);
    if (deLaCedula) usarExistente = true;
    const repetido = delTelefono
      ? { rows: [delTelefono] }
      : deLaCedula
      ? { rows: [deLaCedula] }
      : await pool.query(`SELECT id FROM terceros WHERE ${NOMBRE_NORMALIZADO} = ${normalizarSql("$1")} AND activo ORDER BY id LIMIT 1`, [n.nombre.trim()]);
    if (repetido.rows[0] && usarExistente) {
      // es el mismo cliente (ya se preguntó en la pantalla). Se le completan el teléfono y la cédula si faltaban.
      terceroId = repetido.rows[0].id as number;
      // (la cédula solo se completa si no es de otro cliente; y si estaba eliminado, vuelve a estar activo)
      await pool.query(
        `UPDATE terceros SET telefono = COALESCE(NULLIF(telefono, ''), $1),
           identificacion = COALESCE(NULLIF(identificacion, ''), CASE WHEN EXISTS (SELECT 1 FROM terceros x WHERE x.identificacion = $2 AND x.id <> $3) THEN NULL ELSE $2 END),
           activo = true
         WHERE id = $3`,
        [
        n.telefono?.trim() || null,
        n.identificacion?.trim() || null,
        terceroId,
      ]);
    } else if (repetido.rows[0]) {
      throw errorHttp(`Ya existe "${n.nombre.trim()}" en el sistema: usá ese cliente en vez de crearlo de nuevo`, 409);
    } else {
      const r = await pool.query(`INSERT INTO terceros (nombre, identificacion, telefono, tipo) VALUES ($1, $2, $3, $4) RETURNING id`, [
        nombrePropio(n.nombre),
        n.identificacion?.trim() || null,
        n.telefono?.trim() || null,
        n.tipo,
      ]);
      terceroId = r.rows[0].id as number;
    }
  }

  // la cuenta de este módulo (el mismo cliente puede tener otras en los demás módulos)
  const existe = await pool.query(`SELECT id, activo, modulo FROM cuentas_corrientes WHERE tercero_id = $1 AND canal_id = $2 AND moneda_id = $3 AND modulo = $4`, [
    terceroId,
    canalId,
    input.monedaId,
    input.modulo ?? "CORRIENTE",
  ]);
  // Confirmaciones, cliente que ya existía: el cliente es uno solo aunque cambie de medio. Si ya tiene una cuenta de
  // Confirmaciones en esa moneda (con el medio que sea), el movimiento va a esa: el medio lo lleva cada movimiento.
  if ((input.modulo === "CAJA" || input.modulo === "POR_PAGAR") && usarExistente) {
    const suya = await pool.query(
      `SELECT id, activo FROM cuentas_corrientes WHERE tercero_id = $1 AND modulo = $4 AND moneda_id = $2 ORDER BY activo DESC, (canal_id = $3) DESC, id LIMIT 1`,
      [terceroId, input.monedaId, canalId, input.modulo]
    );
    if (suya.rows[0]) {
      if (!suya.rows[0].activo) await pool.query(`UPDATE cuentas_corrientes SET activo = true WHERE id = $1`, [suya.rows[0].id]);
      return obtenerCuentaCorriente(suya.rows[0].id);
    }
  }
  if (existe.rows[0] && usarExistente) {
    if (!existe.rows[0].activo) await pool.query(`UPDATE cuentas_corrientes SET activo = true WHERE id = $1`, [existe.rows[0].id]);
    return obtenerCuentaCorriente(existe.rows[0].id);
  }
  // Una cuenta eliminada vuelve a aparecer tal como estaba (sus movimientos nunca se borran)
  if (existe.rows[0] && !existe.rows[0].activo) {
    await pool.query(`UPDATE cuentas_corrientes SET activo = true WHERE id = $1`, [existe.rows[0].id]);
    return obtenerCuentaCorriente(existe.rows[0].id);
  }
  if (existe.rows[0]) {
    throw errorHttp(input.canalId ? "Ese tercero ya tiene una cuenta con ese canal y esa moneda" : "Ese tercero ya tiene una cuenta sin banco en esa moneda", 409);
  }

  const cuenta = await pool.query(
    `INSERT INTO cuentas_corrientes (tercero_id, canal_id, moneda_id, saldo_actual, modulo, moneda_cobro_id, tasa_cobro, referencia, grupo_cobro) VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8) RETURNING id`,
    [terceroId, canalId, input.monedaId, input.modulo ?? "CORRIENTE", cobro.monedaCobroId, cobro.tasaCobro, input.referencia?.trim() || null, input.grupoCobro?.trim() || null]
  );
  if (saldoInicial && !saldoInicial.isZero()) {
    await registrarMovimientoCuentaCorriente({
      cuentaId: cuenta.rows[0].id,
      terceroId,
      canalId,
      monedaId: input.monedaId,
      tipo: "AJUSTE",
      monto: saldoInicial.toFixed(4),
      descripcion: "Saldo pendiente inicial",
      usuarioId: input.usuarioId,
    });
  }
  return obtenerCuentaCorriente(cuenta.rows[0].id);
}

const SELECT_CUENTA = `
  SELECT cc.*, t.nombre AS tercero_nombre, t.tipo AS tercero_tipo, t.telefono AS tercero_telefono, t.identificacion AS tercero_identificacion, ch.nombre AS canal_nombre,
         m.codigo AS moneda_codigo, m.decimales AS moneda_decimales,
         mcob.codigo AS moneda_cobro_codigo, mcob.decimales AS moneda_cobro_decimales,
         -- lo de hoy: lo que le vendí (suma) y lo que me vendió o abonó (resta)
         (SELECT COALESCE(sum(mh.monto), 0) FROM movimientos_cuenta_corriente mh
           WHERE mh.cuenta_corriente_id = cc.id AND NOT mh.anulado AND mh.monto > 0
             AND (mh.fecha AT TIME ZONE 'America/Bogota')::date = (now() AT TIME ZONE 'America/Bogota')::date) AS vendido_hoy,
         (SELECT COALESCE(sum(mh.monto), 0) FROM movimientos_cuenta_corriente mh
           WHERE mh.cuenta_corriente_id = cc.id AND NOT mh.anulado AND mh.monto < 0
             AND (mh.fecha AT TIME ZONE 'America/Bogota')::date = (now() AT TIME ZONE 'America/Bogota')::date) AS abonado_hoy,
         (SELECT max(fecha) FROM movimientos_cuenta_corriente WHERE cuenta_corriente_id = cc.id) AS ultimo_movimiento
  FROM cuentas_corrientes cc
  JOIN terceros t ON t.id = cc.tercero_id
  JOIN canales_cuenta_corriente ch ON ch.id = cc.canal_id
  JOIN monedas m ON m.id = cc.moneda_id
  LEFT JOIN monedas mcob ON mcob.id = cc.moneda_cobro_id`;

/**
 * Cuánto vale en pesos cada moneda, según la última tasa usada en los movimientos de las cuentas en pesos.
 * La moneda de la tasa se saca de la referencia (Zelle, USDT, bss...) y, si no lo dice, de su tamaño.
 */
async function valoresDeMonedas(): Promise<Record<string, string>> {
  const r = await pool.query(
    `SELECT DISTINCT ON (clase) clase, tasa FROM (
       SELECT mc.id, mc.tasa,
         CASE WHEN mc.descripcion ~* 'euro' THEN 'EUR'
              WHEN mc.descripcion ~* 'usdt' THEN 'USDT'
              WHEN mc.descripcion ~* 'zelle|d[oó]lar' THEN 'USD'
              WHEN mc.descripcion ~* 'bss|bol[ií]var|pago m[oó]vil' THEN 'VES'
              WHEN mc.tasa >= 1000 THEN 'USD'
              WHEN mc.tasa >= 2 AND mc.tasa < 100 THEN 'VES' END AS clase
       FROM movimientos_cuenta_corriente mc
       JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
       JOIN monedas m ON m.id = cc.moneda_id
       WHERE m.codigo = 'COP' AND mc.tasa IS NOT NULL AND NOT mc.tasa_es_porcentaje AND NOT mc.anulado
     ) x WHERE clase IS NOT NULL ORDER BY clase, id DESC`
  );
  const valores: Record<string, string> = {};
  for (const f of r.rows) valores[f.clase] = new Decimal(f.tasa).toFixed();
  if (!valores.USDT && valores.USD) valores.USDT = valores.USD;
  return valores;
}

/** A cada cuenta que no es en pesos le agrega valor_moneda: cuántos pesos vale 1 de su moneda (la tasa de cobro si la tiene). */
async function conValorMoneda<T extends Record<string, any>>(cuentas: T[]): Promise<T[]> {
  if (!cuentas.some((c) => c.moneda_codigo !== "COP")) return cuentas.map((c) => ({ ...c, valor_moneda: null }));
  const valores = await valoresDeMonedas();
  return cuentas.map((c) => ({
    ...c,
    valor_moneda:
      c.moneda_codigo === "COP"
        ? null
        : c.moneda_cobro_codigo === "COP" && c.tasa_cobro
          ? new Decimal(c.tasa_cobro).toFixed()
          : (valores[c.moneda_codigo] ?? null),
  }));
}

export async function obtenerCuentaCorriente(id: number) {
  const r = await pool.query(`${SELECT_CUENTA} WHERE cc.id = $1`, [id]);
  if (!r.rows[0]) throw errorHttp("Cuenta corriente no encontrada", 404);
  return (await conValorMoneda([r.rows[0]]))[0];
}

/** Teléfono con código de país para WhatsApp: celular colombiano o venezolano sin él -> se le agrega. */
function telefonoConPais(telefono: string | null) {
  const d = (telefono ?? "").replace(/\D/g, "").replace(/^00/, "");
  if (d.length < 8) return null;
  if (d.length === 10 && d.startsWith("3")) return `57${d}`;
  if (d.length === 11 && d.startsWith("04")) return `58${d.slice(1)}`;
  return d;
}

/** Manda un mensaje al cliente de la cuenta por el WhatsApp conectado al sistema (ej. la confirmación de un abono). */
export async function avisarClientePorWhatsApp(id: number, texto: string, usuarioId: number, linea: Linea = 1) {
  const cuenta = await obtenerCuentaCorriente(id);
  const telefono = telefonoConPais(cuenta.tercero_telefono);
  if (!telefono) throw errorHttp("Este cliente no tiene un teléfono válido registrado", 400);
  // sale por la línea elegida (Bolívares, Pesos o Dólares): cada una tiene su propio chat con el cliente
  const jid = claveDeChat(linea, jidDeTelefono(telefono));
  await asegurarChat(jid, cuenta.tercero_nombre);
  await enviarMensaje({ jid, autor: "sistema", texto, usuarioId });
}

/** Eliminar una cuenta: deja de listarse. Los movimientos no se borran; si se vuelve a crear, reaparece como estaba. */
export async function eliminarCuentaCorriente(id: number) {
  const r = await pool.query(`UPDATE cuentas_corrientes SET activo = false WHERE id = $1 RETURNING id`, [id]);
  if (!r.rows[0]) throw errorHttp("Cuenta corriente no encontrada", 404);
}

// Lo que se muestra de un movimiento parecido para comparar los captures
const CAMPOS_PARECIDO = `t.nombre AS tercero_nombre, ch.nombre AS canal_nombre, mo.codigo AS moneda_codigo, u.nombre AS registrado_por`;

/**
 * Los movimientos con una referencia igual o parecida, en el medio indicado (la misma referencia puede estar en
 * Bancolombia y en Nequi). Se compara sin guiones, sin ceros a la izquierda y por partes: "0000084200" encuentra
 * "0000084200a", y "0000000712" encuentra lo que quedó guardado como "00712-281026-1907".
 * bloquea: es exacta y el medio no repite números. Bancolombia numera los comprobantes por cuenta: el mismo número puede
 * ser de otra transferencia, y por eso ahí se comparan los captures y decide quien registra.
 */
export async function buscarCapturasParecidas(numero: string, canalId?: number) {
  const limpio = numero.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (limpio.length < 4) return [];
  const r = await pool.query(
    `WITH base AS (
       SELECT mc.id, NULL::int AS transferencia_id, mc.fecha, mc.descripcion, mc.monto, mc.usuario_id,
              regexp_replace(split_part(mc.descripcion, ' · ', 2), ' \([0-9.,]+ [A-Z]{3,5} a [0-9.,]+\)$', '') AS referencia,
              mc.comprobante_key IS NOT NULL AS tiene_comprobante, cc.tercero_id, cc.moneda_id, COALESCE(mc.canal_id, cc.canal_id) AS canal_id
       FROM movimientos_cuenta_corriente mc
       JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
       -- el pago de una confirmación lleva la misma referencia: lo que se compara es la operación
       WHERE NOT mc.anulado AND mc.reverso_de_id IS NULL AND position(' · ' in mc.descripcion) > 0 AND mc.pago_parcial_de_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM movimientos_cuenta_corriente p WHERE p.pagado_movimiento_id = mc.id)
       UNION ALL
       SELECT mc.id, tr.id, mc.fecha, mc.descripcion, tr.resultado, mc.usuario_id, tr.referencia,
              tr.comprobante_key IS NOT NULL, cc.tercero_id, cc.moneda_id, COALESCE(mc.canal_id, cc.canal_id)
       FROM movimiento_transferencias tr
       JOIN movimientos_cuenta_corriente mc ON mc.id = tr.movimiento_id
       JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
       WHERE NOT mc.anulado AND mc.reverso_de_id IS NULL AND tr.referencia IS NOT NULL
     ), palabras AS (
       SELECT b.*, p AS palabra, lower(regexp_replace(p, '[^A-Za-z0-9]', '', 'g')) AS clave
       FROM base b, regexp_split_to_table(b.referencia, '[[:space:]/,;]+') AS p
       WHERE $2::int IS NULL OR b.canal_id = $2
     ), hallados AS (
       SELECT DISTINCT ON (w.id, COALESCE(w.transferencia_id, 0)) w.*, (w.clave = $1 OR ltrim(w.clave, '0') = ltrim($1, '0')) AS exacta
       FROM palabras w
       WHERE w.clave ~ '[0-9]' AND (
         w.clave = $1 OR ltrim(w.clave, '0') = ltrim($1, '0')
         OR (length($1) >= 6 AND position($1 in w.clave) > 0)
         OR (length(w.clave) >= 6 AND position(w.clave in $1) > 0)
         -- la referencia vieja de Bancolombia: últimos 5 del comprobante, fecha y hora
         OR ($1 ~ '^[0-9]+$' AND w.palabra ~ '^[0-9]{5}-[0-9]{6}' AND split_part(w.palabra, '-', 1) = right($1, 5))
       )
       ORDER BY w.id, COALESCE(w.transferencia_id, 0), (w.clave = $1) DESC
     )
     SELECT h.id, h.transferencia_id, h.fecha, h.descripcion, h.monto, h.referencia, h.tiene_comprobante, h.exacta,
            (h.exacta AND ch.nombre <> 'BANCOLOMBIA') AS bloquea, ${CAMPOS_PARECIDO}
     FROM hallados h
     JOIN terceros t ON t.id = h.tercero_id
     JOIN canales_cuenta_corriente ch ON ch.id = h.canal_id
     JOIN monedas mo ON mo.id = h.moneda_id
     LEFT JOIN usuarios u ON u.id = h.usuario_id
     ORDER BY h.exacta DESC, h.fecha DESC LIMIT 4`,
    [limpio, canalId ?? null]
  );
  return r.rows;
}

/**
 * Zelle no trae número de referencia: el mismo capture puede entrar dos veces con nombres distintos ("Nohely" y
 * "Nohely Mora"). Busca en Confirmaciones, en cualquier cliente, una operación de las últimas 24 horas por ese medio
 * y con el mismo monto. Dos envíos iguales también pasan: la pantalla avisa y quien registra decide.
 */
export async function buscarOperacionIgual(canalId: number, montos: string[], cuentaId?: number) {
  const r = await pool.query(
    `SELECT mc.id, NULL::int AS transferencia_id, mc.fecha, mc.descripcion, mc.monto, '' AS referencia, mc.comprobante_key IS NOT NULL AS tiene_comprobante,
            false AS exacta, false AS bloquea, ${CAMPOS_PARECIDO}
     FROM movimientos_cuenta_corriente mc
     JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
     JOIN canales_cuenta_corriente ch ON ch.id = COALESCE(mc.canal_id, cc.canal_id)
     JOIN terceros t ON t.id = cc.tercero_id
     JOIN monedas mo ON mo.id = cc.moneda_id
     LEFT JOIN usuarios u ON u.id = mc.usuario_id
     WHERE NOT mc.anulado AND mc.reverso_de_id IS NULL AND mc.monto > 0 AND cc.modulo = 'CAJA'
       AND COALESCE(mc.canal_id, cc.canal_id) = $1
       AND (mc.monto = ANY($2::numeric[]) OR mc.cantidad_base = ANY($2::numeric[]))
       AND mc.created_at > now() - interval '24 hours'
       AND ($3::int IS NULL OR cc.id <> $3)
     ORDER BY mc.id DESC LIMIT 1`,
    [canalId, montos, cuentaId ?? null]
  );
  return r.rows[0] ?? null;
}

/** Los últimos movimientos del cliente en un módulo, juntos, sin importar el medio ni la moneda. */
export async function ultimosMovimientosCliente(terceroId: number, modulo: ModuloCuenta = "CAJA") {
  const r = await pool.query(
    `SELECT mc.id, mc.cuenta_corriente_id AS cuenta_id, mc.fecha, mc.descripcion, mc.tipo, mc.monto, mo.codigo AS moneda_codigo
     FROM movimientos_cuenta_corriente mc
     JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
     JOIN monedas mo ON mo.id = cc.moneda_id
     WHERE cc.tercero_id = $1 AND cc.modulo = $2 AND NOT mc.anulado AND mc.reverso_de_id IS NULL
     ORDER BY mc.fecha DESC, mc.id DESC LIMIT 12`,
    [terceroId, modulo]
  );
  return r.rows;
}

/** Cambiar la cuenta (Zelle, Bancolombia…) que se le lleva al cliente. No toca el saldo ni los movimientos. */
export async function cambiarCanalCuenta(id: number, canalId: number) {
  try {
    const r = await pool.query(`UPDATE cuentas_corrientes SET canal_id = $1 WHERE id = $2 RETURNING id`, [canalId, id]);
    if (!r.rows[0]) throw errorHttp("Cuenta corriente no encontrada", 404);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw errorHttp("Este cliente ya tiene otra cuenta con esa cuenta y esa moneda aquí", 409);
    throw err;
  }
  return obtenerCuentaCorriente(id);
}

/**
 * La moneda en que se lleva la contabilidad del cliente: la cuenta pasa a esa moneda tal cual, sin convertir lo que
 * tiene anotado (para cuando lo anotado ya está en esa moneda, o la cuenta está vacía). Confirmaciones no: ahí hay una
 * cuenta por moneda.
 */
export async function cambiarMonedaCuenta(id: number, monedaId: number) {
  const cuenta = (await pool.query(`SELECT id, modulo FROM cuentas_corrientes WHERE id = $1`, [id])).rows[0];
  if (!cuenta) throw errorHttp("Cuenta corriente no encontrada", 404);
  if (cuenta.modulo === "CAJA") throw errorHttp("En Confirmaciones cada moneda va en su propia cuenta", 400);
  const moneda = (await pool.query(`SELECT id FROM monedas WHERE id = $1`, [monedaId])).rows[0];
  if (!moneda) throw errorHttp("Esa moneda no existe", 400);
  try {
    // la tasa de cobro era para pasar de esa otra moneda a la de antes: con otra moneda ya no sirve
    await pool.query(
      `UPDATE cuentas_corrientes SET moneda_id = $1,
         moneda_cobro_id = CASE WHEN moneda_cobro_id = $1 THEN NULL ELSE moneda_cobro_id END,
         tasa_cobro = CASE WHEN moneda_cobro_id = $1 THEN NULL ELSE tasa_cobro END
       WHERE id = $2`,
      [monedaId, id]
    );
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw errorHttp("Este cliente ya tiene una cuenta en esa moneda: unilas en una sola", 409);
    throw err;
  }
  return obtenerCuentaCorriente(id);
}

/**
 * Dos cuentas del mismo cliente en el mismo módulo quedan en una sola: los movimientos de la que se cierra pasan tal
 * cual (sin convertir) a la que queda, el total corrido se rehace en orden de carga y la otra queda vacía y cerrada.
 * Sus cierres de día quedan con ella, como historial.
 */
export async function unirCuentasCorrientes(origenId: number, destinoId: number) {
  if (origenId === destinoId) throw errorHttp("Elegí otra cuenta", 400);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cuentas = (await client.query(`SELECT * FROM cuentas_corrientes WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [[origenId, destinoId]])).rows;
    const origen = cuentas.find((c) => c.id === origenId);
    const destino = cuentas.find((c) => c.id === destinoId);
    if (!origen || !destino) throw errorHttp("Esa cuenta no existe", 404);
    if (origen.tercero_id !== destino.tercero_id) throw errorHttp("Solo se unen cuentas del mismo cliente", 400);
    if (origen.modulo !== destino.modulo) throw errorHttp("Solo se unen cuentas del mismo módulo", 400);
    if (origen.modulo === "CAJA") throw errorHttp("En Confirmaciones cada moneda va en su propia cuenta", 400);
    await client.query(`UPDATE movimientos_cuenta_corriente SET canal_id = COALESCE(canal_id, $1), cuenta_corriente_id = $2 WHERE cuenta_corriente_id = $3`, [origen.canal_id, destinoId, origenId]);
    const movs = (await client.query(`SELECT id, monto FROM movimientos_cuenta_corriente WHERE cuenta_corriente_id = $1 ORDER BY id`, [destinoId])).rows;
    let saldo = new Decimal(0);
    for (const m of movs) {
      const nuevo = saldo.plus(m.monto);
      await client.query(`UPDATE movimientos_cuenta_corriente SET saldo_anterior = $1, saldo_nuevo = $2 WHERE id = $3`, [saldo.toFixed(4), nuevo.toFixed(4), m.id]);
      saldo = nuevo;
    }
    const esperado = new Decimal(origen.saldo_actual).plus(destino.saldo_actual);
    if (!saldo.eq(esperado)) throw errorHttp(`Los movimientos suman ${saldo.toFixed(2)} y las dos cuentas ${esperado.toFixed(2)}: no se unió nada, avisale al administrador`, 409);
    await client.query(`UPDATE cuentas_corrientes SET saldo_actual = $1, activo = true WHERE id = $2`, [saldo.toFixed(4), destinoId]);
    await client.query(`UPDATE cuentas_corrientes SET saldo_actual = 0, activo = false WHERE id = $1`, [origenId]);
    await client.query("COMMIT");
    return { cuenta: await obtenerCuentaCorriente(destinoId), movimientos: movs.length };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/** Pasar una cuenta a Cuentas por Cobrar (sale de la lista de Cuentas Corrientes) o devolverla. No toca saldo ni movimientos. */
export async function cambiarModuloCuentaCorriente(id: number, modulo: ModuloCuenta) {
  const r = await pool.query(`UPDATE cuentas_corrientes SET modulo = $1 WHERE id = $2 RETURNING id`, [modulo, id]);
  if (!r.rows[0]) throw errorHttp("Cuenta corriente no encontrada", 404);
  return obtenerCuentaCorriente(id);
}

/** Cuentas por Cobrar: cambiar de grupo a un cliente ("Cerveloza", "Zelle", "Préstamos"...). */
export async function cambiarGrupoCobro(id: number, grupo: string | null) {
  const r = await pool.query(`UPDATE cuentas_corrientes SET grupo_cobro = $1 WHERE id = $2 AND modulo IN ('POR_COBRAR', 'POR_PAGAR') RETURNING id`, [grupo?.trim() || null, id]);
  if (!r.rows[0]) throw errorHttp("Cuenta por cobrar no encontrada", 404);
  return obtenerCuentaCorriente(id);
}

// ¿Este movimiento tiene lo buscado? En la referencia (número de transferencia, quién envió), en la cuenta a la que
// se pagó o en el desglose de sus transferencias. (Por nombre del cliente ya busca la lista.)
const COINCIDE_MOVIMIENTO = (a: string, p: string) =>
  `((position(' · ' in ${a}.descripcion) > 0 AND split_part(${a}.descripcion, ' · ', 2) ILIKE ${p}) OR ${a}.cuenta_destino ILIKE ${p}` +
  ` OR EXISTS (SELECT 1 FROM movimiento_transferencias tr WHERE tr.movimiento_id = ${a}.id AND (tr.referencia ILIKE ${p} OR tr.remitente ILIKE ${p})))`;

/** Tope de cuentas que devuelve una búsqueda en Confirmaciones: con más que eso hay que escribir algo más. */
export const TOPE_BUSQUEDA_CAJAS = 120;

export async function listarCuentasCorrientes(filtros: {
  terceroId?: number;
  // una sola cuenta (la que está abierta), sin traer la lista entera
  cuentaId?: number;
  canalId?: number;
  buscar?: string;
  // true: busca solo en los datos del cliente (nombre, teléfono, cédula), no en las referencias de sus movimientos.
  // Trae también sus cuentas eliminadas: el cliente sigue existiendo y se le vuelven a abrir.
  soloCliente?: boolean;
  // true: busca solo en las transferencias de los movimientos (referencia, MTCN, quién envió), no en el cliente
  soloTransferencia?: boolean;
  tipoTercero?: string;
  // corrientes: las que se llevan en Cuentas Corrientes. cobrar: las pasadas a Cuentas por Cobrar + toda cuenta con saldo (me deben o yo debo)
  vista?: "corrientes" | "cobrar" | "pagar" | "cajas";
}) {
  // En Cuentas Corrientes el buscador de la lista es solo por el cliente; en los movimientos se busca dentro de su hoja
  const soloDatosCliente = !filtros.soloTransferencia && (filtros.soloCliente || filtros.vista === "corrientes");
  const cond: string[] = [filtros.soloCliente ? "t.activo" : "cc.activo"]; // las eliminadas no se listan
  if (filtros.vista === "corrientes") cond.push(`cc.modulo = 'CORRIENTE'`);
  if (filtros.vista === "cajas") cond.push(`cc.modulo = 'CAJA'`);
  // Cuentas por Cobrar lleva solo sus propios clientes (ya no se alimenta de las cuentas corrientes con saldo)
  if (filtros.vista === "cobrar") cond.push(`cc.modulo = 'POR_COBRAR'`);
  // Cuentas por Pagar: lo que se le debe a cada cliente, hasta que se le envía a taquilla
  if (filtros.vista === "pagar") cond.push(`cc.modulo = 'POR_PAGAR'`);
  const valores: unknown[] = [];
  if (filtros.terceroId) {
    valores.push(filtros.terceroId);
    cond.push(`cc.tercero_id = $${valores.length}`);
  }
  if (filtros.cuentaId) {
    valores.push(filtros.cuentaId);
    cond.push(`cc.id = $${valores.length}`);
  }
  if (filtros.canalId) {
    valores.push(filtros.canalId);
    cond.push(`cc.canal_id = $${valores.length}`);
  }
  // Los que se llaman así van primero (y son los que quedan si la búsqueda trae demasiados)
  let ordenBusqueda = "";
  if (filtros.tipoTercero) {
    valores.push(filtros.tipoTercero);
    cond.push(`t.tipo::text = $${valores.length}`);
  }
  if (filtros.buscar?.trim()) {
    // Por nombre, por cédula o por teléfono (comparando solo los dígitos, sin espacios ni +)
    const texto = filtros.buscar.trim();
    valores.push(`%${texto}%`);
    // ...o por referencia: la del cliente, o la anotada en alguno de sus movimientos (número de transferencia, MTCN, quién envió)
    const porReferencia =
      texto.length >= 3 && !soloDatosCliente
        ? // Las cuentas con un movimiento que coincide se buscan UNA vez (no una consulta por cada cuenta, que con miles
          // de clientes dejaba la búsqueda pegada): se recorren los movimientos y las transferencias una sola vez.
          ` OR cc.referencia ILIKE $${valores.length} OR cc.id = ANY(ARRAY(
              SELECT mr.cuenta_corriente_id FROM movimientos_cuenta_corriente mr
               WHERE NOT mr.anulado AND ((position(' · ' in mr.descripcion) > 0 AND split_part(mr.descripcion, ' · ', 2) ILIKE $${valores.length}) OR mr.cuenta_destino ILIKE $${valores.length})
              UNION
              SELECT mr.cuenta_corriente_id FROM movimiento_transferencias tr JOIN movimientos_cuenta_corriente mr ON mr.id = tr.movimiento_id
               WHERE NOT mr.anulado AND (tr.referencia ILIKE $${valores.length} OR tr.remitente ILIKE $${valores.length})))`
        : "";
    ordenBusqueda = `(t.nombre ILIKE $${valores.length} OR ${normalizarSql("t.nombre")} LIKE ${normalizarSql(`$${valores.length}`)}) DESC, `;
    // el nombre sin importar tildes: "Hernandez" encuentra a "Hernández"
    const porTexto = `(t.nombre ILIKE $${valores.length} OR ${normalizarSql("t.nombre")} LIKE ${normalizarSql(`$${valores.length}`)} OR t.identificacion ILIKE $${valores.length}${porReferencia})`;
    const digitos = texto.replace(/\D/g, "");
    if (filtros.soloTransferencia) {
      // " OR cc.referencia ..." sin el OR inicial: solo lo que está en los movimientos
      cond.push(porReferencia ? `(${porReferencia.replace(/^ OR /, "")})` : "false");
    } else if (digitos.length >= 3) {
      valores.push(`%${digitos}%`);
      // el número escrito a la colombiana o venezolana (0424…) contra el guardado con país (+58 424…)
      valores.push(`%${digitos.length > 10 ? digitos.slice(-10) : digitos.replace(/^0+/, "") || digitos}%`);
      cond.push(`(${porTexto} OR regexp_replace(COALESCE(t.telefono, ''), '\\D', '', 'g') LIKE $${valores.length} OR regexp_replace(COALESCE(t.identificacion, ''), '\\D', '', 'g') LIKE $${valores.length - 1})`);
    } else {
      cond.push(porTexto);
    }
  }
  // En Confirmaciones hay miles de clientes: una búsqueda corta ("a") no trae todos, solo los primeros
  const tope = filtros.vista === "cajas" && filtros.buscar?.trim() && !filtros.terceroId && !filtros.cuentaId ? ` LIMIT ${TOPE_BUSQUEDA_CAJAS}` : "";
  const r = await pool.query(`${SELECT_CUENTA} ${cond.length ? `WHERE ${cond.join(" AND ")}` : ""} ORDER BY ${ordenBusqueda}t.nombre, ch.nombre${tope}`, valores);
  // Si se buscó algo, a cada cuenta se le dice en qué movimiento apareció (para no confundir dos clientes con la misma referencia)
  const buscado = filtros.buscar?.trim() ?? "";
  let filas = r.rows;
  if (buscado.length >= 3 && filas.length && !soloDatosCliente) {
    const m = await pool.query(
      `SELECT DISTINCT ON (mv.cuenta_corriente_id) mv.cuenta_corriente_id, mv.id, mv.descripcion, mv.fecha, mv.monto,
              count(*) OVER (PARTITION BY mv.cuenta_corriente_id) AS cuantos
       FROM movimientos_cuenta_corriente mv
       WHERE NOT mv.anulado AND ${COINCIDE_MOVIMIENTO("mv", "$1")} AND mv.cuenta_corriente_id = ANY($2::int[])
       ORDER BY mv.cuenta_corriente_id, mv.id DESC`,
      [`%${buscado}%`, filas.map((f) => f.id)]
    );
    // el movimiento donde está (el más reciente) y cuántos más coinciden: la pantalla lleva directo a ese día y lo resalta
    const porCuenta = new Map(m.rows.map((x) => [x.cuenta_corriente_id, { id: x.id, descripcion: x.descripcion, fecha: x.fecha, monto: x.monto, cuantos: Number(x.cuantos) }]));
    filas = filas.map((f) => ({ ...f, movimiento_coincide: porCuenta.get(f.id) ?? null }));
  }
  return conValorMoneda(filas);
}

export async function crearCanal(nombre: string) {
  // Mismo formato que los canales existentes (ZELLE, WESTERN_UNION...)
  const limpio = nombre.trim().toUpperCase().replace(/\s+/g, "_");
  if (!limpio) throw errorHttp("Escribí el nombre del canal", 400);
  const r = await pool.query(
    `INSERT INTO canales_cuenta_corriente (nombre) VALUES ($1)
     ON CONFLICT (nombre) DO UPDATE SET activo = true RETURNING *`,
    [limpio]
  );
  return r.rows[0];
}

/** Cambiar el nombre de un canal o quitarlo de la lista (se desactiva: las cuentas que lo usan lo conservan). */
export async function actualizarCanal(id: number, cambios: { nombre?: string; activo?: boolean }) {
  const actual = await pool.query(`SELECT nombre FROM canales_cuenta_corriente WHERE id = $1`, [id]);
  if (!actual.rows[0]) throw errorHttp("Canal no encontrado", 404);
  if (actual.rows[0].nombre === CANAL_SIN_BANCO) throw errorHttp("Esa opción es del sistema: no se puede cambiar", 409);
  const limpio = cambios.nombre?.trim().toUpperCase().replace(/\s+/g, "_");
  if (cambios.nombre !== undefined && !limpio) throw errorHttp("Escribí el nombre del canal", 400);
  if (limpio) {
    const repetido = await pool.query(`SELECT id FROM canales_cuenta_corriente WHERE nombre = $1 AND id <> $2`, [limpio, id]);
    if (repetido.rows[0]) throw errorHttp("Ya hay otra opción con ese nombre", 409);
  }
  const r = await pool.query(
    `UPDATE canales_cuenta_corriente SET nombre = COALESCE($2, nombre), activo = COALESCE($3, activo) WHERE id = $1 RETURNING *`,
    [id, limpio ?? null, cambios.activo ?? null]
  );
  return r.rows[0];
}

/**
 * La hoja del Excel: saldo pendiente con el que arranca el período, cada movimiento con
 * su TOTAL corrido, y las sumas. El orden es por día y, dentro del día, el orden en que se cargaron: lo que se
 * anota hoy con fecha de ayer queda al final de ayer, no metido en el medio por la hora.
 */
export async function obtenerEstadoCuenta(id: number, filtros: { desde?: string; hasta?: string }) {
  const cuenta = await obtenerCuentaCorriente(id);
  const dia = `(fecha AT TIME ZONE '${ZONA}')::date`;
  const r = await pool.query(
    `WITH corridos AS (
       SELECT mc.*, sum(mc.monto) OVER (ORDER BY ${dia.replace("fecha", "mc.fecha")}, mc.id) AS total
       FROM movimientos_cuenta_corriente mc WHERE mc.cuenta_corriente_id = $1
     )
     SELECT c.id, c.fecha, c.descripcion, c.tipo, c.cantidad_base, c.tasa, c.tasa_es_porcentaje, c.comision_descontada, c.comision_incluida, c.estado_confirmacion, (c.comprobante_key IS NOT NULL) AS tiene_comprobante, c.pagado_en, c.cuenta_destino, c.monto, c.total, c.anulado, c.reverso_de_id,
            c.movimiento_caja_id, c.created_at, c.editado_en, ue.nombre AS editado_por_nombre, u.nombre AS usuario_nombre,
            (SELECT e.antes FROM movimientos_cc_ediciones e WHERE e.movimiento_id = c.id ORDER BY e.id LIMIT 1) AS editado_original,
            (SELECT count(*)::int FROM movimientos_cc_ediciones e WHERE e.movimiento_id = c.id) AS ediciones,
            (SELECT json_agg(json_build_object('id', t.id, 'orden', t.orden, 'referencia', t.referencia, 'remitente', t.remitente, 'cantidad', t.cantidad, 'formula', t.formula,
                                               'valor', t.valor, 'resultado', t.resultado, 'tiene_comprobante', t.comprobante_key IS NOT NULL) ORDER BY t.orden)
             FROM movimiento_transferencias t WHERE t.movimiento_id = c.id) AS transferencias,
            c.pagado_medio, cp.nombre AS pagado_caja_nombre, cp.tipo AS pagado_caja_tipo, mb.codigo AS moneda_base_codigo, cat.nombre AS categoria_nombre
     FROM corridos c
     JOIN usuarios u ON u.id = c.usuario_id
     LEFT JOIN usuarios ue ON ue.id = c.editado_por
     LEFT JOIN cajas cp ON cp.id = c.pagado_caja_id
     LEFT JOIN monedas mb ON mb.id = c.moneda_base_id
     LEFT JOIN categorias_movimiento cat ON cat.id = c.categoria_id
     WHERE ($2::date IS NULL OR ${dia.replace("fecha", "c.fecha")} >= $2::date)
       AND ($3::date IS NULL OR ${dia.replace("fecha", "c.fecha")} <= $3::date)
     ORDER BY ${dia.replace("fecha", "c.fecha")}, c.id`,
    [id, filtros.desde ?? null, filtros.hasta ?? null]
  );
  const anterior = await pool.query(
    `SELECT COALESCE(sum(monto), 0) AS saldo FROM movimientos_cuenta_corriente
     WHERE cuenta_corriente_id = $1 AND $2::date IS NOT NULL AND ${dia} < $2::date`,
    [id, filtros.desde ?? null]
  );
  const saldoAnterior = new Decimal(anterior.rows[0].saldo);
  let sumas = new Decimal(0);
  let abonos = new Decimal(0);
  // lo que el cliente envió en el período: la cantidad de cada compra, antes de tasa o comisión
  let enviado = new Decimal(0);
  for (const m of r.rows) {
    if (m.anulado) continue; // un movimiento y su reverso se cancelan: no ensucian las sumas
    const monto = new Decimal(m.monto);
    if (monto.isPositive() && m.cantidad_base != null) enviado = enviado.plus(new Decimal(m.cantidad_base).abs());
    if (monto.isPositive()) sumas = sumas.plus(monto);
    else abonos = abonos.plus(monto);
  }
  const saldoFinal = r.rows.length ? new Decimal(r.rows[r.rows.length - 1].total) : saldoAnterior;
  // Si se está viendo un solo día: con qué saldo se cerró (si ya se cerró)
  const cierre =
    filtros.desde && filtros.desde === filtros.hasta
      ? (
          await pool.query(
            `SELECT c.saldo_final, c.created_at, u.nombre AS usuario_nombre
             FROM cierres_cuenta_corriente c JOIN usuarios u ON u.id = c.usuario_id
             WHERE c.cuenta_corriente_id = $1 AND c.dia = $2::date`,
            [id, filtros.desde]
          )
        ).rows[0] ?? null
      : null;
  // ...y todos los cierres que se hicieron ese día, en orden (puede haber varios: uno al mediodía, otro a la tarde)
  const cierres =
    filtros.desde && filtros.desde === filtros.hasta
      ? (
          await pool.query(
            `SELECT c.id, c.saldo_final, c.created_at, u.nombre AS usuario_nombre
             FROM cierres_cuenta_corriente_tramos c JOIN usuarios u ON u.id = c.usuario_id
             WHERE c.cuenta_corriente_id = $1 AND c.dia = $2::date ORDER BY c.created_at, c.id`,
            [id, filtros.desde]
          )
        ).rows
      : [];
  // Lo enviado por el cliente en toda la historia de la cuenta, y cuánto de eso todavía no se le pagó
  const envios = await pool.query(
    `SELECT COALESCE(sum(abs(cantidad_base)), 0) AS total,
            COALESCE(sum(abs(cantidad_base)) FILTER (WHERE pagado_en IS NULL), 0) AS por_pagar
     FROM movimientos_cuenta_corriente
     WHERE cuenta_corriente_id = $1 AND NOT anulado AND reverso_de_id IS NULL AND monto > 0 AND cantidad_base IS NOT NULL`,
    [id]
  );
  // En Confirmaciones: todo lo que el cliente tiene por retirar en taquilla (de cualquier día), para avisarle junto
  const porPagar =
    cuenta.modulo === "CAJA"
      ? (
          await pool.query(
            `SELECT id, fecha, descripcion, (monto - pagado_parcial)::text AS monto, estado_confirmacion
             FROM movimientos_cuenta_corriente
             WHERE cuenta_corriente_id = $1 AND NOT anulado AND reverso_de_id IS NULL AND monto > 0 AND pagado_en IS NULL
             ORDER BY fecha, id`,
            [id]
          )
        ).rows
      : [];
  return {
    cuenta,
    cierre,
    cierres,
    porPagar,
    enviado: enviado.toFixed(4),
    enviadoTotal: new Decimal(envios.rows[0].total).toFixed(4),
    enviadoPorPagar: new Decimal(envios.rows[0].por_pagar).toFixed(4),
    saldoAnterior: saldoAnterior.toFixed(4),
    movimientos: r.rows,
    sumas: sumas.toFixed(4),
    abonos: abonos.toFixed(4),
    saldoFinal: saldoFinal.toFixed(4),
  };
}

/** Cierre diario: deja anotado con qué saldo se cerró el día. Volver a cerrar el mismo día lo actualiza. */
export async function cerrarDiaCuentaCorriente(id: number, dia: string, usuarioId: number) {
  const { saldoFinal } = await obtenerEstadoCuenta(id, { desde: dia, hasta: dia });
  await pool.query(
    `INSERT INTO cierres_cuenta_corriente (cuenta_corriente_id, dia, saldo_final, usuario_id) VALUES ($1, $2::date, $3, $4)
     ON CONFLICT (cuenta_corriente_id, dia) DO UPDATE SET saldo_final = EXCLUDED.saldo_final, usuario_id = EXCLUDED.usuario_id, created_at = now()`,
    [id, dia, saldoFinal, usuarioId]
  );
  // cada cierre queda anotado aparte: el reporte de un cierre lleva solo lo que entró desde el anterior
  await pool.query(`INSERT INTO cierres_cuenta_corriente_tramos (cuenta_corriente_id, dia, saldo_final, usuario_id) VALUES ($1, $2::date, $3, $4)`, [id, dia, saldoFinal, usuarioId]);
  return obtenerEstadoCuenta(id, { desde: dia, hasta: dia });
}

/**
 * La misma hoja, en un .xlsx para mandarle al cliente: FECHA · REFERENCIA · CANTIDAD · TASA · MONTO · TOTAL.
 * Los negativos (lo que yo le debo) salen en rojo y con signo, como en el Excel de siempre.
 */
export async function generarExcelEstadoCuenta(id: number, filtros: { desde?: string; hasta?: string }) {
  const { cuenta, saldoAnterior, movimientos, sumas, abonos, saldoFinal } = await obtenerEstadoCuenta(id, filtros);
  const fechaCorta = (f: string | Date) => new Date(f).toLocaleDateString("es-CO", { timeZone: ZONA, day: "2-digit", month: "2-digit", year: "numeric" });
  const periodo = filtros.desde || filtros.hasta ? `Del ${filtros.desde ?? "inicio"} al ${filtros.hasta ?? "hoy"}` : "Todos los movimientos";
  const final = new Decimal(saldoFinal);
  const lectura = final.isZero() ? "Cuenta al día" : final.isNegative() ? "Saldo a favor del cliente (se le debe)" : "Saldo pendiente por pagar";

  const filas: (string | number | null)[][] = [
    [`Estado de cuenta — ${cuenta.tercero_nombre}`],
    [`Moneda: ${cuenta.moneda_codigo}`, null, periodo],
    [],
    ["FECHA", "REFERENCIA", "CANTIDAD", "TASA", "MONTO", "TOTAL"],
  ];
  const encabezado = filas.length - 1;
  if (filtros.desde) filas.push([null, "Saldo pendiente anterior", null, null, null, Number(saldoAnterior)]);
  const porcentajes: number[] = []; // filas cuya tasa es una comisión en %
  for (const m of movimientos) {
    if (m.tasa_es_porcentaje && !m.comision_descontada) porcentajes.push(filas.length);
    filas.push([
      fechaCorta(m.fecha),
      `${m.descripcion ?? m.tipo}${m.cuenta_destino ? ` → ${m.cuenta_destino}` : ""}${m.anulado && !m.reverso_de_id ? " (anulado)" : ""}`,
      m.cantidad_base != null ? Number(m.cantidad_base) : null,
      // comisión descontada: se guarda el factor (0.96) y se muestra como -4%
      // (si el % ya venía sumado en lo enviado, el factor es 1/1,06 y se muestra como +6%)
      m.comision_descontada && m.tasa != null
        ? m.comision_incluida
          ? `+${new Decimal(1).div(m.tasa).minus(1).times(100).toDecimalPlaces(3).toFixed()}%`
          : new Decimal(m.tasa).eq(1)
            ? "sin comisión" // familiar o amigo
            : `-${new Decimal(1).minus(m.tasa).times(100).toFixed()}%`
        : m.tasa != null
          ? Number(m.tasa)
          : null,
      Number(m.monto),
      Number(m.total),
    ]);
  }
  filas.push([]);
  filas.push([null, "Sumas del período", null, null, Number(sumas)]);
  filas.push([null, "Abonos del período", null, null, Number(abonos)]);
  filas.push([null, "SALDO PENDIENTE", null, null, null, Number(saldoFinal)]);
  filas.push([null, lectura]);
  if (cuenta.moneda_cobro_codigo && cuenta.tasa_cobro && !final.isZero()) {
    const equivalente = final.abs().times(cuenta.tasa_cobro).toDecimalPlaces(Number(cuenta.moneda_cobro_decimales), Decimal.ROUND_HALF_UP);
    filas.push([null, `Equivale a ${equivalente.toNumber().toLocaleString("es-CO")} ${cuenta.moneda_cobro_codigo} (tasa ${new Decimal(cuenta.tasa_cobro).toNumber().toLocaleString("es-CO")})`]);
  }

  const hoja = XLSX.utils.aoa_to_sheet(filas);
  const dinero = "#,##0.##;[Red]-#,##0.##";
  for (let f = encabezado + 1; f < filas.length; f++) {
    for (const c of [2, 4, 5]) {
      const celda = hoja[XLSX.utils.encode_cell({ r: f, c })];
      if (celda?.t === "n") celda.z = dinero;
    }
    const tasa = hoja[XLSX.utils.encode_cell({ r: f, c: 3 })];
    if (tasa?.t === "n") tasa.z = porcentajes.includes(f) ? "0.##%" : "#,##0.########";
  }
  hoja["!cols"] = [{ wch: 12 }, { wch: 38 }, { wch: 16 }, { wch: 10 }, { wch: 18 }, { wch: 18 }];
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, hoja, "Estado de cuenta");
  return XLSX.write(libro, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/**
 * Las últimas tasas y porcentajes de comisión usados, para volver a aplicarlos sin escribirlos.
 * Primero las de esta cuenta, después las del resto; la más reciente adelante.
 */
/**
 * Lo que ya se escribió en los movimientos de un módulo (de todos los clientes), para sugerirlo al escribir: las
 * referencias ("Venta de Zelle", "Abono efectivo") y las descripciones ("Bancolombia", "Zelle", nombres). Las más
 * usadas primero. Las descripciones que son solo números (referencias de transferencias) no se sugieren.
 */
export async function textosUsados(modulo: string) {
  const r = await pool.query(
    `WITH d AS (
       SELECT regexp_replace(trim(split_part(m.descripcion, ' · ', 1)), ' \\([\\d.,]+ [A-Z]{3,5} a [\\d.,]+\\)$', '') AS ref,
              regexp_replace(trim(split_part(m.descripcion, ' · ', 2)), ' \\([\\d.,]+ [A-Z]{3,5} a [\\d.,]+\\)$', '') AS des,
              m.created_at
       FROM movimientos_cuenta_corriente m JOIN cuentas_corrientes cc ON cc.id = m.cuenta_corriente_id
       WHERE cc.modulo = $1 AND m.reverso_de_id IS NULL AND m.descripcion IS NOT NULL AND m.descripcion !~ '^Reverso de'
         AND m.created_at > now() - interval '180 days'
     )
     SELECT 'ref' AS tipo, min(ref) AS texto, count(*) AS n, max(created_at) AS ultimo FROM d WHERE length(ref) BETWEEN 2 AND 60 GROUP BY lower(ref)
     UNION ALL
     SELECT 'des', min(des), count(*), max(created_at) FROM d WHERE length(des) BETWEEN 2 AND 60 AND des ~ '[A-Za-zÁÉÍÓÚáéíóúÑñ]' GROUP BY lower(des)
     ORDER BY n DESC, ultimo DESC`,
    [modulo]
  );
  const de = (t: string, limite: number) => r.rows.filter((x) => x.tipo === t).slice(0, limite).map((x) => x.texto as string);
  return { referencias: de("ref", 60), descripciones: de("des", 120) };
}

export async function obtenerTasasRecientes(cuentaId: number) {
  const r = await pool.query(
    `SELECT mc.tasa, mc.tasa_es_porcentaje, max(mc.id) AS ultimo, bool_or(mc.cuenta_corriente_id = $1) AS de_esta
     FROM movimientos_cuenta_corriente mc
     WHERE mc.tasa IS NOT NULL AND NOT mc.anulado AND NOT mc.comision_descontada
       AND mc.id > (SELECT COALESCE(max(id), 0) - 3000 FROM movimientos_cuenta_corriente)
     GROUP BY mc.tasa, mc.tasa_es_porcentaje
     ORDER BY de_esta DESC, ultimo DESC`,
    [cuentaId]
  );
  const tasas = r.rows.filter((f) => !f.tasa_es_porcentaje).slice(0, 5).map((f) => new Decimal(f.tasa).toFixed());
  // La comisión se guarda como fracción (0.03): se devuelve como se escribe (3)
  const porcentajes = r.rows.filter((f) => f.tasa_es_porcentaje).slice(0, 5).map((f) => new Decimal(f.tasa).times(100).toFixed());
  // La tasa que queda puesta en el formulario: la fijada en la cuenta o, si no hay, la última usada en ella
  const cuenta = await pool.query(`SELECT tasa_habitual FROM cuentas_corrientes WHERE id = $1`, [cuentaId]);
  const ultimaDeEsta = r.rows.find((f) => f.de_esta && !f.tasa_es_porcentaje);
  const fijada = cuenta.rows[0]?.tasa_habitual ?? ultimaDeEsta?.tasa ?? null;
  // La referencia que más se usa con esta persona (sin el nombre de quien envió ni el detalle del cobro)
  const ref = await pool.query(
    `SELECT regexp_replace(split_part(descripcion, ' · ', 1), ' \\([0-9.,]+ [A-Z]{3,5} a [0-9.,]+\\)$', '') AS referencia, count(*) AS veces, max(id) AS ultimo
     FROM (SELECT id, descripcion FROM movimientos_cuenta_corriente
           WHERE cuenta_corriente_id = $1 AND NOT anulado AND descripcion IS NOT NULL
             AND descripcion NOT LIKE 'Reverso de%' AND descripcion <> 'Saldo pendiente inicial'
           ORDER BY id DESC LIMIT 300) recientes
     GROUP BY 1 ORDER BY veces DESC, ultimo DESC LIMIT 1`,
    [cuentaId]
  );
  // La última tasa usada con cada referencia (de cualquier cliente), separando lo que suma de lo que resta y la moneda de
  // la cuenta: al tocar «Bolívares», «Zelle», «USDT»… vuelve la de la última vez
  const porReferencia = await pool.query(
    `SELECT DISTINCT ON (lower(referencia), resta, moneda) referencia, resta, moneda, tasa, id FROM (
       SELECT regexp_replace(trim(split_part(m.descripcion, ' · ', 1)), ' \\([0-9.,]+ [A-Z]{3,5} a [0-9.,]+\\)$', '') AS referencia,
              m.monto < 0 AS resta, mo.codigo AS moneda, m.tasa, m.id
       FROM movimientos_cuenta_corriente m
       JOIN cuentas_corrientes cc ON cc.id = m.cuenta_corriente_id
       JOIN monedas mo ON mo.id = cc.moneda_id
       WHERE m.tasa IS NOT NULL AND NOT m.anulado AND m.reverso_de_id IS NULL AND NOT m.tasa_es_porcentaje
         AND NOT m.comision_descontada AND m.descripcion IS NOT NULL
         AND m.id > (SELECT COALESCE(max(id), 0) - 3000 FROM movimientos_cuenta_corriente)
     ) x
     ORDER BY lower(referencia), resta, moneda, id DESC`
  );
  const ultimas = porReferencia.rows
    .sort((a, b) => Number(b.id) - Number(a.id))
    .map((f) => ({ referencia: f.referencia as string, resta: f.resta as boolean, moneda: f.moneda as string, tasa: new Decimal(f.tasa).toFixed() }));
  return {
    ultimas,
    tasas,
    porcentajes,
    tasaHabitual: fijada != null ? new Decimal(fijada).toFixed() : null,
    referenciaFrecuente: (ref.rows[0]?.referencia as string | undefined) ?? null,
  };
}

/** Fijar la tasa que queda puesta en el formulario de esta cuenta. */
export async function guardarTasaHabitual(id: number, tasa: string) {
  const valor = aDecimal(tasa, "La tasa");
  if (valor.lte(0)) throw errorHttp("La tasa debe ser mayor a cero", 400);
  const r = await pool.query(`UPDATE cuentas_corrientes SET tasa_habitual = $1 WHERE id = $2 RETURNING id`, [valor.toFixed(8), id]);
  if (!r.rows[0]) throw errorHttp("Cuenta corriente no encontrada", 404);
  return { tasaHabitual: valor.toFixed() };
}

/** Guarda la imagen del comprobante con el movimiento (se ve después en la hoja del cliente y en Taquilla). */
export async function guardarComprobanteMovimiento(movimientoId: number, imagen: Buffer, mime: string) {
  const existe = await pool.query(`SELECT id FROM movimientos_cuenta_corriente WHERE id = $1`, [movimientoId]);
  if (!existe.rows[0]) throw errorHttp("Movimiento no encontrado", 404);
  const key = await subirArchivo("comprobantes-movimientos", `mov-${movimientoId}-${Date.now()}`, imagen, mime);
  await pool.query(`UPDATE movimientos_cuenta_corriente SET comprobante_key = $1, comprobante_mime = $2 WHERE id = $3`, [key, mime, movimientoId]);
  return { ok: true };
}

/** La captura de una de las transferencias con que se armó una confirmación. */
export async function guardarComprobanteTransferencia(transferenciaId: number, imagen: Buffer, mime: string) {
  const existe = await pool.query(`SELECT id, movimiento_id FROM movimiento_transferencias WHERE id = $1`, [transferenciaId]);
  if (!existe.rows[0]) throw errorHttp("Transferencia no encontrada", 404);
  const key = await subirArchivo("comprobantes-movimientos", `mov-${existe.rows[0].movimiento_id}-tr-${transferenciaId}-${Date.now()}`, imagen, mime);
  await pool.query(`UPDATE movimiento_transferencias SET comprobante_key = $1, comprobante_mime = $2 WHERE id = $3`, [key, mime, transferenciaId]);
  return { ok: true };
}

export async function urlComprobanteTransferencia(transferenciaId: number) {
  const r = await pool.query(`SELECT comprobante_key, comprobante_mime FROM movimiento_transferencias WHERE id = $1`, [transferenciaId]);
  if (!r.rows[0]?.comprobante_key) throw errorHttp("Esa transferencia no tiene captura", 404);
  return { url: generarUrlTemporal(r.rows[0].comprobante_key, r.rows[0].comprobante_mime, 600) };
}

/** Enlace temporal (unos minutos) para ver la imagen del comprobante de un movimiento. */
export async function urlComprobanteMovimiento(movimientoId: number) {
  const r = await pool.query(`SELECT comprobante_key, comprobante_mime FROM movimientos_cuenta_corriente WHERE id = $1`, [movimientoId]);
  if (!r.rows[0]?.comprobante_key) throw errorHttp("Ese movimiento no tiene imagen de comprobante", 404);
  return { url: generarUrlTemporal(r.rows[0].comprobante_key, r.rows[0].comprobante_mime, 600) };
}

/** Western (u otro medio que tarda) ya verificó: el movimiento en proceso pasa a confirmado. */
export async function confirmarMovimiento(movimientoId: number, usuarioId?: number, cajaId?: number) {
  // queda quién la confirmó y, si fue en una taquilla, en cuál (para su historial)
  const r = await pool.query(
    `UPDATE movimientos_cuenta_corriente SET estado_confirmacion = 'CONFIRMADA', confirmado_en = now(), confirmado_por = $2, confirmado_caja_id = $3
     WHERE id = $1 AND estado_confirmacion = 'EN_PROCESO' AND NOT anulado RETURNING id`,
    [movimientoId, usuarioId ?? null, cajaId ?? null]
  );
  if (!r.rows[0]) throw errorHttp("Ese movimiento no está en proceso de confirmación", 409);
  // si era en bolívares, ya confirmada se da por pagada (se le transfiere)
  await pagarBolivaresPorTransferencia(movimientoId, usuarioId ?? null);
  return { id: movimientoId, estado_confirmacion: "CONFIRMADA" as const };
}

/**
 * Confirmaciones en bolívares: los bolívares no se retiran en efectivo en taquilla, se le transfieren al cliente.
 * Una confirmación en Bs (cuenta en VES) que entra confirmada queda pagada en ese momento: se marca pagada por
 * otros métodos y se registra el pago, así el cliente no queda con saldo ni aparece en taquilla. No mueve ninguna
 * caja (si se paga desde una cuenta de la empresa, eso lo hace "Pagar con", que no pasa por aquí).
 */
export async function pagarBolivaresPorTransferencia(movimientoId: number, usuarioId: number | null) {
  const m = (
    await pool.query(
      `SELECT mc.id, mc.monto, mc.descripcion, cc.id AS cuenta_id, cc.tercero_id, cc.canal_id, cc.moneda_id
       FROM movimientos_cuenta_corriente mc JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id JOIN monedas mo ON mo.id = cc.moneda_id
       WHERE mc.id = $1 AND cc.modulo = 'CAJA' AND mo.codigo = 'VES' AND mc.monto > 0 AND mc.pagado_en IS NULL AND NOT mc.anulado
         AND mc.reverso_de_id IS NULL AND COALESCE(mc.estado_confirmacion, 'CONFIRMADA') <> 'EN_PROCESO'`,
      [movimientoId]
    )
  ).rows[0];
  if (!m || usuarioId == null) return false;
  const apartada = await pool.query(
    `UPDATE movimientos_cuenta_corriente SET pagado_en = now(), pagado_por = $2, pagado_medio = 'OTROS' WHERE id = $1 AND pagado_en IS NULL RETURNING id`,
    [m.id, usuarioId]
  );
  if (!apartada.rows[0]) return false;
  try {
    const referencia = String(m.descripcion ?? "").split(" · ")[1];
    const pago = await registrarMovimientoCuentaCorriente({
      cuentaId: m.cuenta_id,
      terceroId: m.tercero_id,
      canalId: m.canal_id,
      monedaId: m.moneda_id,
      tipo: "ABONO",
      monto: new Decimal(m.monto).negated().toFixed(4),
      descripcion: `Pago por transferencia en bolívares (no se retira en taquilla)${referencia ? ` · ${referencia}` : ""}`,
      usuarioId,
    });
    await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_movimiento_id = $1 WHERE id = $2`, [pago.movimiento.id, m.id]);
    return true;
  } catch (err) {
    await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_en = NULL, pagado_por = NULL, pagado_medio = NULL WHERE id = $1`, [m.id]);
    throw err;
  }
}

/** Un error no se borra: se registra el movimiento contrario (y el de caja, si lo hubo). */
/**
 * Corregir un movimiento mal cargado (solo administradores): la referencia, la fecha, la cuenta a la que se pagó, la
 * cantidad, la tasa y el monto. Si cambia el monto, se corre el saldo de los movimientos posteriores y el de la cuenta.
 * No se edita un movimiento anulado ni un reverso. El monto no se toca si el movimiento ya movió una caja o ya se
 * pagó en taquilla (ahí la plata ya se movió): eso se anula y se vuelve a cargar.
 */
export async function editarMovimientoCuentaCorriente(
  movimientoId: number,
  cambios: { descripcion?: string; fecha?: string; cuentaDestino?: string | null; cantidadBase?: string | null; tasa?: string | null; tasaEsPorcentaje?: boolean; monto?: string },
  usuarioId: number
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const previo = await client.query(`SELECT cuenta_corriente_id FROM movimientos_cuenta_corriente WHERE id = $1`, [movimientoId]);
    if (!previo.rows[0]) throw errorHttp("Movimiento no encontrado", 404);
    // primero la cuenta (como al registrar), después el movimiento
    await client.query(`SELECT id FROM cuentas_corrientes WHERE id = $1 FOR UPDATE`, [previo.rows[0].cuenta_corriente_id]);
    const m = (await client.query(`SELECT * FROM movimientos_cuenta_corriente WHERE id = $1 FOR UPDATE`, [movimientoId])).rows[0];
    if (m.anulado || m.reverso_de_id) throw errorHttp("Un movimiento anulado (o su reverso) no se edita", 409);

    const montoAntes = new Decimal(m.monto);
    const monto = cambios.monto !== undefined ? aDecimal(cambios.monto, "El monto") : montoAntes;
    if (monto.isZero()) throw errorHttp("El monto no puede quedar en cero: si el movimiento no va, anulalo", 400);
    const delta = monto.minus(montoAntes);
    if (!delta.isZero()) {
      if (m.movimiento_caja_id) throw errorHttp("Este movimiento también movió una caja: el monto no se edita. Anulalo y cargalo de nuevo.", 409);
      if (m.pagado_en) throw errorHttp("Este movimiento ya se pagó en taquilla: el monto no se edita.", 409);
      if (Number(m.pagado_parcial) > 0) throw errorHttp("A esta confirmación ya se le pagó una parte por banco: el monto no se edita. Anulá ese pago primero.", 409);
      const esPago = await client.query(`SELECT 1 FROM movimientos_cuenta_corriente WHERE pagado_movimiento_id = $1 LIMIT 1`, [movimientoId]);
      if (esPago.rows[0]) throw errorHttp("Este movimiento es el pago de otro en taquilla: el monto no se edita.", 409);
    }
    // la cantidad lleva el mismo signo que el monto, como al registrar; la tasa siempre va en positivo
    const signo = monto.isNegative() ? -1 : 1;
    const cantidad =
      cambios.cantidadBase === undefined
        ? m.cantidad_base == null
          ? null
          : new Decimal(m.cantidad_base).abs().times(signo)
        : cambios.cantidadBase === null
          ? null
          : aDecimal(cambios.cantidadBase, "La cantidad").abs().times(signo);
    const tasa = cambios.tasa === undefined ? (m.tasa == null ? null : new Decimal(m.tasa)) : cambios.tasa === null ? null : aDecimal(cambios.tasa, "La tasa").abs();
    if (tasa && tasa.isZero()) throw errorHttp("La tasa no puede ser cero", 400);
    const descripcion = cambios.descripcion !== undefined ? cambios.descripcion.trim() : m.descripcion;
    if (cambios.descripcion !== undefined && !descripcion) throw errorHttp("Escribí la referencia del movimiento", 400);
    const fecha = cambios.fecha !== undefined ? new Date(cambios.fecha) : new Date(m.fecha);
    if (Number.isNaN(fecha.getTime())) throw errorHttp("La fecha no es válida", 400);
    if (fecha.getTime() > Date.now() + 5 * 60_000) throw errorHttp("La fecha no puede ser futura", 400);
    const cuentaDestino = cambios.cuentaDestino !== undefined ? cambios.cuentaDestino?.trim() || null : m.cuenta_destino;
    // la tasa puede pasar a ser un % (97,5% se guarda 0.975 y multiplica) o volver a ser una tasa; una comisión descontada no cambia acá
    if (cambios.tasaEsPorcentaje !== undefined && m.comision_descontada) throw errorHttp("Este movimiento se cargó con comisión descontada: el % no se cambia acá", 409);
    const tasaEsPorcentaje = !tasa ? false : cambios.tasaEsPorcentaje ?? m.tasa_es_porcentaje;

    await client.query(
      `UPDATE movimientos_cuenta_corriente
       SET descripcion = $2, fecha = $3, cuenta_destino = $4, cantidad_base = $5, tasa = $6, monto = $7, saldo_nuevo = saldo_anterior + $7::numeric,
           editado_en = now(), editado_por = $8, tasa_es_porcentaje = $9
       WHERE id = $1`,
      [movimientoId, descripcion, fecha.toISOString(), cuentaDestino, cantidad ? cantidad.toFixed(8) : null, tasa ? tasa.toFixed(8) : null, monto.toFixed(4), usuarioId, tasaEsPorcentaje]
    );
    // auditoría: cómo estaba y cómo quedó
    const foto = (x: { fecha: Date | string; descripcion: string | null; cuenta_destino: string | null; cantidad_base: unknown; tasa: unknown; tasa_es_porcentaje: boolean; monto: unknown }) => ({
      fecha: new Date(x.fecha).toISOString(),
      descripcion: x.descripcion,
      cuenta_destino: x.cuenta_destino,
      cantidad_base: x.cantidad_base == null ? null : String(x.cantidad_base),
      tasa: x.tasa == null ? null : String(x.tasa),
      tasa_es_porcentaje: !!x.tasa_es_porcentaje,
      monto: String(x.monto),
    });
    await client.query(`INSERT INTO movimientos_cc_ediciones (movimiento_id, usuario_id, antes, despues) VALUES ($1, $2, $3, $4)`, [
      movimientoId,
      usuarioId,
      JSON.stringify(foto(m)),
      JSON.stringify(
        foto({ fecha, descripcion, cuenta_destino: cuentaDestino, cantidad_base: cantidad ? cantidad.toFixed(8) : null, tasa: tasa ? tasa.toFixed(8) : null, tasa_es_porcentaje: tasaEsPorcentaje, monto: monto.toFixed(4) })
      ),
    ]);
    if (!delta.isZero()) {
      // el saldo corrido se guarda en el orden en que se cargaron: lo posterior se corre lo que cambió el monto
      await client.query(`UPDATE movimientos_cuenta_corriente SET saldo_anterior = saldo_anterior + $1, saldo_nuevo = saldo_nuevo + $1 WHERE cuenta_corriente_id = $2 AND id > $3`, [
        delta.toFixed(4),
        m.cuenta_corriente_id,
        movimientoId,
      ]);
      await client.query(`UPDATE cuentas_corrientes SET saldo_actual = saldo_actual + $1 WHERE id = $2`, [delta.toFixed(4), m.cuenta_corriente_id]);
    }
    await client.query("COMMIT");
    return { id: movimientoId, monto: monto.toFixed(4), cambio: delta.toFixed(4) };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Pasar un movimiento cargado en el cliente equivocado a la cuenta que era (solo administradores). El movimiento es
 * el mismo (con su fecha, referencia y transferencias): sale del saldo de una cuenta y entra en el de la otra, y el
 * saldo corrido de las dos se corre. Solo entre cuentas del mismo módulo y la misma moneda.
 */
export async function moverMovimientoCuentaCorriente(movimientoId: number, cuentaDestinoId: number, usuarioId: number) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const previo = await client.query(`SELECT cuenta_corriente_id FROM movimientos_cuenta_corriente WHERE id = $1`, [movimientoId]);
    if (!previo.rows[0]) throw errorHttp("Movimiento no encontrado", 404);
    const origenId = previo.rows[0].cuenta_corriente_id as number;
    if (origenId === cuentaDestinoId) throw errorHttp("El movimiento ya está en esa cuenta", 400);
    // las dos cuentas, siempre en el mismo orden (como al registrar)
    const cuentas = (
      await client.query(
        `SELECT cc.id, cc.modulo, cc.moneda_id, cc.saldo_actual, t.nombre FROM cuentas_corrientes cc JOIN terceros t ON t.id = cc.tercero_id
         WHERE cc.id = ANY($1::int[]) ORDER BY cc.id FOR UPDATE OF cc`,
        [[origenId, cuentaDestinoId]]
      )
    ).rows;
    const origen = cuentas.find((c) => c.id === origenId);
    const destino = cuentas.find((c) => c.id === cuentaDestinoId);
    if (!origen || !destino) throw errorHttp("Esa cuenta no existe", 404);
    if (origen.modulo !== destino.modulo) throw errorHttp("Solo se mueve entre cuentas del mismo módulo", 400);
    if (origen.moneda_id !== destino.moneda_id) throw errorHttp("Esa cuenta lleva otra moneda: el movimiento no se puede pasar ahí", 400);
    const m = (await client.query(`SELECT * FROM movimientos_cuenta_corriente WHERE id = $1 FOR UPDATE`, [movimientoId])).rows[0];
    if (m.anulado || m.reverso_de_id) throw errorHttp("Un movimiento anulado (o su reverso) no se mueve", 409);
    if (Number(m.pagado_parcial) > 0 || m.pago_parcial_de_id) throw errorHttp("Esta confirmación tiene un pago parcial por banco: no se mueve", 409);
    if (m.pagado_en) throw errorHttp("Este movimiento ya se pagó: no se mueve", 409);
    const esPago = await client.query(`SELECT 1 FROM movimientos_cuenta_corriente WHERE pagado_movimiento_id = $1 LIMIT 1`, [movimientoId]);
    if (esPago.rows[0]) throw errorHttp("Este movimiento es el pago de otro: no se mueve", 409);
    const monto = m.monto as string;

    // en la cuenta de donde sale, lo cargado después deja de contarlo
    await client.query(`UPDATE movimientos_cuenta_corriente SET saldo_anterior = saldo_anterior - $1, saldo_nuevo = saldo_nuevo - $1 WHERE cuenta_corriente_id = $2 AND id > $3`, [
      monto,
      origenId,
      movimientoId,
    ]);
    await client.query(`UPDATE cuentas_corrientes SET saldo_actual = saldo_actual - $1 WHERE id = $2`, [monto, origenId]);

    // en la cuenta donde entra, se ubica por orden de carga: su saldo anterior es el de lo cargado justo antes
    const antes = (await client.query(`SELECT saldo_nuevo FROM movimientos_cuenta_corriente WHERE cuenta_corriente_id = $1 AND id < $2 ORDER BY id DESC LIMIT 1`, [cuentaDestinoId, movimientoId])).rows[0];
    const despues = antes
      ? null
      : (await client.query(`SELECT saldo_anterior FROM movimientos_cuenta_corriente WHERE cuenta_corriente_id = $1 AND id > $2 ORDER BY id LIMIT 1`, [cuentaDestinoId, movimientoId])).rows[0];
    const base = new Decimal(antes ? antes.saldo_nuevo : despues ? despues.saldo_anterior : destino.saldo_actual);
    await client.query(`UPDATE movimientos_cuenta_corriente SET saldo_anterior = saldo_anterior + $1, saldo_nuevo = saldo_nuevo + $1 WHERE cuenta_corriente_id = $2 AND id > $3`, [
      monto,
      cuentaDestinoId,
      movimientoId,
    ]);
    await client.query(
      `UPDATE movimientos_cuenta_corriente SET cuenta_corriente_id = $2, saldo_anterior = $3, saldo_nuevo = $4, editado_en = now(), editado_por = $5 WHERE id = $1`,
      [movimientoId, cuentaDestinoId, base.toFixed(4), base.plus(monto).toFixed(4), usuarioId]
    );
    await client.query(`UPDATE cuentas_corrientes SET saldo_actual = saldo_actual + $1 WHERE id = $2`, [monto, cuentaDestinoId]);
    await client.query("COMMIT");
    return { id: movimientoId, de: origen.nombre as string, a: destino.nombre as string };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Volver a activar un movimiento anulado (solo administradores): se quita el movimiento contrario que dejó la
 * anulación, el original deja de estar anulado y el saldo vuelve a contarlo. Después se puede editar como cualquiera.
 * Si la anulación también devolvió plata a una caja, no se reactiva acá: se carga de nuevo.
 */
export async function reactivarMovimientoCuentaCorriente(movimientoId: number, usuarioId: number) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const previo = await client.query(`SELECT cuenta_corriente_id FROM movimientos_cuenta_corriente WHERE id = $1`, [movimientoId]);
    if (!previo.rows[0]) throw errorHttp("Movimiento no encontrado", 404);
    const cuentaId = previo.rows[0].cuenta_corriente_id as number;
    await client.query(`SELECT id FROM cuentas_corrientes WHERE id = $1 FOR UPDATE`, [cuentaId]);
    const m = (await client.query(`SELECT * FROM movimientos_cuenta_corriente WHERE id = $1 FOR UPDATE`, [movimientoId])).rows[0];
    if (m.reverso_de_id) throw errorHttp("Ese es el movimiento contrario de una anulación: se reactiva el original", 409);
    if (!m.anulado) throw errorHttp("Ese movimiento no está anulado", 409);
    const reversos = (await client.query(`SELECT * FROM movimientos_cuenta_corriente WHERE reverso_de_id = $1 ORDER BY id FOR UPDATE`, [movimientoId])).rows;
    if (reversos.some((r) => r.movimiento_caja_id) || m.movimiento_caja_id) throw errorHttp("Este movimiento movió una caja y al anularlo la plata volvió: no se reactiva. Cargalo de nuevo.", 409);
    for (const r of [...reversos].reverse()) {
      // sin el contrario, lo cargado después (y el saldo de la cuenta) vuelve a contar el movimiento original
      await client.query(`DELETE FROM movimientos_cuenta_corriente WHERE id = $1`, [r.id]);
      await client.query(`UPDATE movimientos_cuenta_corriente SET saldo_anterior = saldo_anterior - $1, saldo_nuevo = saldo_nuevo - $1 WHERE cuenta_corriente_id = $2 AND id > $3`, [r.monto, cuentaId, r.id]);
      await client.query(`UPDATE cuentas_corrientes SET saldo_actual = saldo_actual - $1 WHERE id = $2`, [r.monto, cuentaId]);
    }
    await client.query(`UPDATE movimientos_cuenta_corriente SET anulado = false, editado_en = now(), editado_por = $2 WHERE id = $1`, [movimientoId, usuarioId]);
    await client.query("COMMIT");
    return { id: movimientoId, reactivado: true };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Confirmaciones: la confirmación no pasa a taquilla, se le paga al cliente por otro método (transferencia por
 * Bancolombia, Nequi, bolívares, USDT…). Queda pagada en el momento: se anota el pago en su cuenta y sale de la cuenta
 * de la empresa elegida. Igual que el pago en taquilla, pero sin taquilla.
 */
/**
 * La comisión que cobra el banco por mandar bolívares: sale de la misma cuenta, aparte del pago (como en el estado de
 * cuenta: "PAGOMOVIL TERCEROS…" y después "COBRO COMISION PAG MOVIL"). No toca la cuenta del cliente.
 */
async function cobrarComisionBolivares(cajaId: number, monedaId: number, monto: Decimal.Value, envio: EnvioBolivares, detalle: string, usuarioId: number) {
  const comision = comisionBolivares(monto, envio);
  if (comision.lte(0)) return null;
  if (await esCuentaSinSaldo(pool, cajaId)) return comision.toFixed(2); // no lleva saldo: no se descuenta
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let fila = (await client.query(`SELECT id, monto FROM saldos_caja WHERE caja_id = $1 AND moneda_id = $2 FOR UPDATE`, [cajaId, monedaId])).rows[0];
    if (!fila) fila = (await client.query(`INSERT INTO saldos_caja (caja_id, moneda_id, monto) VALUES ($1, $2, 0) RETURNING id, monto`, [cajaId, monedaId])).rows[0];
    const antes = new Decimal(fila.monto);
    const despues = antes.minus(comision);
    const t = ENVIOS_BOLIVARES[envio];
    await client.query(
      `INSERT INTO movimientos_caja (caja_id, moneda_id, tipo, monto, saldo_anterior, saldo_nuevo, usuario_id, observacion) VALUES ($1, $2, 'EGRESO', $3, $4, $5, $6, $7)`,
      [cajaId, monedaId, comision.toFixed(4), antes.toFixed(4), despues.toFixed(4), usuarioId, `Comisión ${t.etiqueta.toLowerCase()} (${t.porcentaje.replace(".", ",")} %) · ${detalle}`.slice(0, 200)]
    );
    await client.query(`UPDATE saldos_caja SET monto = $1 WHERE id = $2`, [despues.toFixed(4), fila.id]);
    await client.query("COMMIT");
    return comision.toFixed(2);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function pagarConfirmacionPorOtroMetodo(movimientoId: number, cajaId: number, usuarioId: number, envio?: EnvioBolivares) {
  const caja = (await pool.query(`SELECT id, nombre FROM cajas WHERE id = $1 AND tipo = 'BANCO' AND activo`, [cajaId])).rows[0];
  if (!caja) throw errorHttp("Esa cuenta de la empresa no existe o está inactiva", 404);
  const previa = await pool.query(
    `SELECT mc.estado_confirmacion, mc.pagado_en FROM movimientos_cuenta_corriente mc JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
     WHERE mc.id = $1 AND cc.modulo = 'CAJA' AND NOT mc.anulado AND mc.reverso_de_id IS NULL AND mc.monto > 0`,
    [movimientoId]
  );
  const p = previa.rows[0];
  if (!p) throw errorHttp("Confirmación no encontrada", 404);
  if (p.pagado_en) throw errorHttp("Esa confirmación ya está pagada", 409);
  if (p.estado_confirmacion === "EN_PROCESO") throw errorHttp("Esa transferencia todavía no está confirmada: primero se confirma y después se paga", 409);
  // se aparta primero: si dos personas la pagan a la vez, solo una sigue
  const medio = /bancolombia/i.test(caja.nombre) ? "BANCOLOMBIA" : "OTROS";
  const apartada = await pool.query(
    `UPDATE movimientos_cuenta_corriente mc SET pagado_en = now(), pagado_por = $2, pagado_medio = $3, pagado_caja_id = $4
     FROM cuentas_corrientes cc
     WHERE mc.id = $1 AND cc.id = mc.cuenta_corriente_id AND mc.pagado_en IS NULL AND NOT mc.anulado
     RETURNING mc.id, mc.monto - mc.pagado_parcial AS monto, mc.descripcion, cc.id AS cuenta_id, cc.tercero_id, cc.canal_id, cc.moneda_id`,
    [movimientoId, usuarioId, medio, caja.id]
  );
  const s = apartada.rows[0];
  if (!s) throw errorHttp("Esa confirmación ya está pagada", 409);
  try {
    const referencia = String(s.descripcion ?? "").split(" · ")[1];
    const pago = await registrarMovimientoCuentaCorriente({
      cuentaId: s.cuenta_id,
      terceroId: s.tercero_id,
      canalId: s.canal_id,
      monedaId: s.moneda_id,
      tipo: "ABONO",
      monto: new Decimal(s.monto).negated().toFixed(4),
      descripcion: `Pago por ${caja.nombre}${referencia ? ` · ${referencia}` : ""}`,
      usuarioId,
      // sale de la cuenta de la empresa, en la moneda de la cuenta del cliente
      cajaId: caja.id,
      montoCaja: new Decimal(s.monto).negated().toFixed(4),
      monedaCajaId: s.moneda_id,
    });
    await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_movimiento_id = $1 WHERE id = $2`, [pago.movimiento.id, movimientoId]);
    // en bolívares, la comisión del banco (pago móvil) sale también de la cuenta; si falla, el pago igual queda
    let comision: string | null = null;
    if (envio) {
      const cliente = (await pool.query(`SELECT t.nombre FROM terceros t WHERE t.id = $1`, [s.tercero_id])).rows[0]?.nombre ?? "";
      comision = await cobrarComisionBolivares(caja.id, s.moneda_id, s.monto, envio, `${cliente}${referencia ? ` · ${referencia}` : ""}`, usuarioId).catch((e) => {
        console.error("[comisión bolívares]", (e as Error).message);
        return null;
      });
    }
    return { pagado: true, cuenta: caja.nombre, pagoId: pago.movimiento.id as number, comision };
  } catch (err) {
    // no se pudo anotar el pago: la confirmación vuelve a quedar por pagar
    await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_en = NULL, pagado_por = NULL, pagado_medio = NULL, pagado_caja_id = NULL WHERE id = $1`, [movimientoId]);
    throw err;
  }
}

/**
 * Confirmaciones: el cliente me debe (saldo en negativo, p. ej. de días atrás) y lo pagó por otros métodos. Se anota
 * el pago en su cuenta y queda saldado; no entra ni sale plata de ninguna caja. El pago queda marcado como pagado
 * para que no aparezca en taquilla como algo por entregar.
 */
/**
 * Confirmaciones: lo que se le debe al cliente, una por una: las confirmaciones que no se le han pagado (de hoy o de
 * días atrás), con lo que falta de cada una. Las que Western todavía no confirmó no cuentan.
 */
export async function confirmacionesSinPagar(cuentaId: number) {
  const r = await pool.query(
    `SELECT mc.id, mc.fecha, mc.descripcion, (mc.monto - mc.pagado_parcial) AS pendiente
     FROM movimientos_cuenta_corriente mc JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
     WHERE mc.cuenta_corriente_id = $1 AND cc.modulo = 'CAJA' AND NOT mc.anulado AND mc.reverso_de_id IS NULL AND mc.monto > 0
       AND mc.pagado_en IS NULL AND COALESCE(mc.estado_confirmacion, 'CONFIRMADA') <> 'EN_PROCESO'
     ORDER BY mc.fecha, mc.id`,
    [cuentaId]
  );
  return r.rows as { id: number; fecha: string; descripcion: string | null; pendiente: string }[];
}

/**
 * Confirmaciones · Pagar todo:
 *   Me debe (saldo en negativo): el cliente pagó lo que debía (todo o una parte) por el método que sea. Se anota el
 *     pago y, si se elige, esa plata entra a una caja o cuenta de la empresa; si no, no mueve ninguna caja. El pago
 *     queda marcado como pagado para que no aparezca en taquilla como algo por entregar.
 *   Yo le debo (saldo en positivo): se le pagan todas las confirmaciones sin pagar. Con una cuenta de la empresa sale
 *     de ahí (como "Pagar por otro método" de cada una); sin cuenta, quedan pagadas sin mover ninguna caja.
 */
export async function saldarPorOtrosMetodos(
  cuentaId: number,
  usuarioId: number,
  opciones: { monto?: string; cajaId?: number; metodo?: string; referencia?: string } = {}
) {
  const c = (await pool.query(`SELECT id, tercero_id, canal_id, moneda_id, modulo, saldo_actual FROM cuentas_corrientes WHERE id = $1`, [cuentaId])).rows[0];
  if (!c) throw errorHttp("Cuenta no encontrada", 404);
  if (c.modulo !== "CAJA") throw errorHttp("Esto es solo para Confirmaciones", 400);
  const debe = new Decimal(c.saldo_actual);
  const metodo = opciones.metodo?.trim() || "otros métodos";
  const como = /^efectivo$/i.test(metodo) ? "en efectivo" : `por ${metodo}`;
  const ref = opciones.referencia?.trim() ? ` · ${opciones.referencia.trim()}` : "";
  const caja = opciones.cajaId ? (await pool.query(`SELECT id, nombre, tipo FROM cajas WHERE id = $1 AND activo`, [opciones.cajaId])).rows[0] : null;
  if (opciones.cajaId && !caja) throw errorHttp("Esa caja o cuenta no existe o está inactiva", 404);

  // ---------- yo le debo: cada confirmación sin pagar queda pagada
  if (debe.gt(0)) {
    const pendientes = await confirmacionesSinPagar(c.id);
    if (!pendientes.length) throw errorHttp("No tiene confirmaciones sin pagar: revisá los movimientos", 409);
    if (caja) {
      if (caja.tipo !== "BANCO") throw errorHttp("Lo que se le debe sale de una cuenta de la empresa; en efectivo se le paga en taquilla", 400);
      for (const p of pendientes) await pagarConfirmacionPorOtroMetodo(p.id, caja.id, usuarioId);
      return obtenerCuentaCorriente(c.id);
    }
    for (const p of pendientes) {
      const apartada = await pool.query(
        `UPDATE movimientos_cuenta_corriente SET pagado_en = now(), pagado_por = $2, pagado_medio = 'OTROS' WHERE id = $1 AND pagado_en IS NULL AND NOT anulado RETURNING id`,
        [p.id, usuarioId]
      );
      if (!apartada.rows[0]) continue; // otro la pagó mientras tanto
      try {
        const referencia = String(p.descripcion ?? "").split(" · ")[1];
        const pago = await registrarMovimientoCuentaCorriente({
          cuentaId: c.id,
          terceroId: c.tercero_id,
          canalId: c.canal_id,
          monedaId: c.moneda_id,
          tipo: "ABONO",
          monto: new Decimal(p.pendiente).negated().toFixed(4),
          descripcion: `Pago ${como} (no mueve caja)${referencia ? ` · ${referencia}` : ref}`,
          usuarioId,
        });
        await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_movimiento_id = $1 WHERE id = $2`, [pago.movimiento.id, p.id]);
      } catch (err) {
        await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_en = NULL, pagado_por = NULL, pagado_medio = NULL WHERE id = $1`, [p.id]);
        throw err;
      }
    }
    return obtenerCuentaCorriente(c.id);
  }

  // ---------- me debe: el cliente paga (todo o una parte)
  if (debe.gte(0)) throw errorHttp("Este cliente no tiene deuda en esta cuenta", 409);
  const monto = opciones.monto ? aDecimal(opciones.monto, "El monto") : debe.abs();
  if (monto.lte(0)) throw errorHttp("El monto debe ser mayor a cero", 400);
  if (monto.gt(debe.abs())) throw errorHttp(`Me debe ${debe.abs().toFixed(2)}: no se puede pagar más que eso`, 400);
  const total = monto.eq(debe.abs());
  const pago = await registrarMovimientoCuentaCorriente({
    cuentaId: c.id,
    terceroId: c.tercero_id,
    canalId: c.canal_id,
    monedaId: c.moneda_id,
    tipo: "ABONO",
    monto: monto.toFixed(4),
    descripcion: `${total ? "Pago total" : "Abono"} ${como}${ref}${caja ? ` (entra a ${caja.nombre})` : " (no mueve caja)"}`,
    usuarioId,
    // la plata que pagó entra a la caja o cuenta elegida, en la moneda de su cuenta
    ...(caja ? { cajaId: caja.id, montoCaja: monto.toFixed(4), monedaCajaId: c.moneda_id } : {}),
  });
  await pool.query(
    `UPDATE movimientos_cuenta_corriente SET pagado_en = now(), pagado_por = $2, pagado_medio = 'OTROS', pagado_movimiento_id = $1 WHERE id = $1`,
    [pago.movimiento.id, usuarioId]
  );
  return obtenerCuentaCorriente(c.id);
}

export async function anularMovimiento(movimientoId: number, usuarioId: number) {
  const r = await pool.query(
    `SELECT mc.*, cc.tercero_id, cc.canal_id, cc.moneda_id, mcaja.caja_id, mcaja.moneda_id AS caja_moneda_id, mcaja.tipo AS caja_tipo,
            mcaja.monto AS caja_monto, mcaja.metodo_pago_id, ${(await libroListo()) ? "mcaja.de_extracto" : "false"} AS caja_de_extracto
     FROM movimientos_cuenta_corriente mc
     JOIN cuentas_corrientes cc ON cc.id = mc.cuenta_corriente_id
     LEFT JOIN movimientos_caja mcaja ON mcaja.id = mc.movimiento_caja_id
     WHERE mc.id = $1`,
    [movimientoId]
  );
  const m = r.rows[0];
  if (!m) throw errorHttp("Movimiento no encontrado", 404);
  if (m.anulado) throw errorHttp("Ese movimiento ya está anulado", 409);
  if (Number(m.pagado_parcial) > 0) throw errorHttp("A esta confirmación ya se le pagó una parte por banco: anulá primero ese pago (el movimiento \"Pago parcial por…\").", 409);

  const reverso = await registrarMovimientoCuentaCorriente({
    cuentaId: m.cuenta_corriente_id,
    terceroId: m.tercero_id,
    canalId: m.canal_id,
    monedaId: m.moneda_id,
    tipo: "AJUSTE",
    monto: new Decimal(m.monto).negated().toFixed(4),
    cantidadBase: m.cantidad_base != null && m.tasa != null ? new Decimal(m.cantidad_base).negated().toString() : undefined,
    monedaBaseId: m.moneda_base_id ?? undefined,
    tasa: m.cantidad_base != null && m.tasa != null ? new Decimal(m.tasa).toString() : undefined,
    tasaEsPorcentaje: m.tasa_es_porcentaje,
    comisionDescontada: m.comision_descontada,
    comisionIncluida: m.comision_incluida,
    canalMovimientoId: m.canal_id ?? undefined,
    descripcion: `Reverso de: ${m.descripcion ?? m.tipo}`,
    fecha: new Date(m.fecha).toISOString(),
    usuarioId,
    reversoDeId: m.id,
    ...(m.caja_id && !m.caja_de_extracto
      ? {
          cajaId: m.caja_id,
          monedaCajaId: m.caja_moneda_id,
          // lo contrario de lo que se hizo en la caja
          montoCaja: (m.caja_tipo === "INGRESO" ? new Decimal(m.caja_monto).negated() : new Decimal(m.caja_monto)).toFixed(4),
          metodoPagoId: m.metodo_pago_id ?? undefined,
          observacionCaja: `Anulación: ${m.descripcion ?? m.tipo}`.slice(0, 200),
        }
      : {}),
  });
  // se anuló el pago parcial de una confirmación: esa parte vuelve a quedar por pagar (en taquilla)
  if (m.pago_parcial_de_id) {
    await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_parcial = GREATEST(pagado_parcial - $1::numeric, 0) WHERE id = $2`, [new Decimal(m.monto).abs().toFixed(4), m.pago_parcial_de_id]);
  }
  return reverso;
}

/**
 * Confirmaciones: una parte se le paga al cliente ya, por una cuenta de la empresa (ej. 400.000 por Bancolombia), y el
 * resto queda para retirar en efectivo en taquilla. El pago sale de esa cuenta y se anota en la hoja del cliente; la
 * confirmación queda por pagar solo por lo que falta, que es lo que ve la taquilla.
 */
export async function pagarParteConfirmacion(movimientoId: number, cajaId: number, montoParte: string, usuarioId: number) {
  const parte = aDecimal(montoParte, "Lo que se paga por banco");
  if (!parte.isPositive() || parte.isZero()) throw errorHttp("Lo que se paga por banco tiene que ser mayor a cero", 400);
  const caja = (await pool.query(`SELECT id, nombre FROM cajas WHERE id = $1 AND tipo = 'BANCO' AND activo`, [cajaId])).rows[0];
  if (!caja) throw errorHttp("Esa cuenta de la empresa no existe o está inactiva", 404);
  // se aparta la parte: si dos personas pagan a la vez, solo pasa si todavía alcanza
  const apartada = await pool.query(
    `UPDATE movimientos_cuenta_corriente mc SET pagado_parcial = mc.pagado_parcial + $2
     FROM cuentas_corrientes cc
     WHERE mc.id = $1 AND cc.id = mc.cuenta_corriente_id AND cc.modulo = 'CAJA' AND mc.pagado_en IS NULL AND NOT mc.anulado AND mc.reverso_de_id IS NULL
       AND mc.monto > 0 AND COALESCE(mc.estado_confirmacion, 'CONFIRMADA') <> 'EN_PROCESO' AND mc.pagado_parcial + $2 < mc.monto
     RETURNING mc.id, mc.monto, mc.pagado_parcial, mc.descripcion, cc.id AS cuenta_id, cc.tercero_id, cc.canal_id, cc.moneda_id`,
    [movimientoId, parte.toFixed(4)]
  );
  const s = apartada.rows[0];
  if (!s) {
    const m = (await pool.query(`SELECT monto, pagado_parcial, pagado_en, estado_confirmacion FROM movimientos_cuenta_corriente WHERE id = $1`, [movimientoId])).rows[0];
    if (!m) throw errorHttp("Confirmación no encontrada", 404);
    if (m.pagado_en) throw errorHttp("Esa confirmación ya está pagada", 409);
    if (m.estado_confirmacion === "EN_PROCESO") throw errorHttp("Esa transferencia todavía no está confirmada: primero se confirma y después se paga", 409);
    throw errorHttp(`Lo que se paga por banco tiene que ser menos que lo que falta (${new Decimal(m.monto).minus(m.pagado_parcial).toFixed(2)}). Si es todo, usá "Otro método de pago".`, 400);
  }
  try {
    const referencia = String(s.descripcion ?? "").split(" · ")[1];
    const pago = await registrarMovimientoCuentaCorriente({
      cuentaId: s.cuenta_id,
      terceroId: s.tercero_id,
      canalId: s.canal_id,
      monedaId: s.moneda_id,
      tipo: "ABONO",
      monto: parte.negated().toFixed(4),
      descripcion: `Pago parcial por ${caja.nombre}${referencia ? ` · ${referencia}` : ""}`,
      usuarioId,
      cajaId: caja.id,
      montoCaja: parte.negated().toFixed(4),
      monedaCajaId: s.moneda_id,
    });
    await pool.query(`UPDATE movimientos_cuenta_corriente SET pago_parcial_de_id = $1 WHERE id = $2`, [movimientoId, pago.movimiento.id]);
    return { cuenta: caja.nombre as string, pagado: parte.toFixed(4), falta: new Decimal(s.monto).minus(s.pagado_parcial).toFixed(4), pagoId: pago.movimiento.id as number };
  } catch (err) {
    // no se pudo anotar el pago: la parte vuelve a quedar por pagar
    await pool.query(`UPDATE movimientos_cuenta_corriente SET pagado_parcial = GREATEST(pagado_parcial - $1::numeric, 0) WHERE id = $2`, [parte.toFixed(4), movimientoId]);
    throw err;
  }
}


/**
 * ¿Ya existe este cliente? Al crear uno en cualquier módulo: los que tienen el mismo nombre (sin importar mayúsculas
 * ni tildes) o el mismo teléfono (los últimos 10 dígitos), con los módulos donde ya tienen cuenta. El cliente es uno
 * solo para todo el sistema: la pantalla ofrece traer ese en vez de crear otro.
 */
export async function buscarClientesExistentes(nombre: string, telefono: string) {
  const nom = nombre.trim();
  const digitos = telefono.replace(/\D/g, "").slice(-10);
  if (nom.length < 3 && digitos.length < 7) return [];
  const r = await pool.query(
    `SELECT t.id, t.nombre, t.telefono, t.identificacion, t.tipo,
            (length($1) >= 3 AND ${normalizarSql("t.nombre")} = ${normalizarSql("$1")}) AS mismo_nombre,
            (length($2) >= 7 AND right(regexp_replace(coalesce(t.telefono, ''), '\\D', '', 'g'), 10) = $2) AS mismo_telefono,
            COALESCE((SELECT array_agg(DISTINCT cc.modulo) FROM cuentas_corrientes cc WHERE cc.tercero_id = t.id AND cc.activo), '{}') AS modulos
     FROM terceros t
     WHERE t.activo AND ((length($1) >= 3 AND ${normalizarSql("t.nombre")} = ${normalizarSql("$1")})
        OR (length($2) >= 7 AND right(regexp_replace(coalesce(t.telefono, ''), '\\D', '', 'g'), 10) = $2)
        -- nombre parecido: uno es el otro con más apellidos ("Darguin" y "Darguin Rojas")
        OR (length($1) >= 4 AND (${normalizarSql("t.nombre")} LIKE ${normalizarSql("$1")} || ' %' OR ${normalizarSql("$1")} LIKE ${normalizarSql("t.nombre")} || ' %')))
     ORDER BY 7 DESC, 6 DESC, t.id LIMIT 5`,
    [nom, digitos]
  );
  return r.rows as { id: number; nombre: string; telefono: string | null; identificacion: string | null; tipo: string; mismo_nombre: boolean; mismo_telefono: boolean; modulos: string[] }[];
}

/**
 * Pasar a Confirmaciones lo que se le debe a un cliente en Cuentas Corrientes (ej. 5.000 USD que mandó en varias
 * transferencias): se le cobra una comisión o se convierte con una tasa, y queda como una confirmación por pagarle
 * (en taquilla o por otro método), en su cuenta de Confirmaciones. En Cuentas Corrientes se anota lo enviado, así
 * que ahí deja de deberle eso. Si lo segundo falla, la confirmación se anula: no queda a medias.
 */
export async function enviarAConfirmaciones(
  cuentaId: number,
  d: { monto: string; formula: "DIRECTO" | "COMISION" | "TASA" | "DIVIDIR"; valor?: string; incluida?: boolean; monedaEntregaId: number; canalId: number; descripcion?: string },
  usuarioId: number
) {
  const origen = (
    await pool.query(
      `SELECT cc.id, cc.tercero_id, cc.canal_id, cc.moneda_id, cc.modulo, m.codigo, m.decimales FROM cuentas_corrientes cc JOIN monedas m ON m.id = cc.moneda_id WHERE cc.id = $1 AND cc.activo`,
      [cuentaId]
    )
  ).rows[0];
  if (!origen) throw errorHttp("Cuenta no encontrada", 404);
  if (origen.modulo === "CAJA") throw errorHttp("Desde Confirmaciones no se envía a taquilla: ya está allá", 400);
  const entrega = (await pool.query(`SELECT id, codigo, decimales FROM monedas WHERE id = $1`, [d.monedaEntregaId])).rows[0];
  if (!entrega) throw errorHttp("Esa moneda no existe", 400);
  const canal = (await pool.query(`SELECT id, nombre FROM canales_cuenta_corriente WHERE id = $1`, [d.canalId])).rows[0];
  if (!canal) throw errorHttp("Elegí el medio de la confirmación", 400);
  const monto = aDecimal(d.monto, "El monto").abs();
  if (monto.isZero()) throw errorHttp("El monto no puede ser cero", 400);
  const valor = d.valor !== undefined && d.valor !== "" ? aDecimal(d.valor, d.formula === "COMISION" ? "La comisión" : "La tasa").abs() : null;
  const decimales = Number(entrega.decimales);
  const misma = entrega.id === origen.moneda_id;
  if ((d.formula === "DIRECTO" || d.formula === "COMISION") && !misma)
    throw errorHttp(`Para entregar en ${entrega.codigo} hace falta una tasa (× Tasa o ÷ Dividir)`, 400);
  if (d.formula !== "DIRECTO" && (!valor || valor.isZero())) throw errorHttp(d.formula === "COMISION" ? "Escribí el % de comisión" : "Escribí la tasa", 400);
  if (d.formula === "COMISION" && valor!.gte(100)) throw errorHttp("La comisión tiene que ser menor al 100%", 400);

  // lo que queda para el cliente, en la moneda en que se le entrega
  // comisión ya sumada en lo enviado: 2.650 ÷ 1,06 = 2.500
  const incluida = d.formula === "COMISION" && !!d.incluida;
  const factor = d.formula === "COMISION" ? (incluida ? new Decimal(1).div(new Decimal(1).plus(valor!.div(100))) : new Decimal(1).minus(valor!.div(100))) : null;
  const resultado = (
    d.formula === "TASA" ? monto.times(valor!) : d.formula === "DIVIDIR" ? monto.div(valor!) : d.formula === "COMISION" ? monto.times(factor!) : monto
  ).toDecimalPlaces(decimales, Decimal.ROUND_HALF_UP);
  if (resultado.isZero()) throw errorHttp("Lo que se le entrega da cero: revisá el monto y la tasa", 400);
  const fmt = (v: Decimal) => v.toNumber().toLocaleString("es-CO", { maximumFractionDigits: 4 });
  const detalle =
    d.formula === "COMISION"
      ? `${fmt(monto)} ${origen.codigo} ${incluida ? "÷ 1 +" : "−"} ${fmt(valor!)}%`
      : d.formula === "TASA"
        ? `${fmt(monto)} ${origen.codigo} × ${fmt(valor!)}`
        : d.formula === "DIVIDIR"
          ? `${fmt(monto)} ${origen.codigo} ÷ ${fmt(valor!)}`
          : `${fmt(monto)} ${origen.codigo}`;
  const titulo = d.descripcion?.trim() || (origen.modulo === "POR_PAGAR" ? "Desde Cuentas por Pagar" : origen.modulo === "POR_COBRAR" ? "Desde Cuentas por Cobrar" : "Desde Cuentas Corrientes");

  // su cuenta de Confirmaciones en esa moneda (el cliente es uno solo: se usa la que tenga, o se le abre)
  const destino = await crearCuentaCorriente({ terceroId: origen.tercero_id, canalId: canal.id, modulo: "CAJA", monedaId: entrega.id, usarExistente: true, usuarioId });
  const confirmacion = await registrarMovimientoCuentaCorriente({
    cuentaId: destino.id,
    terceroId: origen.tercero_id,
    canalId: destino.canal_id,
    monedaId: entrega.id,
    canalMovimientoId: canal.id,
    tipo: "CARGO",
    descripcion: `${titulo} (${detalle})`,
    monedaBaseId: origen.moneda_id,
    estadoConfirmacion: "CONFIRMADA",
    usuarioId,
    ...(d.formula === "TASA"
      ? { cantidadBase: monto.toString(), tasa: valor!.toString() }
      : d.formula === "COMISION"
        ? { cantidadBase: monto.toString(), tasa: factor!.toDecimalPlaces(10).toString(), tasaEsPorcentaje: true, comisionDescontada: true, comisionIncluida: incluida }
        : { monto: resultado.toFixed(decimales) }),
  } as RegistrarMovimientoCCInput);
  try {
    // en Cuentas Corrientes: lo enviado sale de lo que se le debe
    const corriente = await registrarMovimientoCuentaCorriente({
      cuentaId: origen.id,
      terceroId: origen.tercero_id,
      canalId: origen.canal_id,
      monedaId: origen.moneda_id,
      tipo: "CARGO",
      monto: monto.toFixed(4),
      descripcion: `Enviado a taquilla: ${fmt(resultado)} ${entrega.codigo} (${detalle})`,
      usuarioId,
    });
    return { confirmacionId: confirmacion.movimiento.id as number, corrienteId: corriente.movimiento.id as number, cuentaConfirmacionesId: destino.id as number, resultado: resultado.toFixed(decimales), moneda: entrega.codigo as string };
  } catch (e) {
    await anularMovimiento(confirmacion.movimiento.id, usuarioId).catch(() => {});
    throw e;
  }
}
