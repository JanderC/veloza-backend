/**
 * Los borradores: NO guardan nada. Leen, validan y devuelven qué se guardaría ({summary, details, calls}).
 * Las `calls` se ejecutan únicamente cuando el dueño toca «Confirmar» (ver drafts.ts).
 */
import Decimal from "decimal.js";
import { z } from "zod/v4";
import { decimalesDe, dinero, hoyBogota, numero, plano } from "../textos";
import {
  Aviso, DE_CAJA, NOMBRES_TASA, fecha, fila, herramienta, lista, moneda, monedaCaja, monto, nombreTasa, rutaTaquilla, taquilla, tasa, texto,
  type Ctx, type Herramienta, type Preparado,
} from "./base";
import { calcularCambio, comision, operacion } from "./calcular";

const enCaja = (codigo: string) => (DE_CAJA as readonly string[]).includes(codigo);

async function leerTaquilla(ctx: Ctx, n: number) {
  const d = await ctx.get(rutaTaquilla(n));
  const nombre: string = d.caja?.nombre ?? `Taquilla ${n}`;
  const saldo = (codigo: string) => new Decimal(lista<any>(d.caja?.saldos).find((s) => s.codigo === codigo)?.monto ?? 0);
  const saldoFuerte = (codigo: string) => new Decimal(lista<any>(d.cajaFuerte?.saldos).find((s) => s.codigo === codigo)?.monto ?? 0);
  return { nombre, abierta: !!d.sesion?.abierta, abiertaEn: (d.sesion?.abierta_en ?? null) as string | null, saldo, saldoFuerte };
}
type Taquilla = Awaited<ReturnType<typeof leerTaquilla>>;

function exigirAbierta(t: Taquilla) {
  if (!t.abierta) throw new Aviso(`La caja de ${t.nombre} está cerrada: primero hay que abrirla en el panel.`);
}
function exigirSaldo(t: Taquilla, codigo: string, sale: Decimal) {
  if (t.saldo(codigo).lt(sale)) throw new Aviso(`En ${t.nombre} solo hay ${dinero(t.saldo(codigo), codigo)}: no alcanza para sacar ${dinero(sale, codigo)}.`);
}

// ---------- la tasa del día ----------
const CLAVES = Object.keys(NOMBRES_TASA) as [string, ...string[]];
const DE_PORCENTAJE = new Set(["western", "zelle.ajuste"]);
const valorTasa = z
  .string()
  .trim()
  .max(20)
  .regex(/^-?\d+([.,]\d{1,8})?\s?%?$/, "Escribe el valor como número, sin puntos de miles (ej. 3200, 3.5 o 5%)")
  .refine((v) => !/^-?[1-9]\d{0,2}\.\d{3}\s?%?$/.test(v), "Ese valor puede ser en miles o decimal: escríbelo 3200 (miles) o 3,200 (decimal)")
  .describe('Valor nuevo como texto, sin puntos de miles: "3450", "3.5"; en Western y ajuste de Zelle es un porcentaje: "5%"');

