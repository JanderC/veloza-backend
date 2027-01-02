import { historialDelModulo } from "../services/historialModulo.service";
import { Router } from "express";
import { z } from "zod";
import multer from "multer";
import { pool } from "../db/pool";
import { requireAuth, requireRole } from "../middleware/auth";
import {
  actualizarCanal,
  anularMovimiento,
  editarMovimientoCuentaCorriente,
  enviarAConfirmaciones,
  buscarClientesExistentes,
  moverMovimientoCuentaCorriente,
  guardarComprobanteTransferencia,
  urlComprobanteTransferencia,
  pagarConfirmacionPorOtroMetodo,
  saldarPorOtrosMetodos,
  confirmacionesSinPagar,
  pagarParteConfirmacion,
  reactivarMovimientoCuentaCorriente,
  avisarClientePorWhatsApp,
  buscarCapturasParecidas,
  buscarOperacionIgual,
  ultimosMovimientosCliente,
  cambiarEstadoCuentaCorriente,
  cambiarCanalCuenta,
  cambiarMonedaCuenta,
  textosUsados,
  unirCuentasCorrientes,
  cambiarGrupoCobro,
  cambiarModuloCuentaCorriente,
  cerrarDiaCuentaCorriente,
  configurarCobroCuenta,
  confirmarMovimiento,
  pagarBolivaresPorTransferencia,
  crearCanal,
  crearCuentaCorriente,
  eliminarCuentaCorriente,
  generarExcelEstadoCuenta,
  guardarComprobanteMovimiento,
  guardarTasaHabitual,
  listarCuentasCorrientes,
  obtenerEstadoCuenta,
  obtenerTasasRecientes,
  registrarMovimientoCuentaCorriente,
  urlComprobanteMovimiento,
} from "../services/cuentaCorriente.service";
import { importarSaldosIniciales, ResultadoFila } from "../services/importacionSaldos.service";
import { leerComprobante } from "../services/lecturaComprobante.service";
import { verificarZelle } from "../services/verificadorZelle.service";
import { autorizarZelle, marcarZelleFalso } from "../services/bloqueoZelle";
import { reconocerCuentaBanco } from "../services/capital.service";
import { leerTextoEnServidor } from "../services/ocrServidor.service";

export const cuentasCorrientesRouter = Router();
const estadoSchema = z.object({ estado: z.enum(["DISPONIBLE", "BLOQUEADA", "CERRADA"]) });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// ---------- Catálogos ----------
cuentasCorrientesRouter.get("/canales", requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(`SELECT * FROM canales_cuenta_corriente WHERE activo = true ORDER BY nombre`);
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});


cuentasCorrientesRouter.post("/canales", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const { nombre } = z.object({ nombre: z.string().trim().min(2).max(40) }).parse(req.body);
    res.status(201).json(await crearCanal(nombre));
  } catch (err) {
    next(err);
  }
});

cuentasCorrientesRouter.put("/canales/:id", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    const cambios = z.object({ nombre: z.string().trim().min(2).max(40).optional(), activo: z.boolean().optional() }).parse(req.body);
    res.json(await actualizarCanal(id, cambios));
  } catch (err) {
    next(err);
  }
});

cuentasCorrientesRouter.put("/:id/estado", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const idParam = req.params.id;
    const id = idParam ? Number(idParam) : NaN;
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });

    const { estado } = estadoSchema.parse(req.body);
    const cuenta = await cambiarEstadoCuentaCorriente(id, estado);
    res.json(cuenta);
  } catch (err) {
    next(err);
  }
});



