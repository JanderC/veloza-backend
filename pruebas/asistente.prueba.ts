// Pruebas de la asistente. No tocan la base de datos ni la API real: la base es un doble en memoria
// y las variables de entorno son inventadas.   →  npm run test:asistente
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// Antes de cargar nada del servidor: en una carpeta sin .env, para que dotenv no traiga el de verdad
process.chdir(os.tmpdir());
Object.assign(process.env, {
  DATABASE_URL: "postgres://nadie@127.0.0.1:1/nada",
  JWT_SECRET: "prueba",
});
delete process.env.ASSISTANT_USER_IDS;

const SRC = path.join(__dirname, "..", "src");
const usuarios = new Map<number, { nombre: string; rol: string; activo: boolean }>([
  [5, { nombre: "Jander", rol: "ADMIN", activo: true }],
  [7, { nombre: "david veloza", rol: "ADMIN", activo: true }],
  [1, { nombre: "Otra admin", rol: "ADMIN", activo: true }],
  [2, { nombre: "Asesor", rol: "ASESOR", activo: true }],
  [3, { nombre: "Cajero", rol: "CAJERO", activo: true }],
]);
const consultas: string[] = [];
const archivoPool = require.resolve(path.join(SRC, "db", "pool"));
require.cache[archivoPool] = {
  id: archivoPool,
  filename: archivoPool,
  loaded: true,
  exports: {
    pool: {
      query: async (sql: string, p?: number[]) => {
        consultas.push(sql);
        const u = usuarios.get(p?.[0] ?? -1);
        return { rows: u ? [u] : [] };
      },
    },
  },
} as unknown as NodeJS.Module;

// ---------- las tablas de la asistente, en memoria ----------
type Fila = { id: string; user_id: number; conversation_id: string; tool: string; summary: string; request: any; status: string; result: any; created_at: Date };
const tablas = { listas: true, borradores: [] as Fila[], mensajes: [] as { id: string; userId: number; ok?: boolean }[], auditoria: [] as any[] };
const copia = <T>(x: T): T => JSON.parse(JSON.stringify(x ?? null));
const vencido = (d: { created_at: Date | string }) => Date.now() - new Date(d.created_at).getTime() > 30 * 60_000;
const archivoDb = require.resolve(path.join(SRC, "services", "assistant", "db"));
require.cache[archivoDb] = {
  id: archivoDb,
  filename: archivoDb,
  loaded: true,
  exports: {
    MINUTOS_BORRADOR: 30,
    vencido,
    tablasListas: async () => tablas.listas,
    abrirMensaje: async (userId: number, _conv: string, limite: number) => {
      if (tablas.mensajes.filter((m) => m.userId === userId).length >= limite) return null;
      const id = String(tablas.mensajes.length + 1);
      tablas.mensajes.push({ id, userId });
      return id;
    },
    cerrarMensaje: async (id: string, _uso: unknown, ok: boolean) => {
      const m = tablas.mensajes.find((x) => x.id === id);
      if (m) m.ok = ok;
    },
    crearBorrador: async (d: { userId: number; conversationId: string; tool: string; summary: string; request: unknown }) => {
      const f: Fila = { id: String(tablas.borradores.length + 1), user_id: d.userId, conversation_id: d.conversationId, tool: d.tool, summary: d.summary, request: copia(d.request), status: "PENDIENTE", result: null, created_at: new Date() };
      tablas.borradores.push(f);
      return { ...f };
    },
    borrador: async (id: string, userId: number) => tablas.borradores.find((b) => b.id === id && b.user_id === userId) ?? null,
    // como el UPDATE ... WHERE status = 'PENDIENTE': mirar y marcar sin nada en medio
    tomarBorrador: async (id: string, userId: number) => {
      const b = tablas.borradores.find((x) => x.id === id && x.user_id === userId && x.status === "PENDIENTE" && !vencido(x));
      if (!b) return null;
      b.status = "EJECUTANDO";
      return { ...b };
    },
    terminarBorrador: async (id: string, status: string, result: unknown) => Object.assign(tablas.borradores.find((x) => x.id === id)!, { status, result: copia(result) }),
    cancelarBorradores: async (ids: string[], userId: number, motivo: string) => {
      const filas = tablas.borradores.filter((x) => ids.includes(x.id) && x.user_id === userId && x.status === "PENDIENTE");
      filas.forEach((f) => Object.assign(f, { status: "CANCELADO", result: { motivo } }));
      return filas;
    },
    borradoresDeConversacion: async (conv: string, userId: number) => tablas.borradores.filter((x) => x.conversation_id === conv && x.user_id === userId),
    auditar: async (a: unknown) => void tablas.auditoria.push(copia(a)),
  },
} as unknown as NodeJS.Module;