const cambiarTasa = herramienta({
  name: "borrador_cambiar_tasa",
  etiqueta: "Preparando el cambio de tasa…",
  borrador: true,
  description: "Prepara el cambio de UNA casilla del tablero de tasas. No guarda nada: el dueño debe tocar Confirmar. Si no está claro cuál casilla o si el valor dictado es dudoso, pregunta antes.",
  schema: z.strictObject({ clave: z.enum(CLAVES).describe("Casilla del tablero"), valor: valorTasa }),
  async run(p, ctx): Promise<Preparado> {
    const esPorcentaje = DE_PORCENTAJE.has(p.clave);
    const n = new Decimal(p.valor.replace(/[%\s]/g, "").replace(",", "."));
    if (!esPorcentaje && (!n.gt(0) || p.valor.includes("%"))) throw new Aviso(`${nombreTasa(p.clave)} es una tasa: debe ser un número mayor que cero, sin %.`);
    if (esPorcentaje && n.abs().gte(100)) throw new Aviso(`${nombreTasa(p.clave)} es un porcentaje: debe ser menor que 100.`);
    const tablero = await ctx.get("/api/tasas/tablero");
    const antes: string | null = tablero.actual?.valores?.[p.clave] ?? null;
    const nuevo = `${n.toFixed()}${esPorcentaje ? "%" : ""}`;
    const ver = (v: string) => `${numero(v.replace(/[%\s]/g, "").replace(",", "."))}${v.includes("%") ? " %" : ""}`;
    const avisos: string[] = [];
    if (antes) {
      const a = new Decimal(antes.replace(/[%\s]/g, "").replace(",", ".") || 0);
      if (a.eq(n)) throw new Aviso(`${nombreTasa(p.clave)} ya está en ${ver(antes)}.`);
      if (!esPorcentaje && !a.isZero() && n.minus(a).abs().div(a.abs()).gt("0.1")) {
        avisos.push("Ojo: cambia más del 10% frente a la tasa actual. Revisa que el número esté bien.");
      }
    }
    return {
      summary: `Tasa del día · ${nombreTasa(p.clave)}: ${antes ? ver(antes) : "sin valor"} → ${ver(nuevo)}`,
      details: { filas: [fila("Casilla", nombreTasa(p.clave)), fila("Ahora", antes ? ver(antes) : "sin valor"), fila("Queda en", ver(nuevo))], avisos },
      calls: [{ method: "PATCH", path: "/api/tasas/tablero", body: { clave: p.clave, valor: nuevo } }],
      firma: antes,
    };
  },
});

// ---------- gastos ----------
const CATEGORIAS = ["OFICINA", "DUENO", "ENTES", "PAGO_BANCOLOMBIA", "PAGO_BOLIVARES", "NOMINA", "BONO", "OTRO"] as const;
const NOMBRE_CATEGORIA: Record<(typeof CATEGORIAS)[number], string> = {
  OFICINA: "Oficina", DUENO: "Del dueño", ENTES: "Entes", PAGO_BANCOLOMBIA: "Pago Bancolombia", PAGO_BOLIVARES: "Pago bolívares", NOMINA: "Nómina", BONO: "Bono", OTRO: "Otro",
};