cuentasCorrientesRouter.get("/categorias", requireAuth, async (_req, res, next) => {
  try {
    const result = await pool.query(`SELECT * FROM categorias_movimiento WHERE activo = true ORDER BY nombre`);
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

// ---------- Cuentas corrientes ----------

const entero = (v: unknown) => (typeof v === "string" && Number.isInteger(Number(v)) ? Number(v) : undefined);
const fechaDia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha en formato AAAA-MM-DD");

cuentasCorrientesRouter.get("/", requireAuth, async (req, res, next) => {
  try {
    const tipo = typeof req.query.tipoTercero === "string" && ["CLIENTE", "PROVEEDOR", "MIXTO", "AMIGO", "EVENTUAL"].includes(req.query.tipoTercero) ? req.query.tipoTercero : undefined;
    res.json(
      await listarCuentasCorrientes({
        terceroId: entero(req.query.terceroId),
        cuentaId: entero(req.query.cuentaId),
        canalId: entero(req.query.canalId),
        buscar: typeof req.query.buscar === "string" ? req.query.buscar.slice(0, 80) : undefined,
        soloCliente: req.query.soloCliente === "1",
        soloTransferencia: req.query.soloTransferencia === "1",
        tipoTercero: tipo,
        vista: req.query.vista === "corrientes" || req.query.vista === "cobrar" || req.query.vista === "pagar" || req.query.vista === "cajas" ? req.query.vista : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

// Pasar a Confirmaciones lo que se le debe en Cuentas Corrientes, con comisión o tasa
cuentasCorrientesRouter.post("/:id/enviar-a-confirmaciones", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const d = z
      .object({
        monto: z.string(),
        formula: z.enum(["DIRECTO", "COMISION", "TASA", "DIVIDIR"]),
        valor: z.string().optional(),
        incluida: z.boolean().optional(),
        monedaEntregaId: z.number().int().positive(),
        canalId: z.number().int().positive(),
        descripcion: z.string().max(200).optional(),
      })
      .parse(req.body);
    res.status(201).json(await enviarAConfirmaciones(id, d, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// ¿Ya existe este cliente? (mismo nombre o mismo teléfono, en cualquier módulo) — al crear uno nuevo
// Confirmaciones: el origen o el destino del capture es una cuenta de la empresa (Capital de giros)? Esa se alimenta sola
cuentasCorrientesRouter.get("/bancos-empresa/reconocer", requireAuth, async (req, res, next) => {
  try {
    const texto = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 60) : null);
    res.json({ cuenta: await reconocerCuentaBanco(texto(req.query.origen), texto(req.query.destino)) });
  } catch (err) {
    next(err);
  }
});

// Historial del módulo: fila por fila lo registrado en el día (o un rango), de todos los clientes, con las posibles dobles
const historialSchema = z.object({
  modulo: z.enum(["CORRIENTE", "POR_COBRAR", "POR_PAGAR", "CAJA"]).default("CAJA"),
  desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  buscar: z.string().max(100).optional(),
  medio: z.string().max(60).optional(),
  estado: z.enum(["EN_PROCESO", "POR_PAGAR", "PAGADA", "ANULADA", "OK"]).optional(),
  usuarioId: z.coerce.number().int().positive().optional(),
  soloDobles: z.enum(["true", "false"]).optional(),
  pagina: z.coerce.number().int().positive().optional(),
  porPagina: z.coerce.number().int().positive().max(500).optional(),
});
cuentasCorrientesRouter.get("/historial", requireAuth, async (req, res, next) => {
  try {
    const q = historialSchema.parse(req.query);
    if (q.hasta < q.desde) return res.status(400).json({ error: "La fecha final es antes que la inicial" });
    res.json(await historialDelModulo({ ...q, soloDobles: q.soloDobles === "true" }));
  } catch (err) {
    next(err);
  }
});

// Lo que ya se escribió en las referencias y descripciones del módulo, para sugerirlo al escribir
cuentasCorrientesRouter.get("/textos-usados", requireAuth, async (req, res, next) => {
  try {
    const modulo = z.enum(["CORRIENTE", "POR_COBRAR", "POR_PAGAR", "CAJA"]).parse(req.query.modulo ?? "CORRIENTE");
    res.json(await textosUsados(modulo));
  } catch (err) {
    next(err);
  }
});

cuentasCorrientesRouter.get("/clientes-existentes", requireAuth, async (req, res, next) => {
  try {
    const q = z.object({ nombre: z.string().max(120).optional(), telefono: z.string().max(40).optional() }).parse(req.query);
    res.json(await buscarClientesExistentes(q.nombre ?? "", q.telefono ?? ""));
  } catch (err) {
    next(err);
  }
});

// Abrir una cuenta: tercero existente o nuevo (proveedor/cliente) + canal de pago + moneda
const crearCuentaSchema = z
  .object({
    terceroId: z.number().int().optional(),
    nuevoTercero: z
      .object({
        nombre: z.string().trim().min(2),
        tipo: z.enum(["CLIENTE", "PROVEEDOR", "MIXTO", "AMIGO", "EVENTUAL"]),
        identificacion: z.string().optional(),
        telefono: z.string().optional(),
      })
      .optional(),
    canalId: z.number().int().optional(), // sin banco: no es obligatorio
    monedaId: z.number().int(),
    saldoInicial: z.string().optional(),
    modulo: z.enum(["CORRIENTE", "POR_COBRAR", "POR_PAGAR", "CAJA"]).optional(),
    referencia: z.string().max(200).optional(),
    grupoCobro: z.string().max(60).optional(),
    usarExistente: z.boolean().optional(),
    monedaCobroId: z.number().int().optional(),
    tasaCobro: z.string().optional(),
  })
  .refine((d) => d.terceroId !== undefined || d.nuevoTercero !== undefined, { message: "Elegí un tercero o creá uno nuevo" })
  // Confirmaciones: el cliente nuevo va con nombre y apellido y con su teléfono (con "Daniel" solo se confundía con todos los Daniel)
  .refine((d) => d.modulo !== "CAJA" || !d.nuevoTercero || d.nuevoTercero.nombre.split(/\s+/).filter((p) => /\p{L}{2,}/u.test(p)).length >= 2, {
    message: "Escribí el nombre y el apellido del cliente (ej. Daniel Pérez), no solo el nombre",
    path: ["nuevoTercero", "nombre"],
  })
  .refine((d) => d.modulo !== "CAJA" || !d.nuevoTercero || (d.nuevoTercero.telefono ?? "").replace(/\D/g, "").length >= 10, {
    message: "El número de teléfono del cliente es obligatorio (al menos 10 dígitos)",
    path: ["nuevoTercero", "telefono"],
  });

cuentasCorrientesRouter.post("/", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const data = crearCuentaSchema.parse(req.body);
    // El cajero no crea clientes ni cuentas. Lo único que puede: a un cliente de Confirmaciones que ya existe, usarle
    // (o abrirle) su cuenta en otra moneda, para registrar un movimiento que se le entrega en esa moneda.
    if (req.user!.rol === "CAJERO" && !(data.modulo === "CAJA" && data.usarExistente && data.terceroId !== undefined && data.saldoInicial === undefined)) {
      return res.status(403).json({ error: "No tenés permiso para crear cuentas" });
    }
    res.status(201).json(await crearCuentaCorriente({ ...data, usuarioId: req.user!.id }));
  } catch (err) {
    next(err);
  }
});

// La "hoja" de la cuenta: saldo pendiente anterior, movimientos con total corrido y sumas
cuentasCorrientesRouter.get("/:id/estado-cuenta", requireAuth, async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const filtros = z.object({ desde: fechaDia.optional(), hasta: fechaDia.optional() }).parse({
      desde: req.query.desde || undefined,
      hasta: req.query.hasta || undefined,
    });
    res.json(await obtenerEstadoCuenta(id, filtros));
  } catch (err) {
    next(err);
  }
});

// Pasar la cuenta a Cuentas por Cobrar o devolverla a Cuentas Corrientes
cuentasCorrientesRouter.put("/:id/modulo", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const { modulo } = z.object({ modulo: z.enum(["CORRIENTE", "POR_COBRAR", "POR_PAGAR", "CAJA"]) }).parse(req.body);
    res.json(await cambiarModuloCuentaCorriente(id, modulo));
  } catch (err) {
    next(err);
  }
});

// La cuenta (Zelle, Bancolombia…) que se le lleva al cliente
cuentasCorrientesRouter.put("/:id/canal", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const { canalId } = z.object({ canalId: z.number().int().positive() }).parse(req.body);
    res.json(await cambiarCanalCuenta(id, canalId));
  } catch (err) {
    next(err);
  }
});

// La moneda en que se lleva la contabilidad del cliente (sin convertir lo anotado)
cuentasCorrientesRouter.put("/:id/moneda", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const { monedaId } = z.object({ monedaId: z.number().int().positive() }).parse(req.body);
    res.json(await cambiarMonedaCuenta(id, monedaId));
  } catch (err) {
    next(err);
  }
});