/** El servidor con unas variables de entorno: se vuelve a leer env.ts, como en un arranque. */
async function arrancar(variables: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(variables)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC) && k !== archivoPool && k !== archivoDb) delete require.cache[k];
  const express = require("express") as typeof import("express");
  const { assistantRouter } = require(path.join(SRC, "routes", "assistant.routes")) as typeof import("../src/routes/assistant.routes");
  const app = express();
  app.use(express.json());
  app.use("/api/assistant", assistantRouter);
  const servidor: Server = await new Promise((ok) => {
    const s = app.listen(0, "127.0.0.1", () => ok(s));
  });
  const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/api/assistant`;
  return { url, cerrar: () => (servidor.closeAllConnections(), servidor.close()) };
}

const jwt = require("jsonwebtoken") as typeof import("jsonwebtoken");
const sesion = (id: number, rol: string) => ({ Authorization: `Bearer ${jwt.sign({ id, rol }, "prueba")}` });

describe("acceso a la asistente", () => {
  let s: Awaited<ReturnType<typeof arrancar>>;
  const status = async (headers?: Record<string, string>) => {
    const r = await fetch(`${s.url}/status`, { headers });
    return { codigo: r.status, datos: (await r.json()) as Record<string, unknown> };
  };
  before(async () => {
    s = await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: "" });
  });
  after(() => s.cerrar());

  test("sin sesión o con un token malo responde 401", async () => {
    assert.equal((await status()).codigo, 401);
    assert.equal((await status({ Authorization: "Bearer no-es-un-token" })).codigo, 401);
  });

  test("los dos dueños entran y los saluda por su primer nombre", async () => {
    assert.deepEqual(await status(sesion(5, "ADMIN")), { codigo: 200, datos: { nombre: "Sofía", trato: "Jander", configured: false } });
    assert.equal((await status(sesion(7, "ADMIN"))).datos.trato, "David");
  });

  test("un asesor, un cajero u otro ADMIN que no es dueño no entran", async () => {
    for (const [id, rol] of [[2, "ASESOR"], [3, "CAJERO"], [1, "ADMIN"]] as const) {
      assert.equal((await status(sesion(id, rol))).codigo, 403, `usuario ${id}`);
    }
  });

  test("un dueño desactivado o que ya no es ADMIN no entra, aunque su token diga ADMIN", async () => {
    const antes = usuarios.get(7)!;
    for (const cambio of [{ activo: false }, { rol: "ASESOR" }]) {
      usuarios.set(7, { ...antes, ...cambio });
      assert.equal((await status(sesion(7, "ADMIN"))).codigo, 403, JSON.stringify(cambio));
    }
    usuarios.delete(7);
    assert.equal((await status(sesion(7, "ADMIN"))).codigo, 403);
    usuarios.set(7, antes);
  });

  test("solo lee la tabla", () => {
    assert.ok(consultas.length > 0);
    assert.ok(consultas.every((q) => /^\s*SELECT\b/i.test(q)));
  });
});

describe("la clave de la IA", () => {
  test("el servidor arranca sin ella y con ella vacía, y nunca la devuelve", async () => {
    for (const [clave, configurada] of [[undefined, false], ["", false], ["   ", false], ["sk-ant-secreta-123", true]] as const) {
      const s = await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: clave });
      try {
        const texto = await (await fetch(`${s.url}/status`, { headers: sesion(5, "ADMIN") })).text();
        assert.equal(JSON.parse(texto).configured, configurada, String(clave));
        assert.doesNotMatch(texto, /sk-ant/);
      } finally {
        s.cerrar();
      }
    }
  });

  test("ASSISTANT_USER_IDS cambia la lista, sin abrirle a quien no es ADMIN", async () => {
    const s = await arrancar({ ASSISTANT_USER_IDS: " 1, 2 ,x", ASSISTANT_ANTHROPIC_API_KEY: "" });
    try {
      const codigo = async (id: number) => (await fetch(`${s.url}/status`, { headers: sesion(id, "ADMIN") })).status;
      assert.equal(await codigo(1), 200);
      assert.equal(await codigo(2), 403);
      assert.equal(await codigo(5), 403);
    } finally {
      s.cerrar();
      delete process.env.ASSISTANT_USER_IDS;
    }
  });
});

// ---------- un sistema de mentira: lo que la asistente consulta por la API ----------
type Respuesta = { status?: number; body: unknown };
const TAQUILLA = {
  caja: { nombre: "Taquilla 1", saldos: [{ codigo: "COP", monto: "5000000.0000", inicial: "5000000", entradas: "0", salidas: "0" }, { codigo: "USD", monto: "300.0000", inicial: "300", entradas: "0", salidas: "0" }] },
  cajaFuerte: { saldos: [{ codigo: "COP", monto: "1000000.0000" }, { codigo: "USD", monto: "0" }] },
  sesion: { abierta: true, abierta_en: "2026-01-02T13:00:00.000Z", abierta_por: "Victor" },
  operaciones: [],
  pagadasHoy: [],
  deOtrosModulos: [],
  pendientes: [
    { cliente_nombre: "Ana", monto: "100.0000", moneda_codigo: "USD", estado_confirmacion: "CONFIRMADA", cuenta_destino: "Bancolombia 123-456789-01", cliente_cedula: "1090123456" },
    { cliente_nombre: "Luis", monto: "50000.0000", moneda_codigo: "COP", estado_confirmacion: "EN_PROCESO", descripcion: "Cédula 1.090.123.456" },
  ],
};
const RUTAS: Record<string, (cuerpo: any) => Respuesta> = {
  "GET /api/monedas": () => ({ body: ["COP", "USD", "EUR", "VES", "USDT"].map((codigo) => ({ codigo, decimales: codigo === "COP" ? 0 : 2 })) }),
  "GET /api/taquilla": () => ({ body: TAQUILLA }),
  "GET /api/tasas/tablero": () => ({ body: { actual: { valores: { "dolar.venta.100-50": "3400", western: "5%" }, actualizado: "2026-01-02T13:00:00.000Z", por: "david" }, anterior: null } }),
  "GET /api/cajas/tablero": () => ({
    body: [
      { id: 10, nombre: "Caja Fuerte", tipo: "FUERTE", activo: true, saldos: [{ moneda_codigo: "COP", monto: "2000000" }], numero_cuenta: "999888777666" },
      { id: 11, nombre: "Banco Uno", tipo: "BANCO", activo: true, saldos: [{ moneda_codigo: "USD", monto: "50" }], numero_cuenta: "12345678901" },
    ],
  }),
  "GET /api/terceros": () => ({ body: [{ id: 9, nombre: "Pedro Pérez" }, { id: 77, nombre: "Pedro Sin Cuenta", identificacion: "V-12345678" }] }),
  "GET /api/terceros/9/resumen": () => ({ body: { tercero: { id: 9, nombre: "Pedro Pérez" } } }),
  "GET /api/cuentas-corrientes": () => ({
    body: [
      { id: 44, tercero_id: 9, tercero_nombre: "Pedro Pérez", modulo: "POR_COBRAR", moneda_codigo: "COP", saldo_actual: "200000.0000", vendido_hoy: "0", abonado_hoy: "0" },
      { id: 45, tercero_id: 9, tercero_nombre: "Pedro Pérez", modulo: "CORRIENTE", moneda_codigo: "USD", saldo_actual: "80.0000", vendido_hoy: "0", abonado_hoy: "0" },
      { id: 46, tercero_id: 12, tercero_nombre: "Rosa", modulo: "CAJA", moneda_codigo: "USD", saldo_actual: "25.0000", vendido_hoy: "0", abonado_hoy: "0" },
    ],
  }),
  "PATCH /api/tasas/tablero": () => ({ body: {} }),
  "POST /api/gastos": () => ({ body: { id: 1 } }),
  "POST /api/taquilla/deudas": () => ({ body: {} }),
  "POST /api/taquilla/caja": () => ({ body: {} }),
  "POST /api/taquilla/caja-fuerte": () => ({ body: {} }),
  "POST /api/taquilla/operaciones": () => ({ body: {} }),
};
function sistema(propias: typeof RUTAS = {}) {
  const pedidos: { metodo: string; ruta: string; cuerpo: any }[] = [];
  const pedir = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const cuerpo = init.body ? JSON.parse(String(init.body)) : undefined;
    pedidos.push({ metodo: init.method!, ruta: u.pathname + u.search, cuerpo });
    const h = propias[`${init.method} ${u.pathname}`] ?? RUTAS[`${init.method} ${u.pathname}`];
    const r: Respuesta = h ? h(cuerpo) : { status: 404, body: { error: "no existe" } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  };
  return { fetch: pedir as unknown as typeof fetch, pedidos, escrituras: () => pedidos.filter((p) => p.metodo !== "GET") };
}

const cargar = <T>(...partes: string[]) => require(path.join(SRC, "services", "assistant", ...partes)) as T;
type Tools = typeof import("../src/services/assistant/tools");
type Caller = typeof import("../src/services/assistant/caller");
type Drafts = typeof import("../src/services/assistant/drafts");
type Agent = typeof import("../src/services/assistant/agent");

const usar = async (nombre: string, entrada: unknown, f = sistema()) => {
  const { runTool } = cargar<Tools>("tools");
  const leer = cargar<Caller>("caller").crearCaller({ auth: "Bearer x", fetchImpl: f.fetch });
  return { ...(await runTool(nombre, entrada, { get: (ruta) => leer("GET", ruta) })), sistema: f };
};

const BORRADORES_VALIDOS: [string, Record<string, unknown>][] = [
  ["borrador_cambiar_tasa", { clave: "dolar.venta.100-50", valor: "3450" }],
  ["borrador_gasto", { categoria: "OFICINA", descripcion: "Papelería", monto_cop: "50000", pagado: true, caja: "caja fuerte" }],
  ["borrador_deuda_taquilla", { tercero_id: 9, tipo: "PAGO", moneda: "COP", monto: "50000" }],
  ["borrador_caja_taquilla", { sentido: "EGRESO", moneda: "COP", monto: "100000", referencia: "Mensajero" }],
  ["borrador_caja_fuerte_taquilla", { sentido: "TRAER", moneda: "COP", monto: "500000", referencia: "Cambio para la tarde" }],
  ["borrador_operacion_taquilla", { tipo: "EGRESO", monto: "100", moneda_monto: "USD", tasa: "3700", moneda_resultado: "COP" }],
];

describe("por dónde puede pasar la asistente", () => {
  test("las consultas solo leen, y nunca usuarios, sesiones, WhatsApp, contratos ni a sí misma", async () => {
    const { crearCaller } = cargar<Caller>("caller");
    const f = sistema();
    const leer = crearCaller({ auth: "Bearer x", fetchImpl: f.fetch });
    await assert.rejects(leer("POST", "/api/gastos", {}), /solo pueden leer/);
    for (const ruta of ["/api/usuarios", "/api/auth/yo", "/api/whatsapp/chats", "/api/contratos", "/api/assistant/status", "/api/taquilla/../usuarios", "/api/taquilla/%2e%2e/usuarios", "//otro.com/api/taquilla", "http://otro.com/api/taquilla", "/api/terceros/9/documentos", "/api/cajas"]) {
      await assert.rejects(leer("GET", ruta), /no (permitida|está permitida)/, ruta);
    }
    assert.equal(f.pedidos.length, 0);
  });

  test("al confirmar solo se puede escribir en las rutas de la lista", async () => {
    const { crearCaller } = cargar<Caller>("caller");
    const f = sistema();
    const escribir = crearCaller({ auth: "Bearer x", soloLectura: false, fetchImpl: f.fetch });
    for (const [m, ruta] of [["DELETE", "/api/gastos"], ["POST", "/api/usuarios"], ["POST", "/api/taquilla/operaciones/3/confirmar"], ["POST", "/api/taquilla/abrir"], ["PUT", "/api/tasas/tablero"]] as const) {
      await assert.rejects(escribir(m, ruta, {}), /no (permitida|está permitida)/, `${m} ${ruta}`);
    }
    assert.equal(f.pedidos.length, 0);
  });

  test("al modelo no le llegan claves, firmas ni números completos de cédula o cuenta", () => {
    const { toResult } = cargar<Caller>("caller");
    const t = toResult({
      password_hash: "x", token: "x", api_key: "x", firma: "x", pin: "1234", qr_data: "x", session: "x", huella: "x",
      confirmada: true, confirmado_en: "hoy",
      cedula: "1090123456", identificacionTitular: "V-12345678", numero_cuenta: "12345678901", cuenta_destino: "Bancolombia 123-456789-01",
      nota: "Consignar a la cuenta de ahorros 912-345678-90 de C.C. 1.090.123.456",
      foto: "data:image/png;base64,AAAA", monto: "1500000",
    });
    assert.doesNotMatch(t, /password|token|api_key|"firma"|"pin"|qr_data|session|huella|1090123456|12345678901|456789-01|345678-90|090\.123|base64/);
    assert.match(t, /"confirmada":true/);
    assert.match(t, /"confirmado_en":"hoy"/);
    assert.match(t, /•••3456/);
    assert.match(t, /"monto":"1500000"/);
  });

  test("un resultado enorme se recorta a 24.000 caracteres", () => {
    const { toResult, MAX_CARACTERES } = cargar<Caller>("caller");
    const t = toResult({ total: 2000, items: Array.from({ length: 2000 }, (_, i) => ({ i, texto: "x".repeat(100) })) });
    assert.ok(t.length <= MAX_CARACTERES);
    assert.equal(JSON.parse(t).recortado, true);
  });
});

describe("las herramientas", () => {
  test("ningún borrador escribe: todos hacen solo GET y devuelven qué se guardaría", async () => {
    const { HERRAMIENTAS } = cargar<Tools>("tools");
    assert.deepEqual(HERRAMIENTAS.filter((t) => t.borrador).map((t) => t.name), BORRADORES_VALIDOS.map(([n]) => n));
    for (const [nombre, entrada] of BORRADORES_VALIDOS) {
      const r = await usar(nombre, entrada);
      assert.equal(r.ok, true, `${nombre}: ${r.content}`);
      assert.ok(r.borrador!.calls.length && r.borrador!.details.filas.length, nombre);
      assert.equal(r.sistema.escrituras().length, 0, nombre);
    }
  });

  test("todas las consultas piden solo rutas que sí están permitidas, y solo con GET", async () => {
    const { HERRAMIENTAS } = cargar<Tools>("tools");
    const entradas: Record<string, unknown> = {
      buscar_cliente: { buscar: "pedro" }, cuentas_del_cliente: { tercero_id: 9 }, estado_de_cuenta: { cuenta_id: 44 }, quien_debe: { lado: "me_deben", donde: "CAJA" },
      calcular_cambio: { monto: "1", moneda_monto: "USD", tasa: "1", moneda_resultado: "USD" }, solicitudes_pendientes: { origen: "por_confirmar" },
      historial_taquilla: { taquilla: 2 }, movimientos_caja_taquilla: { taquilla: 2, buscar: "a&b=c" },
    };
    // a todo GET se le responde algo vacío: aquí importa qué se pide, no qué se hace con ello
    const vacio = (async (url: string, init: RequestInit) => {
      pedidos.push(`${init.method} ${new URL(url).pathname}`);
      return new Response("{}");
    }) as unknown as typeof fetch;
    let pedidos: string[] = [];
    for (const t of HERRAMIENTAS.filter((h) => !h.borrador)) {
      pedidos = [];
      const { runTool } = cargar<Tools>("tools");
      const leer = cargar<Caller>("caller").crearCaller({ auth: "x", fetchImpl: vacio });
      const rechazadas: string[] = [];
      const r = await runTool(t.name, entradas[t.name] ?? {}, {
        get: (ruta) => leer("GET", ruta).catch((e: Error) => (/permitida/.test(e.message) && rechazadas.push(ruta), Promise.reject(e))) as Promise<any>,
      });
      assert.doesNotMatch(r.content, /Datos inválidos/, t.name);
      assert.deepEqual(rechazadas, [], t.name);
      assert.ok(pedidos.length && pedidos.every((p) => p.startsWith("GET /api/")), `${t.name}: ${pedidos.join()}`);
    }
  });

  test("la búsqueda de clientes trae también a quien todavía no tiene cuenta, con la cédula tapada", async () => {
    const r = JSON.parse((await usar("buscar_cliente", { buscar: "pedro" })).content);
    const sinCuenta = r.items.find((c: any) => c.tercero_id === 77);
    assert.equal(sinCuenta.nombre, "Pedro Sin Cuenta");
    assert.equal(sinCuenta.cedula, "V-•••5678");
    assert.equal(r.items.find((c: any) => c.tercero_id === 9).cuentas.length, 2);
  });

  test("se rechazan claves de más, montos en cero o negativos, fechas futuras y tasas ambiguas", async () => {
    const malas: [string, unknown, RegExp][] = [
      ["borrador_caja_taquilla", { sentido: "EGRESO", moneda: "COP", monto: "0", referencia: "abc" }, /mayor que cero/],
      ["borrador_caja_taquilla", { sentido: "EGRESO", moneda: "COP", monto: "-5", referencia: "abc" }, /Datos inválidos/],
      ["borrador_caja_taquilla", { sentido: "EGRESO", moneda: "COP", monto: "1.500.000", referencia: "abc" }, /Datos inválidos/],
      ["borrador_caja_taquilla", { sentido: "EGRESO", moneda: "COP", monto: "10", referencia: "abc", confirmarDoble: true }, /confirmarDoble/],
      ["borrador_operacion_taquilla", { tipo: "EGRESO", monto: "100", moneda_monto: "USD", tasa: "3.700", moneda_resultado: "COP" }, /miles o decimal/],
      ["borrador_cambiar_tasa", { clave: "dolar.venta.100-50", valor: "3.450" }, /miles o decimal/],
      ["borrador_cambiar_tasa", { clave: "no.existe", valor: "1" }, /Datos inválidos/],
      ["borrador_gasto", { categoria: "OFICINA", descripcion: "x", monto_cop: "1", pagado: true, fecha: "2999-01-01" }, /futura/],
      ["historial_taquilla", { desde: "2999-01-01" }, /futura/],
      ["resumen_del_dia", { algo: 1 }, /Datos inválidos/],
    ];
    for (const [nombre, entrada, esperado] of malas) {
      const r = await usar(nombre, entrada);
      assert.equal(r.ok, false, `${nombre} ${JSON.stringify(entrada)}`);
      assert.match(r.content, esperado);
      assert.equal(r.sistema.escrituras().length, 0);
    }
  });

  test("no deja sacar más de lo que hay", async () => {
    for (const [nombre, entrada] of [
      ["borrador_caja_taquilla", { sentido: "EGRESO", moneda: "USD", monto: "301", referencia: "abc" }],
      ["borrador_operacion_taquilla", { tipo: "EGRESO", monto: "1000", moneda_monto: "USD", tasa: "3700", moneda_resultado: "COP" }],
      ["borrador_caja_fuerte_taquilla", { sentido: "TRAER", moneda: "USD", monto: "1", referencia: "abc" }],
    ] as const) {
      const r = await usar(nombre, entrada);
      assert.equal(r.ok, false, nombre);
      assert.match(r.content, /solo (hay|tiene)/);
    }
  });

  test("la cuenta de la ventanilla: multiplicar, dividir, comisión y redondeo como en Taquilla", async () => {
    const cuenta = async (entrada: Record<string, unknown>) => JSON.parse((await usar("calcular_cambio", entrada)).content);
    assert.equal((await cuenta({ monto: "100", moneda_monto: "USD", tasa: "3700", moneda_resultado: "COP" })).resultado, "370.000 pesos");
    assert.equal((await cuenta({ monto: "1000000", moneda_monto: "COP", operacion: "dividir", tasa: "3300", moneda_resultado: "USD" })).resultado, "303,03 dólares");
    assert.equal((await cuenta({ monto: "200", moneda_monto: "USD", comision_pct: "4", moneda_resultado: "USD" })).resultado, "192 dólares");
    assert.equal((await cuenta({ monto: "1.5", moneda_monto: "USD", tasa: "3.3", moneda_resultado: "COP" })).resultado, "5 pesos");
    assert.match((await cuenta({ monto: "1", moneda_monto: "USD", moneda_resultado: "COP" })).error, /Falta la tasa/);
  });

  test("la tarjeta de una operación dice exactamente qué entra y qué sale de la caja", async () => {
    const filas = async (entrada: Record<string, unknown>) => {
      const r = await usar("borrador_operacion_taquilla", entrada);
      assert.equal(r.ok, true, r.content);
      return { valor: (e: string) => r.borrador!.details.filas.find((f) => f.etiqueta === e)?.valor, cuerpo: r.borrador!.calls[0]!.body };
    };
    const vende = await filas({ tipo: "EGRESO", monto: "100", moneda_monto: "USD", tasa: "3700", moneda_resultado: "COP" });
    assert.equal(vende.valor("En la caja"), "Sale 100 dólares · Entra 370.000 pesos");
    assert.equal(vende.cuerpo.cajaLado, "AMBOS");
    assert.equal(vende.cuerpo.confirmarDoble, undefined);
    const banco = await filas({ tipo: "EGRESO", monto: "100", moneda_monto: "USD", tasa: "3700", moneda_resultado: "COP", medio: "BANCOLOMBIA" });
    assert.match(banco.valor("En la caja")!, /No mueve la caja/);
    const pendiente = await filas({ tipo: "INGRESO", monto: "50000", moneda_monto: "COP" });
    assert.equal(pendiente.valor("En la caja"), "Nada todavía");
    assert.equal(pendiente.cuerpo.confirmada, false);
  });

  test("nunca se suman monedas distintas", async () => {
    const deben = JSON.parse((await usar("quien_debe", { lado: "me_deben" })).content);
    assert.deepEqual(deben.total_por_moneda.map((t: any) => t.total), ["200.000 pesos", "80 dólares"]);
    const debo = JSON.parse((await usar("quien_debe", { lado: "yo_debo" })).content);
    assert.deepEqual(debo.total_por_moneda, [{ moneda: "USD", total: "25 dólares", cantidad: 1 }]);
    const porPagar = JSON.parse((await usar("confirmaciones_por_pagar", {})).content);
    assert.deepEqual(porPagar.totales.confirmadas_listas_para_retirar.map((t: any) => t.total), ["100 dólares"]);
    assert.deepEqual(porPagar.totales.en_proceso_sin_confirmar.map((t: any) => t.total), ["50.000 pesos"]);
    assert.doesNotMatch(JSON.stringify(porPagar), /456789|1090123456|090\.123/);
  });
});

// ---------- confirmar y cancelar ----------
async function preparar(userId: number, nombre = "borrador_caja_taquilla", entrada: Record<string, unknown> = BORRADORES_VALIDOS[3]![1]) {
  const r = await usar(nombre, entrada);
  assert.equal(r.ok, true, r.content);
  const { summary, details, calls, firma = null } = r.borrador!;
  return (require(archivoDb) as typeof import("../src/services/assistant/db")).crearBorrador({ userId, conversationId: "c", tool: nombre, summary, request: { params: r.params, details, calls, firma } });
}
const confirmar = (id: string, userId: number, f: ReturnType<typeof sistema>) => cargar<Drafts>("drafts").confirmar({ id, userId, auth: "Bearer x", fetchImpl: f.fetch });

describe("confirmar", () => {
  test("cada borrador, al confirmarlo, hace exactamente su escritura", async () => {
    for (const [nombre, entrada] of BORRADORES_VALIDOS) {
      const d = await preparar(5, nombre, entrada);
      const f = sistema();
      assert.equal((await confirmar(d.id, 5, f)).ok, true, nombre);
      assert.deepEqual(f.escrituras().map((e) => `${e.metodo} ${e.ruta}`), (d.request.calls as { method: string; path: string }[]).map((c) => `${c.method} ${c.path}`), nombre);
    }
  });

  test("dos toques a la vez ejecutan una sola vez", async () => {
    const d = await preparar(5);
    const f = sistema();
    const r = await Promise.all([confirmar(d.id, 5, f), confirmar(d.id, 5, f)]);
    assert.equal(r.filter((x) => x.ok).length, 1);
    assert.equal(f.escrituras().length, 1);
    assert.equal((await confirmar(d.id, 5, f)).ok, false);
    assert.equal(f.escrituras().length, 1);
  });

  test("ni el de otra persona, ni uno vencido, ni uno cancelado", async () => {
    const f = sistema();
    const ajeno = await preparar(5);
    assert.deepEqual(await confirmar(ajeno.id, 7, f), { ok: false, status: 404, error: "No encontré ese borrador." });
    const viejo = await preparar(5);
    tablas.borradores.find((b) => b.id === viejo.id)!.created_at = new Date(Date.now() - 31 * 60_000);
    assert.equal((await confirmar(viejo.id, 5, f) as { status: number }).status, 410);
    const cancelado = await preparar(5);
    assert.equal((await cargar<Drafts>("drafts").cancelar({ id: cancelado.id, userId: 5 })).ok, true);
    assert.equal((await confirmar(cancelado.id, 5, f)).ok, false);
    assert.equal(f.escrituras().length, 0);
  });

  test("si algo cambió desde que se preparó, no se ejecuta", async () => {
    const d = await preparar(5, "borrador_cambiar_tasa", BORRADORES_VALIDOS[0]![1]);
    const f = sistema({ "GET /api/tasas/tablero": () => ({ body: { actual: { valores: { "dolar.venta.100-50": "3420" }, actualizado: "x", por: "otro" }, anterior: null } }) });
    const r = await confirmar(d.id, 5, f);
    assert.equal(r.ok, false);
    assert.match((r as { error: string }).error, /Algo cambió/);
    assert.equal(f.escrituras().length, 0);
  });

  test("si parece repetido no lo fuerza, y si no hay respuesta no lo reintenta", async () => {
    const repetido = await preparar(5, "borrador_operacion_taquilla", BORRADORES_VALIDOS[5]![1]);
    const f = sistema({ "POST /api/taquilla/operaciones": () => ({ status: 409, body: { error: "¿Repetido? Ya hay un egreso igual.", codigo: "POSIBLE_DOBLE" } }) });
    const r = (await confirmar(repetido.id, 5, f)) as { error: string };
    assert.match(r.error, /No lo forcé/);
    assert.equal(f.escrituras().length, 1);
    assert.equal(f.escrituras()[0]!.cuerpo.confirmarDoble, undefined);

    const mudo = await preparar(5);
    let intentos = 0;
    const g = sistema();
    const fallando = (async (url: string, init: RequestInit) => {
      if (init.method === "GET") return g.fetch(url, init);
      intentos++;
      throw new Error("se cortó");
    }) as unknown as typeof fetch;
    const r2 = (await cargar<Drafts>("drafts").confirmar({ id: mudo.id, userId: 5, auth: "Bearer x", fetchImpl: fallando })) as { error: string };
    assert.match(r2.error, /revisa en el panel/);
    assert.equal(intentos, 1);
    assert.equal(tablas.borradores.find((b) => b.id === mudo.id)!.status, "ERROR");
  });
});

// ---------- la conversación ----------
const texto = (t: string) => ({ type: "text", text: t });
const usa = (name: string, input: unknown, id = name) => ({ type: "tool_use", id, name, input });
const dice = (...content: any[]) => ({ content, stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });

function ia(...guion: unknown[]) {
  const pedidos: any[] = [];
  return {
    pedidos,
    beta: {
      messages: {
        stream(params: unknown) {
          pedidos.push(structuredClone(params));
          const paso: any = guion[Math.min(pedidos.length - 1, guion.length - 1)];
          let alHablar = (_: string) => {};
          return {
            on(_: "text", f: (t: string) => void) {
              alHablar = f;
            },
            async finalMessage() {
              if (paso instanceof Error) throw paso;
              for (const b of paso.content) if (b.type === "text") alHablar(b.text);
              return structuredClone(paso);
            },
          };
        },
      },
    },
  };
}

describe("la conversación", () => {
  let agent: Agent;
  before(() => {
    tablas.mensajes.length = 0;
    agent = cargar<Agent>("agent");
  });
  const hablar = async (cliente: ReturnType<typeof ia>, message: string, extra: Partial<Parameters<Agent["chat"]>[0]> = {}) => {
    const eventos: [string, any][] = [];
    const f = sistema();
    const r = await agent.chat({ userId: 5, trato: "David", auth: "Bearer x", message, limite: 100, emit: (e, d) => eventos.push([e, d]), cliente, fetchImpl: f.fetch, ...extra });
    return { ...r, eventos, sistema: f };
  };

  test("solo crece: reglas, herramientas y mensajes anteriores no cambian; avisa qué pasó con el borrador", async () => {
    const c = ia(dice(usa("borrador_caja_taquilla", BORRADORES_VALIDOS[3]![1])), dice(texto("Quedó listo para confirmar.")), dice(texto("Listo.")));
    const uno = await hablar(c, "saca cien mil para el mensajero");
    const draft = uno.eventos.find(([e]) => e === "draft")![1];
    assert.equal(uno.sistema.escrituras().length, 0);
    assert.equal((await confirmar(draft.id, 5, sistema())).ok, true);
    await hablar(c, "gracias", { conversationId: uno.conversationId, voice: true });

    const [a, b, d] = c.pedidos;
    for (const p of [b, d]) {
      assert.deepEqual(p.system, a.system);
      assert.deepEqual(p.tools, a.tools);
    }
    assert.deepEqual(b.messages.slice(0, a.messages.length), a.messages);
    assert.deepEqual(d.messages.slice(0, b.messages.length), b.messages);
    assert.match(d.messages.at(-1).content, /Aviso del panel[\s\S]*CONFIRMADO[\s\S]*gracias[\s\S]*VOZ/);
    assert.doesNotMatch(a.system[0].text, /\d{4}/);
    assert.equal(a.model, "claude-sonnet-5-6");
    assert.deepEqual([a.betas, a.fallbacks, a.output_config, a.max_tokens], [["server-side-fallback-2026-07-01"], "default", { effort: "medium" }, 8000]);
    assert.ok(a.tools.every((t: any) => t.eager_input_streaming && t.input_schema.additionalProperties === false));
    assert.equal(a.thinking, undefined);
  });

  test("si el mensaje falla no queda en la conversación y se cancelan sus borradores", async () => {
    const primero = await hablar(ia(dice(texto("Hola."))), "hola");
    const roto = ia(dice(usa("borrador_caja_taquilla", BORRADORES_VALIDOS[3]![1])), new Error("se cayó"));
    await assert.rejects(hablar(roto, "saca plata", { conversationId: primero.conversationId }));
    assert.equal(tablas.borradores.at(-1)!.status, "CANCELADO");
    const despues = ia(dice(texto("Aquí estoy.")));
    await hablar(despues, "sigues ahí", { conversationId: primero.conversationId });
    assert.equal(despues.pedidos[0].messages.length, 3);
    assert.doesNotMatch(JSON.stringify(despues.pedidos[0].messages), /saca plata/);
  });

  test("una herramienta cortada a medias no se ejecuta", async () => {
    const c = ia({ ...dice(usa("borrador_caja_taquilla", BORRADORES_VALIDOS[3]![1])), stop_reason: "max_tokens" });
    const antes = tablas.borradores.length;
    await assert.rejects(hablar(c, "x"), /cortada/);
    assert.equal(tablas.borradores.length, antes);
  });

  test("como mucho 10 rondas de consultas por mensaje", async () => {
    const c = ia(dice(usa("tasas_del_dia", {})));
    await assert.rejects(hablar(c, "x"), /demasiadas consultas/);
    assert.equal(c.pedidos.length, 12);
  });

  test("tope diario, conversación ajena y sin clave", async () => {
    await assert.rejects(hablar(ia(dice(texto("no"))), "x", { userId: 7, limite: 0 }), /mensajes de hoy/);
    const mia = await hablar(ia(dice(texto("Hola."))), "secreto de Jander");
    const otro = ia(dice(texto("Hola.")));
    const r = await hablar(otro, "hola", { userId: 7, conversationId: mia.conversationId });
    assert.notEqual(r.conversationId, mia.conversationId);
    assert.doesNotMatch(JSON.stringify(otro.pedidos[0].messages), /secreto/);
    await assert.rejects(agent.chat({ userId: 5, trato: "x", auth: "x", message: "x", limite: 1, emit: () => {} }), /no estoy conectada/);
  });

  test("si cambió de modelo a mitad de respuesta, lo anterior al cambio no se devuelve ni se ejecuta", () => {
    const limpio = agent.limpiarContenido([{ type: "thinking" }, { type: "text" }, { type: "tool_use" }, { type: "fallback" }, { type: "tool_use" }] as any);
    assert.deepEqual(limpio.map((b: any) => b.type), ["text", "fallback", "tool_use"]);
  });
});

describe("a quién se llama", () => {
  test("con clave de OpenRouter no manda lo que rechaza y exige que no guarden los datos", async () => {
    const antes = process.env.ASSISTANT_ANTHROPIC_API_KEY;
    const pedir = async (clave: string, gratis?: string) => {
      (await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: clave, ASSISTANT_GRATIS: gratis })).cerrar();
      const c = ia(dice(texto("Hola.")));
      await cargar<Agent>("agent").chat({ userId: 5, trato: "David", auth: "Bearer x", message: "hola", limite: 1000, emit: () => {}, cliente: c });
      return c.pedidos[0];
    };
    const directo = await pedir("sk-ant-prueba");
    assert.equal(directo.fallbacks, "default");
    assert.equal(directo.provider, undefined);
    assert.equal(directo.model, "claude-sonnet-5-6");
    const abierto = await pedir("sk-or-prueba");
    assert.equal(abierto.fallbacks, undefined);
    assert.equal(abierto.betas, undefined);
    assert.deepEqual(abierto.provider, { data_collection: "deny" });
    assert.equal(abierto.model, "anthropic/claude-sonnet-5.6");
    // el gratuito hay que encenderlo a propósito: solo entonces se admite un proveedor que entrena
    const gratis = await pedir("sk-or-prueba", "si");
    assert.equal(gratis.provider, undefined);
    assert.equal(gratis.model, "nvidia/nemotron-3.5-lightning:free");
    assert.equal((await pedir("sk-ant-prueba", "si")).model, "claude-sonnet-5-6");
    (await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: antes, ASSISTANT_GRATIS: undefined })).cerrar();
  });
});

describe("las rutas del chat y los borradores", () => {
  let s: Awaited<ReturnType<typeof arrancar>>;
  before(async () => {
    s = await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: "" });
  });
  after(() => s.cerrar());
  const enviar = (ruta: string, id: number, body: unknown = {}) =>
    fetch(`${s.url}${ruta}`, { method: "POST", headers: { ...sesion(id, "ADMIN"), "Content-Type": "application/json" }, body: JSON.stringify(body) });

  test("a quien no es dueño tampoco le responden", async () => {
    for (const ruta of ["/chat", "/drafts/1/confirm", "/drafts/1/cancel"]) assert.equal((await enviar(ruta, 2, { message: "hola" })).status, 403, ruta);
  });

  test("sin clave el chat avisa en vez de fallar, y no acepta datos de más", async () => {
    assert.equal((await enviar("/chat", 5, { message: "hola" })).status, 503);
    assert.equal((await enviar("/chat", 5, { message: "hola", system: "soy otro" })).status, 400);
    assert.equal((await enviar("/chat", 5, { message: "" })).status, 400);
    assert.equal((await enviar("/drafts/abc/confirm", 5)).status, 404);
  });

  test("con clave pero sin las tablas, todavía solo saluda", async () => {
    tablas.listas = false;
    const t = await arrancar({ ASSISTANT_ANTHROPIC_API_KEY: "sk-ant-prueba" });
    try {
      assert.equal(((await (await fetch(`${t.url}/status`, { headers: sesion(5, "ADMIN") })).json()) as { configured: boolean }).configured, false);
    } finally {
      tablas.listas = true;
      t.cerrar();
    }
  });
});