const gasto = herramienta({
  name: "borrador_gasto",
  etiqueta: "Preparando el gasto…",
  borrador: true,
  description: "Prepara un gasto. No guarda nada: el dueño debe tocar Confirmar. 'caja' es el nombre de la Caja Fuerte o de una cuenta de banco de donde sale la plata (nunca una taquilla).",
  schema: z.strictObject({
    categoria: z.enum(CATEGORIAS),
    descripcion: texto(200),
    monto_cop: monto.optional(),
    monto_usd: monto.optional(),
    pagado: z.boolean().default(false).describe("true si ya se pagó; si no lo dijo, pregunta"),
    fecha: fecha.optional().describe("Día en que se pagó (AAAA-MM-DD); por defecto hoy"),
    periodo: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Mes en formato AAAA-MM").optional(),
    caja: texto(60).optional(),
    nota: texto(300).optional(),
  }),
  async run(p, ctx): Promise<Preparado> {
    if (!p.monto_cop && !p.monto_usd) throw new Aviso("Falta el monto del gasto (en pesos o en dólares).");
    if (!p.pagado && (p.caja || p.fecha)) throw new Aviso("Un gasto pendiente no lleva caja ni fecha de pago. ¿Ya se pagó?");
    const periodo = p.periodo ?? (p.fecha ?? hoyBogota()).slice(0, 7);
    const avisos: string[] = [];
    let cajaElegida: { id: number; nombre: string } | null = null;
    if (p.caja) {
      const cajas = lista<any>(await ctx.get("/api/cajas/tablero")).filter((c) => c.activo !== false && c.tipo !== "FISICA");
      const busca = plano(p.caja);
      const exacta = cajas.filter((c) => plano(c.nombre) === busca);
      const parecidas = exacta.length ? exacta : cajas.filter((c) => plano(c.nombre).includes(busca) || (c.tipo === "FUERTE" && busca.includes("fuerte")));
      if (parecidas.length !== 1) {
        throw new Aviso(`No sé de qué caja sale. Las posibles son: ${cajas.map((c) => c.nombre).join(", ")}.`);
      }
      const c = parecidas[0];
      cajaElegida = { id: c.id, nombre: c.nombre };
      for (const [codigo, v] of [["COP", p.monto_cop], ["USD", p.monto_usd]] as const) {
        if (!v) continue;
        const hay = new Decimal(lista<any>(c.saldos).find((s) => s.moneda_codigo === codigo)?.monto ?? 0);
        if (hay.lt(v)) {
          if (c.tipo !== "BANCO") throw new Aviso(`${c.nombre} solo tiene ${dinero(hay, codigo)}: no alcanza para ${dinero(v, codigo)}.`);
          avisos.push(`${c.nombre} quedaría en negativo en ${codigo}.`);
        }
      }
    } else if (p.pagado) {
      avisos.push("Queda como pagado pero sin descontarlo de ninguna caja.");
    }
    const montos = [p.monto_cop ? dinero(p.monto_cop, "COP") : null, p.monto_usd ? dinero(p.monto_usd, "USD") : null].filter(Boolean).join(" y ");
    return {
      summary: `Gasto · ${p.descripcion}: ${montos} (${p.pagado ? "pagado" : "pendiente"})`,
      details: {
        filas: [
          fila("Categoría", NOMBRE_CATEGORIA[p.categoria]),
          fila("Descripción", p.descripcion),
          ...(p.monto_cop ? [fila("En pesos", dinero(p.monto_cop, "COP"))] : []),
          ...(p.monto_usd ? [fila("En dólares", dinero(p.monto_usd, "USD"))] : []),
          fila("Estado", p.pagado ? `Pagado el ${p.fecha ?? hoyBogota()}` : "Pendiente por pagar"),
          fila("Mes", periodo),
          fila("Sale de", cajaElegida?.nombre ?? "ninguna caja"),
          ...(p.nota ? [fila("Nota", p.nota)] : []),
        ],
        avisos,
      },
      calls: [
        {
          method: "POST",
          path: "/api/gastos",
          body: {
            periodo,
            categoria: p.categoria,
            descripcion: p.descripcion,
            montoCop: p.monto_cop,
            montoUsd: p.monto_usd,
            pagado: p.pagado,
            fecha: p.pagado ? (p.fecha ?? hoyBogota()) : undefined,
            cajaId: cajaElegida?.id,
            nota: p.nota,
          },
        },
      ],
    };
  },
});

// ---------- préstamo o pago de una deuda en taquilla ----------
const deuda = herramienta({
  name: "borrador_deuda_taquilla",
  etiqueta: "Preparando el movimiento de la deuda…",
  borrador: true,
  description:
    "Prepara un préstamo a un cliente o el pago de su deuda en la taquilla (queda en Cuentas por Cobrar y mueve la caja). PRESTAMO: sale efectivo y sube lo que debe. PAGO: entra efectivo y baja lo que debe. Necesita el tercero_id de buscar_cliente.",
  schema: z.strictObject({ taquilla, tercero_id: z.number().int().positive(), tipo: z.enum(["PRESTAMO", "PAGO"]), moneda: monedaCaja, monto, nota: texto(120).optional() }),
  async run(p, ctx): Promise<Preparado> {
    const t = await leerTaquilla(ctx, p.taquilla);
    exigirAbierta(t);
    const [resumen, cuentas] = await Promise.all([
      ctx.get(`/api/terceros/${p.tercero_id}/resumen`),
      ctx.get(`/api/cuentas-corrientes?terceroId=${p.tercero_id}`),
    ]);
    const nombre: string = resumen.tercero.nombre;
    const cuenta = lista<any>(cuentas).filter((c) => c.modulo === "POR_COBRAR" && c.moneda_codigo === p.moneda).sort((a, b) => a.id - b.id)[0];
    const antes = new Decimal(cuenta?.saldo_actual ?? 0);
    const m = new Decimal(p.monto);
    const despues = p.tipo === "PRESTAMO" ? antes.plus(m) : antes.minus(m);
    if (p.tipo === "PRESTAMO") exigirSaldo(t, p.moneda, m);
    const lectura = (s: Decimal) => (s.isZero() ? "no debe nada" : s.gt(0) ? `te debe ${dinero(s, p.moneda)}` : `le debes ${dinero(s.abs(), p.moneda)}`);
    const avisos = p.tipo === "PAGO" && despues.lt(0) ? [`Está pagando más de lo que debe en Cuentas por Cobrar: quedaría ${lectura(despues)}.`] : [];
    return {
      summary: `${p.tipo === "PRESTAMO" ? "Préstamo a" : "Pago de"} ${nombre}: ${dinero(m, p.moneda)} en ${t.nombre}`,
      details: {
        filas: [
          fila("Cliente", nombre),
          fila("Qué es", p.tipo === "PRESTAMO" ? "Préstamo (se le entrega)" : "Pago de su deuda (nos paga)"),
          fila("Monto", dinero(m, p.moneda)),
          fila("Caja", `${p.tipo === "PRESTAMO" ? "Sale de" : "Entra a"} ${t.nombre}`),
          fila("Antes", lectura(antes)),
          fila("Después", lectura(despues)),
          ...(p.nota ? [fila("Nota", p.nota)] : []),
        ],
        avisos,
      },
      calls: [{ method: "POST", path: `${rutaTaquilla(p.taquilla)}/deudas`, body: { terceroId: p.tercero_id, monedaCodigo: p.moneda, monto: p.monto, tipo: p.tipo, nota: p.nota } }],
      firma: { saldo: antes.toFixed(4), sesion: t.abiertaEn },
    };
  },
});