// Confirmaciones: lo que se le debe al cliente, confirmación por confirmación (con la fecha de cada una)
cuentasCorrientesRouter.get("/:id/sin-pagar", requireAuth, async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    res.json(await confirmacionesSinPagar(id));
  } catch (err) {
    next(err);
  }
});

// Confirmaciones: lo que el cliente me debe (o lo que yo le debo) se pagó por otros métodos (no mueve ninguna caja)
cuentasCorrientesRouter.post("/:id/saldar-otros-metodos", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const opciones = z
      .object({
        monto: z.string().regex(/^\d+(\.\d+)?$/, "El monto no es un número válido").optional(),
        cajaId: z.number().int().positive().optional(), // a dónde entra (me debe) o de dónde sale (yo le debo); sin caja no mueve ninguna
        metodo: z.string().trim().max(40).optional(),
        referencia: z.string().trim().max(80).optional(),
      })
      .parse(req.body ?? {});
    res.json(await saldarPorOtrosMetodos(id, req.user!.id, opciones));
  } catch (err) {
    next(err);
  }
});

// Dos cuentas del mismo cliente en una sola: los movimientos de esta pasan a la otra
cuentasCorrientesRouter.post("/:id/unir", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const { destinoId } = z.object({ destinoId: z.number().int().positive() }).parse(req.body);
    res.json(await unirCuentasCorrientes(id, destinoId));
  } catch (err) {
    next(err);
  }
});

