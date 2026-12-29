/** Las consultas: solo leen (GET) y devuelven nada más que lo necesario para contestar. */
import Decimal from "decimal.js";
import { z } from "zod/v4";
import { ahoraBogota, dinero, fechaHora, hoyBogota, numero, plano, porMoneda } from "../textos";
import {
  Aviso, MODULOS, absoluto, fecha, herramienta, lecturaSaldo, lista, moneda, monedaCaja, nombreTasa, pagina, paginar, porPagina,
  rutaTaquilla, saldoTexto, taquilla, texto, type Ctx, type Herramienta,
} from "./base";

const MEDIOS: Record<string, string> = { EFECTIVO: "efectivo", BANCOLOMBIA: "Bancolombia (no mueve la caja)", OTROS: "otros métodos (no mueve la caja)" };
const esCero = (v: unknown) => new Decimal((v as string | null) ?? 0).isZero();
const paginaLarga = z.number().int().min(5).max(50).default(20).describe("Filas por página (5 a 50)");
const consulta = (ruta: string, params: Record<string, unknown>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  return q.size ? `${ruta}?${q}` : ruta;
};
/** Una parte que falla no tumba el resto del resumen. */
async function parte<T>(leer: () => Promise<T>): Promise<T | { no_disponible: string }> {
  try {
    return await leer();
  } catch (e) {
    return { no_disponible: (e as Error).message };
  }
}

const saldos = (s: unknown) => {
  const con = lista<any>(s).filter((x) => !esCero(x.monto));
  return con.length ? con.map((x) => dinero(x.monto, x.codigo ?? x.moneda_codigo)).join(" · ") : "en cero";
};
const caja = (c: any) => ({
  nombre: c.nombre,
  tipo: c.tipo === "FUERTE" ? "caja fuerte" : c.tipo === "BANCO" ? "cuenta de banco" : "taquilla",
  saldos: saldos(c.saldos),
});
const tasas = (t: any) =>
  t ? { actualizada: fechaHora(t.actualizado), por: t.por, valores: Object.entries(t.valores ?? {}).map(([k, v]) => `${nombreTasa(k)}: ${v}`) } : "sin tasa cargada";

const porPagarResumen = (pendientes: any[]) => ({
  confirmadas_listas_para_retirar: porMoneda(pendientes.filter((p) => p.estado_confirmacion !== "EN_PROCESO"), (p) => p.moneda_codigo, (p) => p.monto),
  en_proceso_sin_confirmar: porMoneda(pendientes.filter((p) => p.estado_confirmacion === "EN_PROCESO"), (p) => p.moneda_codigo, (p) => p.monto),
});

function operacion(o: any) {
  let cuenta = dinero(o.total, o.moneda_codigo);
  if (o.resultado != null && o.moneda_operacion && o.moneda_resultado) {
    const conCambio = !!o.tasa || !!(o.comision_pct && !esCero(o.comision_pct)) || o.moneda_operacion !== o.moneda_resultado;
    cuenta = dinero(o.cantidad, o.moneda_operacion);
    if (o.tasa) cuenta += ` ${o.divide ? "÷" : "×"} ${numero(o.tasa)}`;
    if (o.comision_pct && !esCero(o.comision_pct)) cuenta += ` − ${numero(o.comision_pct)}%`;
    if (conCambio) cuenta += ` = ${dinero(o.resultado, o.moneda_resultado)}`;
  }
  return {
    fecha: fechaHora(o.created_at),
    tipo: o.tipo,
    cliente: o.cliente_nombre ?? undefined,
    cuenta,
    medio: MEDIOS[o.medio] ?? o.medio,
    descripcion: o.descripcion ?? undefined,
    estado: o.estado,
    registro: o.usuario_nombre,
  };
}

const movimientoCaja = (m: any) => ({
  fecha: fechaHora(m.fecha),
  tipo: m.tipo,
  monto: dinero(m.monto, m.codigo),
  cliente: m.cliente ?? undefined,
  concepto: m.concepto,
  registro: m.usuario,
});