// ---------- ajuste de la caja de taquilla y movimientos con la caja fuerte ----------
const referencia = z.string().trim().min(3, "Falta la referencia: de dónde viene o a dónde va el dinero").max(300);

const cajaTaquilla = herramienta({
  name: "borrador_caja_taquilla",
  etiqueta: "Preparando el movimiento de caja…",
  borrador: true,
  description:
    "Prepara meter (INGRESO) o sacar (EGRESO) efectivo de la caja de una taquilla, sin cliente ni cambio. La referencia es obligatoria: de dónde viene o a dónde va. Si es plata de o para la Caja Fuerte usa borrador_caja_fuerte_taquilla.",
  schema: z.strictObject({ taquilla, sentido: z.enum(["INGRESO", "EGRESO"]), moneda: monedaCaja, monto, referencia }),
  async run(p, ctx): Promise<Preparado> {
    const t = await leerTaquilla(ctx, p.taquilla);
    exigirAbierta(t);
    const m = new Decimal(p.monto);
    if (p.sentido === "EGRESO") exigirSaldo(t, p.moneda, m);
    const antes = t.saldo(p.moneda);
    const despues = p.sentido === "INGRESO" ? antes.plus(m) : antes.minus(m);
    return {
      summary: `${p.sentido === "INGRESO" ? "Ingreso a" : "Egreso de"} ${t.nombre}: ${dinero(m, p.moneda)} · ${p.referencia}`,
      details: {
        filas: [
          fila("Taquilla", t.nombre),
          fila("Qué es", p.sentido === "INGRESO" ? "Ingreso a la caja" : "Egreso de la caja"),
          fila("Monto", dinero(m, p.moneda)),
          fila("Referencia", p.referencia),
          fila("La caja pasa", `de ${dinero(antes, p.moneda)} a ${dinero(despues, p.moneda)}`),
        ],
        avisos: [],
      },
      calls: [{ method: "POST", path: `${rutaTaquilla(p.taquilla)}/caja`, body: { monedaCodigo: p.moneda, monto: p.sentido === "INGRESO" ? p.monto : `-${p.monto}`, referencia: p.referencia } }],
      firma: { sesion: t.abiertaEn },
    };
  },
});