// Cuentas por Cobrar: cambiar de grupo a un cliente
cuentasCorrientesRouter.put("/:id/grupo", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const { grupo } = z.object({ grupo: z.string().max(60).nullable() }).parse(req.body);
    res.json(await cambiarGrupoCobro(id, grupo));
  } catch (err) {
    next(err);
  }
});

// En qué moneda se le cobra (y a qué tasa manual) cuando no es la de la contabilidad
cuentasCorrientesRouter.put("/:id/cobro", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const datos = z.object({ monedaCobroId: z.number().int().nullable(), tasaCobro: z.string().optional() }).parse(req.body);
    res.json(await configurarCobroCuenta(id, datos));
  } catch (err) {
    next(err);
  }
});

// Últimas tasas y comisiones usadas, para reutilizarlas al cargar un movimiento
cuentasCorrientesRouter.get("/:id/tasas-recientes", requireAuth, async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    res.json(await obtenerTasasRecientes(id));
  } catch (err) {
    next(err);
  }
});

// Cierre diario de la cuenta: queda anotado el saldo con el que cerró ese día
cuentasCorrientesRouter.post("/:id/cierres", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const { dia } = z.object({ dia: fechaDia }).parse(req.body);
    res.status(201).json(await cerrarDiaCuentaCorriente(id, dia, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// La tasa que queda puesta en el formulario de la cuenta
cuentasCorrientesRouter.put("/:id/tasa-habitual", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const { tasa } = z.object({ tasa: z.string() }).parse(req.body);
    res.json(await guardarTasaHabitual(id, tasa));
  } catch (err) {
    next(err);
  }
});

// La imagen del comprobante de un movimiento: guardarla y verla
cuentasCorrientesRouter.post(
  "/movimientos/:id/comprobante",
  requireAuth,
  requireRole("ADMIN", "ASESOR", "CAJERO"),
  upload.single("imagen"),
  async (req, res, next) => {
    try {
      const id = entero(req.params.id);
      if (id === undefined) return res.status(400).json({ error: "id inválido" });
      if (!req.file) return res.status(400).json({ error: "Adjuntá la imagen del comprobante" });
      if (!/^image\/(jpeg|png|webp|gif)$/.test(req.file.mimetype)) return res.status(400).json({ error: "El comprobante tiene que ser una imagen (JPG, PNG o WebP)" });
      res.status(201).json(await guardarComprobanteMovimiento(id, req.file.buffer, req.file.mimetype));
    } catch (err) {
      next(err);
    }
  }
);

// La captura de cada transferencia de una confirmación armada con varias
cuentasCorrientesRouter.post(
  "/transferencias/:id/comprobante",
  requireAuth,
  requireRole("ADMIN", "ASESOR", "CAJERO"),
  upload.single("imagen"),
  async (req, res, next) => {
    try {
      const id = entero(req.params.id);
      if (id === undefined) return res.status(400).json({ error: "id inválido" });
      if (!req.file) return res.status(400).json({ error: "Adjuntá la imagen del comprobante" });
      if (!/^image\/(jpeg|png|webp|gif)$/.test(req.file.mimetype)) return res.status(400).json({ error: "El comprobante tiene que ser una imagen (JPG, PNG o WebP)" });
      res.status(201).json(await guardarComprobanteTransferencia(id, req.file.buffer, req.file.mimetype));
    } catch (err) {
      next(err);
    }
  }
);
cuentasCorrientesRouter.get("/transferencias/:id/comprobante", requireAuth, async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    res.json(await urlComprobanteTransferencia(id));
  } catch (err) {
    next(err);
  }
});