const cuentaDeCliente = (c: any) => ({
  cuenta_id: c.id,
  donde: MODULOS[c.modulo] ?? c.modulo,
  canal: c.canal_nombre,
  moneda: c.moneda_codigo,
  referencia: c.referencia || undefined,
  saldo: saldoTexto(String(c.saldo_actual), c.modulo, c.moneda_codigo),
  sumado_hoy: esCero(c.vendido_hoy) ? undefined : dinero(c.vendido_hoy, c.moneda_codigo),
  restado_hoy: esCero(c.abonado_hoy) ? undefined : dinero(absoluto(String(c.abonado_hoy)), c.moneda_codigo),
  ultimo_movimiento: fechaHora(c.ultimo_movimiento),
});

async function cuentas(ctx: Ctx, params: Record<string, unknown>) {
  return lista<any>(await ctx.get(consulta("/api/cuentas-corrientes", params)));
}

const VISTA: Record<string, string> = { CORRIENTE: "corrientes", POR_COBRAR: "cobrar", POR_PAGAR: "pagar", CAJA: "cajas" };

export const CONSULTAS: Herramienta[] = [
  herramienta({
    name: "resumen_del_dia",
    etiqueta: "Mirando cómo va el día…",
    description:
      "Foto general de hoy: taquillas (abiertas y cuánto tienen), lo que hay por pagar a clientes, solicitudes de WhatsApp pendientes, la tasa del día y los saldos de caja fuerte y bancos. Úsala cuando pregunte cómo va el día o el negocio.",
    schema: z.strictObject({}),
    async run(_p, ctx) {
      const [taquillas, porPagar, solicitudes, tasaDelDia, otrasCajas] = await Promise.all([
        parte(async () =>
          lista<any>(await ctx.get("/api/taquillas"))
            .filter((t) => t.activo)
            .map((t) => ({ numero: t.numero, nombre: t.nombre, abierta: t.abierta, saldos: saldos(t.saldos) }))
        ),
        parte(async () => porPagarResumen(lista((await ctx.get("/api/taquilla")).pendientes))),
        parte(() => ctx.get<Record<string, number>>("/api/solicitudes-wa/contador")),
        parte(async () => tasas((await ctx.get("/api/tasas/tablero")).actual)),
        parte(async () => lista<any>(await ctx.get("/api/cajas/tablero")).filter((c) => c.activo !== false && c.tipo !== "FISICA").map(caja)),
      ]);
      return { ahora: ahoraBogota(), taquillas, por_pagar_a_clientes: porPagar, solicitudes_whatsapp_pendientes: Object.keys(solicitudes).length ? solicitudes : "ninguna", tasa_del_dia: tasaDelDia, caja_fuerte_y_bancos: otrasCajas };
    },
  }),

  herramienta({
    name: "estado_taquilla",
    etiqueta: "Revisando la taquilla…",
    description:
      "Una taquilla ahora: si está abierta, cuánto debe haber en la caja por moneda, entradas y salidas, último cuadre, lo pagado, lo pendiente por pagar y las operaciones de ventanilla de la sesión (items).",
    schema: z.strictObject({ taquilla, pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      const d = await ctx.get(rutaTaquilla(p.taquilla));
      const transferido = (x: any) => lista<any>(x?.totales).map((t) => dinero(t.total, t.codigo));
      return {
        taquilla: d.caja?.nombre,
        sesion: d.sesion?.abierta ? { abierta: true, desde: fechaHora(d.sesion.abierta_en), abrio: d.sesion.abierta_por } : { abierta: false },
        caja: lista<any>(d.caja?.saldos).map((s) => ({
          moneda: s.codigo,
          debe_haber: dinero(s.monto, s.codigo),
          abrio_con: s.inicial != null ? dinero(s.inicial, s.codigo) : null,
          entradas: dinero(s.entradas, s.codigo),
          salidas: dinero(s.salidas, s.codigo),
        })),
        caja_fuerte: saldos(d.cajaFuerte?.saldos),
        pagado_por_bancolombia: transferido(d.pagosBancolombia),
        pagado_por_otros_metodos: transferido(d.pagosOtros),
        por_pagar: porPagarResumen(lista(d.pendientes)),
        pagado_en_la_sesion: porMoneda(lista<any>(d.pagadasHoy), (x) => x.moneda_codigo, (x) => x.monto),
        ultimo_cuadre: d.ultimoCierre
          ? {
              cerrada: fechaHora(d.ultimoCierre.cerrada_en),
              por: d.ultimoCierre.por,
              monedas: lista<any>(d.ultimoCierre.monedas).map((m) => ({
                moneda: m.codigo,
                contado: m.saldo_real != null ? dinero(m.saldo_real, m.codigo) : null,
                diferencia: m.diferencia != null ? dinero(m.diferencia, m.codigo) : null,
              })),
            }
          : null,
        movimientos_de_otros_modulos: lista(d.deOtrosModulos).length,
        ...paginar(lista<any>(d.operaciones).map(operacion), p),
      };
    },
  }),

  herramienta({
    name: "historial_taquilla",
    etiqueta: "Buscando en el historial de taquilla…",
    description:
      "Historial de una taquilla entre dos fechas (por defecto hoy). ver: cierres (cuadres y diferencias), entregas (pagos a clientes), confirmadas (transferencias confirmadas) u operaciones (ventanilla).",
    schema: z.strictObject({
      taquilla,
      desde: fecha.optional(),
      hasta: fecha.optional(),
      ver: z.enum(["cierres", "entregas", "confirmadas", "operaciones"]).default("cierres"),
      pagina,
      por_pagina: porPagina,
    }),
    async run(p, ctx) {
      const desde = p.desde ?? p.hasta ?? hoyBogota();
      const hasta = p.hasta ?? (p.desde ? hoyBogota() : desde);
      if (desde > hasta) throw new Aviso("La fecha inicial es posterior a la final.");
      const d = await ctx.get(consulta(`${rutaTaquilla(p.taquilla)}/historial`, { desde, hasta }));
      const items: unknown[] =
        p.ver === "cierres"
          ? lista<any>(d.cierres).map((c) => ({
              abierta: fechaHora(c.abierta_en),
              cerrada: fechaHora(c.cerrada_en),
              abrio: c.abrio,
              entregas: c.entregas,
              operaciones: c.operaciones,
              monedas: lista<any>(c.monedas).map((m) => ({
                moneda: m.codigo,
                esperado: m.esperado != null ? dinero(m.esperado, m.codigo) : null,
                contado: m.contado != null ? dinero(m.contado, m.codigo) : null,
                diferencia: m.diferencia != null ? dinero(m.diferencia, m.codigo) : null,
              })),
            }))
          : p.ver === "entregas"
            ? lista<any>(d.entregas).map((e) => ({ fecha: fechaHora(e.pagado_en), cliente: e.cliente_nombre, monto: dinero(e.monto, e.moneda_codigo), como: MEDIOS[e.pagado_medio] ?? e.pagado_medio, pago: e.pagado_por_nombre }))
            : p.ver === "confirmadas"
              ? lista<any>(d.confirmadas).map((c) => ({ fecha: fechaHora(c.confirmado_en), cliente: c.cliente_nombre, monto: dinero(c.monto, c.moneda_codigo), descripcion: c.descripcion, confirmo: c.confirmado_por_nombre }))
              : lista<any>(d.operaciones).map(operacion);
      return {
        desde,
        hasta,
        entregado_en_total: lista<any>(d.totalesEntregas).map((t) => ({ como: t.medio, total: dinero(t.total, t.codigo), cantidad: t.cantidad })),
        ...paginar(items, p),
      };
    },
  }),

  herramienta({
    name: "movimientos_caja_taquilla",
    etiqueta: "Revisando los movimientos de la caja…",
    description: "Todo lo que entró y salió de la caja de una taquilla (el libro), del más reciente al más viejo. Permite buscar por cliente o referencia.",
    schema: z.strictObject({
      taquilla,
      moneda: monedaCaja.optional(),
      tipo: z.enum(["INGRESO", "EGRESO"]).optional(),
      buscar: texto(100).optional().describe("Cliente, referencia o concepto"),
      pagina,
      por_pagina: paginaLarga,
    }),
    async run(p, ctx) {
      const d = await ctx.get(consulta(`${rutaTaquilla(p.taquilla)}/movimientos-caja`, { moneda: p.moneda, tipo: p.tipo, buscar: p.buscar, pagina: p.pagina, porPagina: p.por_pagina }));
      return { total: d.paginacion?.total, pagina: d.paginacion?.pagina, paginas: d.paginacion?.paginas, items: lista(d.movimientos).map(movimientoCaja) };
    },
  }),

  herramienta({
    name: "saldos_de_cajas",
    etiqueta: "Sumando los saldos de las cajas…",
    description: "Cuánto hay en cada caja del negocio (taquillas, caja fuerte y cuentas de banco) y el total por moneda.",
    schema: z.strictObject({}),
    async run(_p, ctx) {
      const todas = lista<any>(await ctx.get("/api/cajas/tablero")).filter((c) => c.activo !== false);
      const todos = todas.flatMap((c) => lista<any>(c.saldos)).filter((s) => !esCero(s.monto));
      return { total_por_moneda: porMoneda(todos, (s) => s.moneda_codigo, (s) => s.monto).map(({ moneda, total }) => ({ moneda, total })), items: todas.map(caja) };
    },
  }),

  herramienta({
    name: "caja_fuerte",
    etiqueta: "Abriendo la caja fuerte…",
    description: "La Caja Fuerte: cuánto hay, cuánto entró y salió hoy, y sus movimientos (items).",
    schema: z.strictObject({
      moneda: monedaCaja.optional(),
      tipo: z.enum(["INGRESO", "EGRESO"]).optional(),
      buscar: texto(100).optional(),
      pagina,
      por_pagina: paginaLarga,
    }),
    async run(p, ctx) {
      const d = await ctx.get(consulta("/api/caja-fuerte", { moneda: p.moneda, tipo: p.tipo, buscar: p.buscar, pagina: p.pagina, porPagina: p.por_pagina }));
      return {
        saldos: lista<any>(d.saldos).map((s) => ({ moneda: s.codigo, hay: dinero(s.monto, s.codigo), entro_hoy: dinero(s.entroHoy, s.codigo), salio_hoy: dinero(s.salioHoy, s.codigo) })),
        total: d.paginacion?.total,
        pagina: d.paginacion?.pagina,
        paginas: d.paginacion?.paginas,
        items: lista(d.movimientos).map(movimientoCaja),
      };
    },
  }),

  herramienta({
    name: "tasas_del_dia",
    etiqueta: "Mirando la tasa del día…",
    description: "El tablero de tasas vigente (lo que se le cobra y se le paga al cliente), con la clave de cada casilla y lo que valía antes si cambió.",
    schema: z.strictObject({}),
    async run(_p, ctx) {
      const d = await ctx.get("/api/tasas/tablero");
      if (!d.actual) return { aviso: "Todavía no hay tasa cargada." };
      return {
        actualizada: fechaHora(d.actual.actualizado),
        por: d.actual.por,
        items: Object.entries<string>(d.actual.valores ?? {}).map(([clave, valor]) => ({
          clave,
          nombre: nombreTasa(clave),
          valor,
          antes: d.anterior?.valores?.[clave] && d.anterior.valores[clave] !== valor ? d.anterior.valores[clave] : undefined,
        })),
      };
    },
  }),

  herramienta({
    name: "historial_tasas",
    etiqueta: "Buscando tasas anteriores…",
    description: "Los últimos cambios del tablero de tasas. Con 'clave' devuelve solo esa casilla.",
    schema: z.strictObject({
      clave: z.string().regex(/^[a-z0-9.-]{1,40}$/).optional().describe("Clave de la casilla, como la devuelve tasas_del_dia"),
      limite: z.number().int().min(1).max(30).default(10),
    }),
    async run(p, ctx) {
      const d = lista<any>(await ctx.get("/api/tasas/tablero/historial"));
      return {
        items: d.slice(0, p.limite).map((h) => ({
          fecha: fechaHora(h.actualizado),
          por: h.por,
          ...(p.clave
            ? { casilla: nombreTasa(p.clave), valor: h.valores?.[p.clave] ?? null }
            : { valores: Object.entries(h.valores ?? {}).map(([k, v]) => `${nombreTasa(k)}: ${v}`) }),
        })),
      };
    },
  }),

  herramienta({
    name: "tasas_externas",
    etiqueta: "Consultando tasas de afuera…",
    description: "Referencias de mercado, no las del negocio: la TRM de Colombia y las tasas de Venezuela (oficial y paralelo).",
    schema: z.strictObject({}),
    async run(_p, ctx) {
      const [trm, externas] = await Promise.all([
        parte(async () => {
          const d = await ctx.get("/api/tasas/trm-colombia");
          return { valor: d.actual?.valor ?? null, fecha: d.actual?.fechaActualizacion?.slice(0, 10) ?? null, cambio_1_dia_pct: d.variacionDiaAnteriorPct, cambio_7_dias_pct: d.variacion7dPct };
        }),
        parte(async () => lista<any>(await ctx.get("/api/tasas/externas")).map((t) => ({ fuente: t.fuente, moneda: t.moneda, compra: t.compra, venta: t.venta, promedio: t.promedio }))),
      ]);
      return { trm_colombia: trm, venezuela: externas };
    },
  }),

  herramienta({
    name: "buscar_cliente",
    etiqueta: "Buscando al cliente…",
    description:
      "Busca clientes por nombre, cédula, teléfono o referencia de transferencia. Devuelve cada cliente con sus cuentas y saldos (tercero_id y cuenta_id sirven para las demás herramientas). Si hay varios parecidos, pregunta cuál es.",
    schema: z.strictObject({ buscar: z.string().trim().min(2).max(80) }),
    async run(p, ctx) {
      const [conCuenta, fichas] = await Promise.all([
        cuentas(ctx, { buscar: p.buscar }),
        parte(async () => lista<any>(await ctx.get(consulta("/api/terceros", { buscar: p.buscar })))),
      ]);
      const clientes = new Map<number, any>();
      const alta = (id: number, datos: { nombre: unknown; telefono: unknown; cedula: unknown }) => {
        let c = clientes.get(id);
        if (!c) clientes.set(id, (c = { tercero_id: id, ...datos, cuentas: [] }));
        return c;
      };
      for (const c of conCuenta) {
        const cliente = alta(c.tercero_id, { nombre: c.tercero_nombre, telefono: c.tercero_telefono, cedula: c.tercero_identificacion });
        if (cliente.cuentas.length < 8) {
          cliente.cuentas.push({
            ...cuentaDeCliente(c),
            encontrado_en: c.movimiento_coincide ? `movimiento del ${fechaHora(c.movimiento_coincide.fecha)}: ${c.movimiento_coincide.descripcion}` : undefined,
          });
        }
      }
      if (Array.isArray(fichas)) for (const t of fichas) alta(t.id, { nombre: t.nombre, telefono: t.telefono, cedula: t.identificacion });
      const todos = [...clientes.values()];
      return { encontrados: todos.length, mostrando: Math.min(todos.length, 15), items: todos.slice(0, 15) };
    },
  }),

  herramienta({
    name: "cuentas_del_cliente",
    etiqueta: "Revisando las cuentas del cliente…",
    description: "Todas las cuentas de un cliente (Cuentas Corrientes, por Cobrar, por Pagar y Confirmaciones) con sus saldos. Necesita el tercero_id de buscar_cliente.",
    schema: z.strictObject({ tercero_id: z.number().int().positive() }),
    async run(p, ctx) {
      const filas = await cuentas(ctx, { terceroId: p.tercero_id });
      if (!filas.length) return { aviso: "Ese cliente no tiene cuentas abiertas.", items: [] };
      return { nombre: filas[0].tercero_nombre, telefono: filas[0].tercero_telefono, cedula: filas[0].tercero_identificacion, items: filas.map(cuentaDeCliente) };
    },
  }),

  herramienta({
    name: "estado_de_cuenta",
    etiqueta: "Armando el estado de cuenta…",
    description:
      "El estado de una cuenta: saldo, sumas y restas del período y sus movimientos del más reciente al más viejo (items). Necesita el cuenta_id. Sin fechas trae todo.",
    schema: z.strictObject({ cuenta_id: z.number().int().positive(), desde: fecha.optional(), hasta: fecha.optional(), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      if (p.desde && p.hasta && p.desde > p.hasta) throw new Aviso("La fecha inicial es posterior a la final.");
      const d = await ctx.get(consulta(`/api/cuentas-corrientes/${p.cuenta_id}/estado-cuenta`, { desde: p.desde, hasta: p.hasta }));
      const modulo: string = d.cuenta.modulo;
      const codigo: string = d.cuenta.moneda_codigo;
      const conSigno = (v: string) => `${String(v).startsWith("-") ? "−" : "+"}${dinero(absoluto(String(v)), codigo)}`;
      const movimientos = lista<any>(d.movimientos)
        .map((m) => ({
          fecha: fechaHora(m.fecha),
          descripcion: m.descripcion,
          cantidad: m.cantidad_base != null ? numero(absoluto(String(m.cantidad_base))) + (m.moneda_base_codigo ? ` ${m.moneda_base_codigo}` : "") : undefined,
          tasa: m.tasa != null ? numero(m.tasa) : undefined,
          monto: conSigno(m.monto),
          saldo_despues: saldoTexto(String(m.total), modulo, codigo),
          anulado: m.anulado || undefined,
          estado: m.estado_confirmacion ?? undefined,
          retirado: fechaHora(m.pagado_en) ?? undefined,
          registro: m.usuario_nombre,
        }))
        .reverse();
      return {
        cliente: d.cuenta.tercero_nombre,
        donde: MODULOS[modulo] ?? modulo,
        canal: d.cuenta.canal_nombre,
        moneda: codigo,
        saldo_hoy: saldoTexto(String(d.cuenta.saldo_actual), modulo, codigo),
        periodo: { desde: p.desde ?? "el principio", hasta: p.hasta ?? "hoy" },
        saldo_antes_del_periodo: p.desde ? saldoTexto(String(d.saldoAnterior), modulo, codigo) : undefined,
        saldo_al_final_del_periodo: saldoTexto(String(d.saldoFinal), modulo, codigo),
        sumas: dinero(d.sumas, codigo),
        restas: dinero(absoluto(String(d.abonos)), codigo),
        por_retirar: lista<any>(d.porPagar).length
          ? porMoneda(lista<any>(d.porPagar), () => codigo, (x) => x.monto)
          : undefined,
        ...paginar(movimientos, p),
      };
    },
  }),

  herramienta({
    name: "quien_debe",
    etiqueta: "Sacando las cuentas…",
    description:
      "Quién le debe al negocio (me_deben) o a quién se le debe (yo_debo), con el total por moneda y la lista de mayor a menor. 'donde' filtra por módulo.",
    schema: z.strictObject({
      lado: z.enum(["me_deben", "yo_debo"]),
      donde: z.enum(["TODOS", "CORRIENTE", "POR_COBRAR", "POR_PAGAR", "CAJA"]).default("TODOS").describe("CORRIENTE, POR_COBRAR, POR_PAGAR, CAJA (Confirmaciones) o TODOS"),
      moneda: moneda.optional(),
      pagina,
      por_pagina: porPagina,
    }),
    async run(p, ctx) {
      const filas = await cuentas(ctx, p.donde === "TODOS" ? {} : { vista: VISTA[p.donde] });
      const elegidas = filas.filter((c) => {
        if (p.moneda && c.moneda_codigo !== p.moneda) return false;
        const l = lecturaSaldo(String(c.saldo_actual), c.modulo);
        return p.lado === "me_deben" ? l === "te_debe" || l === "pagado_de_mas" : l === "le_debes";
      });
      const cuanto = (c: any) => absoluto(String(c.saldo_actual));
      elegidas.sort((a, b) => a.moneda_codigo.localeCompare(b.moneda_codigo) || new Decimal(cuanto(b)).cmp(cuanto(a)));
      return {
        total_por_moneda: porMoneda(elegidas, (c) => c.moneda_codigo, cuanto),
        ...paginar(
          elegidas.map((c) => ({
            cliente: c.tercero_nombre,
            tercero_id: c.tercero_id,
            cuenta_id: c.id,
            donde: MODULOS[c.modulo] ?? c.modulo,
            canal: c.canal_nombre,
            monto: dinero(cuanto(c), c.moneda_codigo),
            ultimo_movimiento: fechaHora(c.ultimo_movimiento),
          })),
          p
        ),
      };
    },
  }),

  herramienta({
    name: "confirmaciones_por_pagar",
    etiqueta: "Revisando lo que hay por pagar…",
    description: "Lo que está pendiente de entregar a clientes en taquilla (Confirmaciones): cuánto por moneda y cada uno. Se puede filtrar por nombre.",
    schema: z.strictObject({
      buscar: texto(80).optional().describe("Parte del nombre del cliente"),
      estado: z.enum(["todas", "confirmadas", "en_proceso"]).default("todas"),
      pagina,
      por_pagina: porPagina,
    }),
    async run(p, ctx) {
      const busca = plano(p.buscar);
      const filas = lista<any>((await ctx.get("/api/taquilla")).pendientes).filter(
        (x) =>
          (!busca || plano(x.cliente_nombre).includes(busca)) &&
          (p.estado === "todas" || (p.estado === "en_proceso") === (x.estado_confirmacion === "EN_PROCESO"))
      );
      return {
        totales: porPagarResumen(filas),
        ...paginar(
          filas.map((x) => ({
            cliente: x.cliente_nombre,
            monto: dinero(x.monto, x.moneda_codigo),
            canal: x.canal_nombre,
            estado: x.estado_confirmacion === "EN_PROCESO" ? "en proceso, sin confirmar" : "confirmada",
            fecha: fechaHora(x.fecha),
            confirmada: fechaHora(x.confirmado_en) ?? undefined,
            descripcion: x.descripcion,
            cuenta_destino: x.cuenta_destino ?? undefined,
          })),
          p
        ),
      };
    },
  }),

  herramienta({
    name: "capital",
    etiqueta: "Mirando el capital…",
    description: "El capital del negocio: lo que hay en cajas y bancos, lo que se debe por confirmaciones y los últimos cuadres guardados del capital.",
    schema: z.strictObject({ cuadres: z.number().int().min(1).max(20).default(5) }),
    async run(p, ctx) {
      const [sistema, cuadres] = await Promise.all([ctx.get("/api/capital/sistema"), ctx.get("/api/capital/cuadres")]);
      return {
        cajas: lista<any>(sistema.cajas).map((c) => ({ nombre: c.nombre, saldos: saldos(c.saldos) })),
        bancos: lista<any>(sistema.bancos).map((b) => ({ nombre: b.nombre, saldos: saldos(b.saldos) })),
        confirmaciones_por_pagar: lista<any>(sistema.confirmacionesPorPagar).map((x) => ({ total: dinero(x.total, x.codigo), cantidad: x.cantidad })),
        clientes_sin_retirar: lista(sistema.sinRetirar).length,
        items: lista<any>(cuadres)
          .slice(0, p.cuadres)
          .map((c) => ({
            fecha: fechaHora(c.created_at),
            capital_en_pesos: dinero(c.capital_cop, "COP"),
            capital_en_divisas: dinero(c.capital_divisa, "USD"),
            divisas_en_pesos: dinero(c.capital_divisa_cop, "COP"),
            nota: c.nota ?? undefined,
            guardo: c.usuario_nombre,
          })),
      };
    },
  }),

  herramienta({
    name: "gastos_del_mes",
    etiqueta: "Revisando los gastos…",
    description: "Los gastos de un mes (por defecto el actual), con totales por moneda y por categoría.",
    schema: z.strictObject({
      periodo: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Mes en formato AAAA-MM").optional(),
      estado: z.enum(["PENDIENTE", "PAGADO"]).optional(),
      pagina,
      por_pagina: porPagina,
    }),
    async run(p, ctx) {
      const periodo = p.periodo ?? hoyBogota().slice(0, 7);
      const filas = lista<any>(await ctx.get(consulta("/api/gastos", { periodo }))).filter((g) => !p.estado || g.estado === p.estado);
      const montos = filas.flatMap((g) => [
        { g, moneda: "COP", monto: g.monto_cop },
        { g, moneda: "USD", monto: g.monto_usd },
      ]).filter((x) => x.monto != null && !esCero(x.monto));
      const porCategoria = [...new Set(filas.map((g) => g.categoria as string))].map((categoria) => ({
        categoria,
        total: porMoneda(montos.filter((x) => x.g.categoria === categoria), (x) => x.moneda, (x) => x.monto).map((t) => t.total),
      }));
      return {
        periodo,
        totales: porMoneda(montos, (x) => x.moneda, (x) => x.monto),
        por_categoria: porCategoria,
        ...paginar(
          filas.map((g) => ({
            categoria: g.categoria,
            descripcion: g.descripcion,
            pesos: g.monto_cop != null && !esCero(g.monto_cop) ? dinero(g.monto_cop, "COP") : undefined,
            dolares: g.monto_usd != null && !esCero(g.monto_usd) ? dinero(g.monto_usd, "USD") : undefined,
            estado: g.estado,
            fecha: fechaHora(g.fecha) ?? undefined,
            caja: g.caja_nombre ?? undefined,
          })),
          p
        ),
      };
    },
  }),

  herramienta({
    name: "rendimiento_del_dia",
    etiqueta: "Viendo quién hizo qué…",
    description: "Lo que hizo cada empleado en un día (por defecto hoy): confirmaciones, pagos, operaciones de ventanilla y movimientos de cuentas.",
    schema: z.strictObject({ dia: fecha.optional() }),
    async run(p, ctx) {
      const d = await ctx.get(consulta("/api/reportes/rendimiento", { dia: p.dia }));
      const montos = (l: unknown) => lista<any>(l).map((x) => dinero(x.total, x.codigo));
      return {
        dia: d.dia,
        items: lista<any>(d.empleados).map((e) => ({
          nombre: e.nombre,
          rol: e.rol,
          confirmaciones: { cantidad: e.confirmaciones.cantidad, montos: montos(e.confirmaciones.porMoneda) },
          pagadas: { cantidad: e.pagadas.cantidad, montos: montos(e.pagadas.porMoneda) },
          ventanilla: { cantidad: e.ventanilla.cantidad, ingresos: montos(e.ventanilla.ingresos), egresos: montos(e.ventanilla.egresos) },
          movimientos_cuentas_corrientes: e.cuentasCorrientes,
          movimientos_cuentas_por_cobrar: e.cuentasPorCobrar,
        })),
      };
    },
  }),

  herramienta({
    name: "clientes_frecuentes",
    etiqueta: "Buscando los clientes que más vienen…",
    description: "Los clientes que más vienen a Confirmaciones, contando TODO el historial (no se puede filtrar por fechas).",
    schema: z.strictObject({ limite: z.number().int().min(1).max(50).default(10) }),
    async run(p, ctx) {
      const d = lista<any>(await ctx.get("/api/reportes/clientes-frecuentes"));
      return {
        periodo: "todo el historial",
        items: d.slice(0, p.limite).map((c) => ({
          cliente: c.nombre,
          tercero_id: c.tercero_id,
          confirmaciones: c.confirmaciones,
          dias_que_vino: c.dias,
          ultima_vez: fechaHora(c.ultima),
          totales: lista<any>(c.totales).map((t) => dinero(t.total, t.codigo)),
        })),
      };
    },
  }),

  herramienta({
    name: "solicitudes_pendientes",
    etiqueta: "Revisando las solicitudes…",
    description: "Solicitudes sin atender. origen whatsapp: lo que piden los clientes por WhatsApp; por_confirmar: transacciones que esperan confirmación.",
    schema: z.strictObject({ origen: z.enum(["whatsapp", "por_confirmar"]).default("whatsapp"), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      if (p.origen === "whatsapp") {
        const filas = lista<any>(await ctx.get("/api/solicitudes-wa?estado=PENDIENTE"));
        return paginar(
          filas.map((s) => ({
            tipo: s.tipo,
            cliente: s.cliente ?? s.nombre_guardado ?? s.nombre,
            telefono: s.telefono,
            pide: String(s.texto ?? "").slice(0, 300),
            desde: fechaHora(s.created_at),
          })),
          p
        );
      }
      const filas = lista<any>(await ctx.get("/api/transacciones/solicitudes"));
      return paginar(
        filas.map((t) => ({
          tipo: t.tipo,
          cliente: t.tercero_nombre ?? undefined,
          monto: dinero(t.monto_origen, t.moneda_codigo),
          recibe: t.monto_destino != null && t.moneda_destino_codigo ? dinero(t.monto_destino, t.moneda_destino_codigo) : undefined,
          caja: t.caja_nombre,
          registro: t.creado_por_nombre,
          desde: fechaHora(t.created_at),
          nota: t.observacion ?? undefined,
        })),
        p
      );
    },
  }),
];