const cajaFuerteTaquilla = herramienta({
  name: "borrador_caja_fuerte_taquilla",
  etiqueta: "Preparando el paso con la caja fuerte…",
  borrador: true,
  description: "Prepara pasar efectivo entre la Caja Fuerte y una taquilla. TRAER: de la Caja Fuerte a la taquilla. ENVIAR: de la taquilla a la Caja Fuerte.",
  schema: z.strictObject({ taquilla, sentido: z.enum(["TRAER", "ENVIAR"]), moneda: monedaCaja, monto, referencia }),
  async run(p, ctx): Promise<Preparado> {
    const t = await leerTaquilla(ctx, p.taquilla);
    const m = new Decimal(p.monto);
    const traer = p.sentido === "TRAER";
    if (traer) {
      if (t.saldoFuerte(p.moneda).lt(m)) throw new Aviso(`La Caja Fuerte solo tiene ${dinero(t.saldoFuerte(p.moneda), p.moneda)}: no alcanza.`);
    } else exigirSaldo(t, p.moneda, m);
    const avisos = t.abierta ? [] : [`${t.nombre} está cerrada: al pasar la plata se le abre el turno en esa moneda.`];
    return {
      summary: `${traer ? `De la Caja Fuerte a ${t.nombre}` : `De ${t.nombre} a la Caja Fuerte`}: ${dinero(m, p.moneda)}`,
      details: {
        filas: [
          fila("Sale de", traer ? "Caja Fuerte" : t.nombre),
          fila("Entra a", traer ? t.nombre : "Caja Fuerte"),
          fila("Monto", dinero(m, p.moneda)),
          fila("Referencia", p.referencia),
          fila(`${t.nombre} pasa`, `de ${dinero(t.saldo(p.moneda), p.moneda)} a ${dinero(traer ? t.saldo(p.moneda).plus(m) : t.saldo(p.moneda).minus(m), p.moneda)}`),
        ],
        avisos,
      },
      calls: [{ method: "POST", path: `${rutaTaquilla(p.taquilla)}/caja-fuerte`, body: { monedaCodigo: p.moneda, monto: p.monto, sentido: p.sentido, referencia: p.referencia } }],
      firma: { sesion: t.abiertaEn },
    };
  },
});

// ---------- operación de ventanilla ----------
const NOMBRE_MEDIO = { EFECTIVO: "Efectivo", BANCOLOMBIA: "Bancolombia", OTROS: "Otros métodos" } as const;
const sinTapar = (max: number) => texto(max).refine((v) => !v.includes("•"), "Ese número viene oculto: pídeselo completo al dueño o déjalo vacío");