cuentasCorrientesRouter.get("/movimientos/:id/comprobante", requireAuth, async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    res.json(await urlComprobanteMovimiento(id));
  } catch (err) {
    next(err);
  }
});

// El movimiento en proceso de confirmación (ej. Western Union) ya fue verificado
cuentasCorrientesRouter.post("/movimientos/:id/confirmar", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    res.json(await confirmarMovimiento(id, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Confirmaciones: los últimos movimientos del cliente, de todas sus cuentas
cuentasCorrientesRouter.get("/cliente/:terceroId/ultimos", requireAuth, async (req, res, next) => {
  try {
    const terceroId = z.coerce.number().int().positive().parse(req.params.terceroId);
    const modulo = z.enum(["CORRIENTE", "POR_COBRAR", "POR_PAGAR", "CAJA"]).default("CAJA").parse(req.query.modulo);
    res.json(await ultimosMovimientosCliente(terceroId, modulo));
  } catch (err) {
    next(err);
  }
});

// ¿Ya hay una operación igual por ese medio, en cualquier cliente? (Zelle no trae número de transferencia)
cuentasCorrientesRouter.get("/movimientos/operacion-igual", requireAuth, async (req, res, next) => {
  try {
    const q = z.object({ canalId: z.coerce.number().int().positive(), montos: z.string().regex(/^[0-9.]+(,[0-9.]+){0,3}$/) }).parse(req.query);
    res.json({ movimiento: await buscarOperacionIgual(q.canalId, q.montos.split(","), entero(req.query.cuentaId)) });
  } catch (err) {
    next(err);
  }
});

// ¿Ya se registró un movimiento con esa referencia, o con una parecida? (para no cargarlo dos veces)
cuentasCorrientesRouter.get("/movimientos/parecidos/:numero", requireAuth, async (req, res, next) => {
  try {
    const numero = z.string().regex(/^[A-Za-z0-9-]{4,40}$/).parse(req.params.numero);
    // ?canalId=: solo dentro de ese medio de pago (Bancolombia, Nequi, Zelle…)
    res.json(await buscarCapturasParecidas(numero, entero(req.query.canalId)));
  } catch (err) {
    next(err);
  }
});

// Eliminar la cuenta: deja de aparecer en las listas (los movimientos se conservan)
cuentasCorrientesRouter.delete("/:id", requireAuth, requireRole("ADMIN", "ASESOR"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    await eliminarCuentaCorriente(id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Confirmación al cliente por el WhatsApp conectado al sistema (ej. "he recibido tanto")
cuentasCorrientesRouter.post("/:id/avisar", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    // linea: por cuál de los WhatsApp vinculados sale (1 Bolívares, 2 Pesos, 3 Dólares)
    const { texto, linea } = z.object({ texto: z.string().trim().min(1).max(2000), linea: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1) }).parse(req.body);
    await avisarClientePorWhatsApp(id, texto, req.user!.id, linea);
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// La misma hoja, descargada como Excel
cuentasCorrientesRouter.get("/:id/excel", requireAuth, async (req, res, next) => {
  try {
    const id = entero(req.params.id);
    if (id === undefined) return res.status(400).json({ error: "id inválido" });
    const filtros = z.object({ desde: fechaDia.optional(), hasta: fechaDia.optional() }).parse({
      desde: req.query.desde || undefined,
      hasta: req.query.hasta || undefined,
    });
    const archivo = await generarExcelEstadoCuenta(id, filtros);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="estado-cuenta-${id}.xlsx"`);
    res.send(archivo);
  } catch (err) {
    next(err);
  }
});

cuentasCorrientesRouter.post(
  "/movimientos/:id/anular",
  requireAuth,
  requireRole("ADMIN", "ASESOR"),
  async (req, res, next) => {
    try {
      const id = entero(req.params.id);
      if (id === undefined) return res.status(400).json({ error: "id inválido" });
      res.status(201).json(await anularMovimiento(id, req.user!.id));
    } catch (err) {
      next(err);
    }
  }
);

cuentasCorrientesRouter.get("/:id/movimientos", requireAuth, async (req, res, next) => {
  try {
    const idParam = req.params.id;
    const id = idParam ? Number(idParam) : NaN;
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });

    const result = await pool.query(
      `SELECT * FROM movimientos_cuenta_corriente WHERE cuenta_corriente_id = $1 ORDER BY fecha, id`,
      [id]
    );
    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

// Lee la imagen de un comprobante y devuelve referencia, monto y fecha para llenar el movimiento
cuentasCorrientesRouter.post(
  "/leer-comprobante",
  requireAuth,
  requireRole("ADMIN", "ASESOR", "CAJERO"),
  upload.single("imagen"),
  async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "Adjuntá la imagen del comprobante" });
      if (!/^image\/(jpeg|png|webp|gif)$/.test(req.file.mimetype)) return res.status(400).json({ error: "El comprobante tiene que ser una imagen (JPG, PNG o WebP)" });
      res.json(await leerComprobante(req.file.buffer, req.file.mimetype));
    } catch (err) {
      next(err);
    }
  }
);

// Verificador antifraude de comprobantes Zelle: dictamen de riesgo (no confirma que el dinero haya llegado)
cuentasCorrientesRouter.post("/verificar-zelle", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), upload.single("imagen"), async (req, res, next) => {
  try {
    if (!req.file || !/^image\/(jpeg|png|webp|gif)$/.test(req.file.mimetype)) return res.status(400).json({ error: "Adjuntá la imagen del comprobante" });
    res.json(await verificarZelle(req.file.buffer, req.file.mimetype, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// David autoriza un Zelle bloqueado (se revisa adentro que sea él)
cuentasCorrientesRouter.post("/verificar-zelle/autorizar", requireAuth, async (req, res, next) => {
  try {
    const { numero } = z.strictObject({ numero: z.string().min(6).max(60) }).parse(req.body);
    await autorizarZelle(numero, req.user!.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// David marca como falso uno que el verificador dejó pasar (se revisa adentro que sea él)
cuentasCorrientesRouter.post("/verificar-zelle/falso", requireAuth, async (req, res, next) => {
  try {
    const { numero } = z.strictObject({ numero: z.string().min(6).max(60) }).parse(req.body);
    await marcarZelleFalso(numero, req.user!.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// El texto de la captura leído en el servidor: respaldo cuando el navegador no puede leerla y la IA no está
cuentasCorrientesRouter.post(
  "/leer-texto",
  requireAuth,
  requireRole("ADMIN", "ASESOR", "CAJERO"),
  upload.single("imagen"),
  async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "Adjuntá la imagen del comprobante" });
      if (!/^image\/(jpeg|png|webp|gif)$/.test(req.file.mimetype)) return res.status(400).json({ error: "El comprobante tiene que ser una imagen (JPG, PNG o WebP)" });
      res.json({ texto: await leerTextoEnServidor(req.file.buffer) });
    } catch (err) {
      next(err);
    }
  }
);

// ---------- Registrar movimiento ----------

const movimientoSchema = z.object({
  cuentaId: z.number().int().positive().optional(),
  modulo: z.enum(["CORRIENTE", "POR_COBRAR", "POR_PAGAR", "CAJA"]).optional(),
  terceroId: z.number().int(),
  canalId: z.number().int(),
  monedaId: z.number().int(),
  tipo: z.enum(["COMPRA", "VENTA", "ABONO", "CARGO", "AJUSTE"]),
  monto: z.string().optional(), // si falta, se calcula como cantidadBase x tasa
  descripcion: z.string().optional(),
  cantidadBase: z.string().optional(),
  monedaBaseId: z.number().int().optional(),
  tasa: z.string().optional(),
  tasaEsPorcentaje: z.boolean().optional(),
  comisionDescontada: z.boolean().optional(),
  comisionIncluida: z.boolean().optional(),
  canalMovimientoId: z.number().int().optional(),
  estadoConfirmacion: z.enum(["EN_PROCESO", "CONFIRMADA"]).optional(),
  // se le paga enseguida desde una cuenta de la empresa (lo hace la pantalla después): no se da por pagada sola
  pagoAparte: z.boolean().optional(),
  cuentaDestino: z.string().max(120).optional(),
  // Confirmaciones: las transferencias con que se armó el movimiento
  transferencias: z
    .array(
      z.object({
        referencia: z.string().max(120).optional(),
        remitente: z.string().max(120).optional(),
        cantidad: z.string(),
        formula: z.enum(["TASA", "DIVIDIR", "COMISION", "DIRECTO"]),
        valor: z.string().optional(),
        resultado: z.string(),
      })
    )
    .max(50)
    .optional(),
  totalEnviado: z.string().optional(),
  transaccionId: z.number().int().optional(),
  fecha: z.string().optional(),
  categoriaId: z.number().int().optional(),
  // Opcional: si este movimiento también mueve efectivo/banco real
  cajaId: z.number().int().optional(),
  montoCaja: z.string().optional(),
  monedaCajaId: z.number().int().optional(),
  metodoPagoId: z.number().int().optional(),
  // qué fue, en el movimiento de la caja (ej. la cuenta de la empresa que se alimentó con el capture)
  observacionCaja: z.string().max(200).optional(),
  referenciaCaja: z.string().max(60).optional(),
  // huella (SHA-256) de cada foto del comprobante: la misma foto no entra dos veces
  huellasComprobante: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(20).optional(),
  // ya vio el aviso de "parece repetida" y dijo que es otra transferencia
  confirmarDoble: z.boolean().optional(),
});

// Corregir un movimiento mal cargado: solo administradores
const editarMovimientoSchema = z.object({
  descripcion: z.string().trim().min(1).max(300).optional(),
  fecha: z.string().datetime({ offset: true }).optional(),
  cuentaDestino: z.string().max(120).nullable().optional(),
  cantidadBase: z.string().nullable().optional(),
  tasa: z.string().nullable().optional(),
  tasaEsPorcentaje: z.boolean().optional(),
  monto: z.string().optional(),
});
cuentasCorrientesRouter.put("/movimientos/:id", requireAuth, requireRole("ADMIN"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    res.json(await editarMovimientoCuentaCorriente(id, editarMovimientoSchema.parse(req.body), req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Pasar un movimiento cargado en el cliente equivocado a la cuenta que era (solo administradores)
cuentasCorrientesRouter.post("/movimientos/:id/mover", requireAuth, requireRole("ADMIN"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    const { cuentaId } = z.object({ cuentaId: z.number().int().positive() }).parse(req.body);
    res.json(await moverMovimientoCuentaCorriente(id, cuentaId, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Confirmaciones: pagar al cliente por otro método (no pasa a taquilla) desde una cuenta de la empresa
// Confirmaciones: una parte se paga ya por una cuenta de la empresa y el resto queda para retirar en efectivo
cuentasCorrientesRouter.post("/movimientos/:id/pagar-parte", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "id inválido" });
    const d = z.object({ cajaId: z.number().int().positive(), monto: z.string().regex(/^\d+(\.\d+)?$/, "El monto no es un número válido") }).parse(req.body);
    res.json(await pagarParteConfirmacion(id, d.cajaId, d.monto, req.user!.id));
  } catch (err) {
    next(err);
  }
});

cuentasCorrientesRouter.post("/movimientos/:id/pagar-otro-metodo", requireAuth, requireRole("ADMIN", "ASESOR", "CAJERO"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    // envio: en bolívares, cómo se le mandó (pago móvil P2P, P2C, C2P o transferencia): se descuenta la comisión del banco
    const { cajaId, envio } = z.object({ cajaId: z.number().int().positive(), envio: z.enum(["P2P", "P2C", "C2P", "TRANSFERENCIA"]).optional() }).parse(req.body);
    res.json(await pagarConfirmacionPorOtroMetodo(id, cajaId, req.user!.id, envio));
  } catch (err) {
    next(err);
  }
});

// Volver a activar un movimiento anulado: solo administradores
cuentasCorrientesRouter.post("/movimientos/:id/reactivar", requireAuth, requireRole("ADMIN"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    res.json(await reactivarMovimientoCuentaCorriente(id, req.user!.id));
  } catch (err) {
    next(err);
  }
});

cuentasCorrientesRouter.post(
  "/movimientos",
  requireAuth,
  requireRole("ADMIN", "ASESOR", "CAJERO"),
  async (req, res, next) => {
    try {
      const { pagoAparte, ...data } = movimientoSchema.parse(req.body);
      const resultado = await registrarMovimientoCuentaCorriente({ ...data, usuarioId: req.user!.id, revisarReferencia: true });
      // Confirmaciones en bolívares: se le transfiere, no se retira en taquilla. Queda pagada y sin deuda.
      if (!pagoAparte) await pagarBolivaresPorTransferencia(resultado.movimiento.id, req.user!.id);
      res.status(201).json(resultado);
    } catch (err) {
      next(err);
    }
  }
);

// ---------- Importar saldos iniciales (opcional, una sola vez) ----------

cuentasCorrientesRouter.post(
  "/importar-saldos-iniciales",
  requireAuth,
  requireRole("ADMIN"),
  upload.single("archivo"),
  async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "Debes adjuntar el archivo con el campo 'archivo'" });
      }
      const resultados: ResultadoFila[] = await importarSaldosIniciales(req.file.buffer, req.user!.id);
      const exitosas = resultados.filter((r: ResultadoFila) => r.ok).length;
      const fallidas = resultados.filter((r: ResultadoFila) => !r.ok).length;
      res.status(207).json({ resumen: { exitosas, fallidas, total: resultados.length }, detalle: resultados });
    } catch (err) {
      next(err);
    }
  }
);