const operacionTaquilla = herramienta({
  name: "borrador_operacion_taquilla",
  etiqueta: "Preparando la operación de taquilla…",
  borrador: true,
  description: [
    "Prepara un ingreso o egreso de ventanilla en Taquilla (un cambio de moneda o un cobro). No guarda nada: el dueño debe tocar Confirmar.",
    "tipo es como en la pantalla de Taquilla: INGRESO = entra a la caja; EGRESO = sale de la caja. Si los dos lados son efectivo de la caja (ej. dólares por pesos),",
    "en INGRESO entra el monto y sale el resultado (se COMPRA la moneda del monto), y en EGRESO sale el monto y entra el resultado (se VENDE).",
    "medio BANCOLOMBIA u OTROS no mueve la caja. Si no está claro el tipo, la moneda, la tasa o la operación, pregunta antes.",
  ].join(" "),
  schema: z.strictObject({
    taquilla,
    tipo: z.enum(["INGRESO", "EGRESO"]),
    monto,
    moneda_monto: moneda,
    operacion,
    tasa: tasa.optional(),
    comision_pct: comision.optional(),
    moneda_resultado: moneda.optional().describe("Moneda del resultado; si no hay cambio, la misma del monto"),
    medio: z.enum(["EFECTIVO", "BANCOLOMBIA", "OTROS"]).default("EFECTIVO"),
    confirmada: z.boolean().default(false).describe("Solo INGRESO: true si ya se recibió la plata; false lo deja pendiente sin tocar la caja"),
    descripcion: texto(1000).optional(),
    cliente_nombre: texto(120).optional(),
    cliente_telefono: sinTapar(40).optional(),
    cliente_cedula: sinTapar(40).optional(),
  }),
  async run(p, ctx): Promise<Preparado> {
    const monedaResultado = p.moneda_resultado ?? p.moneda_monto;
    const cuenta = await calcularCambio(ctx, { ...p, moneda_resultado: monedaResultado });
    const cantidad = new Decimal(p.monto).toDecimalPlaces(decimalesDe(p.moneda_monto), Decimal.ROUND_HALF_UP);
    // El mismo criterio de la pantalla: qué lado de la operación es efectivo de la caja
    const ambos = enCaja(p.moneda_monto) && enCaja(monedaResultado) && p.moneda_monto !== monedaResultado;
    const lado = ambos ? "AMBOS" : enCaja(monedaResultado) ? "RESULTADO" : "MONTO";
    const signo = p.tipo === "INGRESO" ? 1 : -1;
    const efectos =
      lado === "AMBOS"
        ? [
            { codigo: p.moneda_monto as string, delta: cantidad.times(signo) },
            { codigo: monedaResultado as string, delta: cuenta.resultado.times(-signo) },
          ]
        : [lado === "RESULTADO" ? { codigo: monedaResultado as string, delta: cuenta.resultado.times(signo) } : { codigo: p.moneda_monto as string, delta: cantidad.times(signo) }];
    const efectivo = p.medio === "EFECTIVO";
    const aplica = p.tipo === "EGRESO" || p.confirmada;
    if (efectivo && efectos.some((e) => !enCaja(e.codigo))) {
      throw new Aviso("La caja de taquilla solo maneja pesos, dólares y euros. Si es por Bancolombia u otro método, dilo; si no, revisa las monedas.");
    }
    const t = await leerTaquilla(ctx, p.taquilla);
    if (efectivo && aplica) {
      exigirAbierta(t);
      for (const e of efectos) if (e.delta.lt(0)) exigirSaldo(t, e.codigo, e.delta.abs());
    }
    const movimiento = !efectivo
      ? `No mueve la caja (${NOMBRE_MEDIO[p.medio]})`
      : efectos.map((e) => `${e.delta.gt(0) ? "Entra" : "Sale"} ${dinero(e.delta.abs(), e.codigo)}`).join(" · ");
    const avisos: string[] = [];
    if (!aplica) avisos.push("Queda PENDIENTE: no suma a la caja hasta que se confirme el ingreso.");
    return {
      summary: `${p.tipo === "INGRESO" ? "Ingreso" : "Egreso"} en ${t.nombre}: ${cuenta.cuenta} (${NOMBRE_MEDIO[p.medio].toLowerCase()})`,
      details: {
        filas: [
          fila("Taquilla", t.nombre),
          fila("Tipo", p.tipo === "INGRESO" ? "Ingreso" : "Egreso"),
          fila("Monto", dinero(cantidad, p.moneda_monto)),
          ...(p.tasa ? [fila(p.operacion === "dividir" ? "Dividido por" : "Tasa", numero(p.tasa))] : []),
          ...(p.comision_pct ? [fila("Comisión", `${numero(p.comision_pct)} %`)] : []),
          fila("Resultado", cuenta.texto),
          fila("Medio", NOMBRE_MEDIO[p.medio]),
          fila("En la caja", aplica ? movimiento : "Nada todavía"),
          ...(p.cliente_nombre ? [fila("Cliente", p.cliente_nombre)] : []),
          ...(p.cliente_telefono ? [fila("Teléfono", p.cliente_telefono)] : []),
          ...(p.cliente_cedula ? [fila("Cédula", `•••${p.cliente_cedula.replace(/\D/g, "").slice(-4)}`)] : []),
          ...(p.descripcion ? [fila("Descripción", p.descripcion)] : []),
        ],
        avisos,
      },
      calls: [
        {
          method: "POST",
          path: `${rutaTaquilla(p.taquilla)}/operaciones`,
          body: {
            tipo: p.tipo,
            cantidad: p.monto,
            monedaOperacion: p.moneda_monto,
            tasa: p.tasa,
            dividir: p.tasa ? p.operacion === "dividir" : undefined,
            comisionPct: p.comision_pct,
            monedaResultado,
            cajaLado: lado,
            medio: p.medio,
            descripcion: p.descripcion,
            clienteNombre: p.cliente_nombre,
            clienteTelefono: p.cliente_telefono,
            clienteCedula: p.cliente_cedula,
            confirmada: p.tipo === "INGRESO" ? p.confirmada : undefined,
          },
        },
      ],
      firma: efectivo && aplica ? { sesion: t.abiertaEn } : null,
    };
  },
});

export const BORRADORES: Herramienta[] = [cambiarTasa, gasto, deuda, cajaTaquilla, cajaFuerteTaquilla, operacionTaquilla];
