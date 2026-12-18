import { Router } from "express";
import multer from "multer";
import { cargarExtracto, libroBanco, revisarExtracto, textoDeArchivo } from "../services/libroBancos.service";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth";
import {
  cargarSaldoBanco,
  crearCuentaBanco,
  guardarBorrador,
  obtenerBorrador,
  guardarCuadre,
  listarCuadres,
  movimientoBanco,
  movimientosBanco,
  obtenerCuadre,
  obtenerDatosDelSistema,
  renombrarCuentaBanco,
  eliminarCuentaBanco,
  transferirEntreBancos,
  agregarDatoBanco,
  listarDatosBanco,
  quitarDatoBanco,
} from "../services/capital.service";

export const capitalRouter = Router();
// El capital de giros lo ve y lo llena solo el administrador
const SOLO_ADMIN = requireRole("ADMIN");

// Lo que el sistema ya sabe: saldos de las cajas y confirmaciones sin pagar
capitalRouter.get("/sistema", requireAuth, SOLO_ADMIN, async (_req, res, next) => {
  try {
    res.json(await obtenerDatosDelSistema());
  } catch (err) {
    next(err);
  }
});

capitalRouter.get("/cuadres", requireAuth, SOLO_ADMIN, async (_req, res, next) => {
  try {
    res.json(await listarCuadres());
  } catch (err) {
    next(err);
  }
});

capitalRouter.get("/cuadres/:id", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    res.json(await obtenerCuadre(id));
  } catch (err) {
    next(err);
  }
});

const cuadreSchema = z.object({
  datos: z.record(z.unknown()),
  capitalCop: z.number().finite(),
  capitalDivisa: z.number().finite(),
  capitalDivisaCop: z.number().finite(),
  nota: z.string().max(500).optional(),
});

capitalRouter.post("/cuadres", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    res.status(201).json(await guardarCuadre(cuadreSchema.parse(req.body), req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Cuentas de banco de la empresa: crear una y cargarle su saldo real
capitalRouter.post("/bancos", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const d = z.object({ nombre: z.string().trim().min(2).max(80), moneda: z.enum(["COP", "VES", "USD", "USDT", "EUR"]) }).parse(req.body);
    res.status(201).json(await crearCuentaBanco(d.nombre, d.moneda));
  } catch (err) {
    next(err);
  }
});

capitalRouter.post("/bancos/:id/saldo", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    const d = z.object({ moneda: z.enum(["COP", "VES", "USD", "USDT", "EUR"]), saldo: z.string().regex(/^-?\d+(\.\d+)?$/, "El saldo no es un número válido") }).parse(req.body);
    res.json(await cargarSaldoBanco(id, d.moneda, d.saldo, req.user!.id));
  } catch (err) {
    next(err);
  }
});

const MONEDA = z.enum(["COP", "VES", "USD", "USDT", "EUR"]);
const MONTO = z.string().regex(/^\d+(\.\d+)?$/, "El monto no es un número válido");
const idDe = (v: string | undefined) => {
  const id = Number(v);
  return Number.isInteger(id) && id > 0 ? id : null;
};

// Cambiarle el nombre a una cuenta de banco
capitalRouter.put("/bancos/:id", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.id);
    if (!id) return res.status(400).json({ error: "id inválido" });
    const { nombre } = z.object({ nombre: z.string().trim().min(2).max(80) }).parse(req.body);
    res.json(await renombrarCuentaBanco(id, nombre));
  } catch (err) {
    next(err);
  }
});

// Quitar una cuenta de banco (queda inactiva, con su historial)
capitalRouter.delete("/bancos/:id", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.id);
    if (!id) return res.status(400).json({ error: "id inválido" });
    res.json(await eliminarCuentaBanco(id));
  } catch (err) {
    next(err);
  }
});

// Un ingreso o un egreso en una cuenta de banco
capitalRouter.post("/bancos/:id/movimiento", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.id);
    if (!id) return res.status(400).json({ error: "id inválido" });
    const d = z.object({ tipo: z.enum(["INGRESO", "EGRESO"]), moneda: MONEDA, monto: MONTO, nota: z.string().trim().min(2, "Escribí qué fue").max(200) }).parse(req.body);
    res.status(201).json(await movimientoBanco(id, d, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// El libro contable de una cuenta de banco: qué entró y qué salió, quién, de qué cliente y con qué referencia
capitalRouter.get("/bancos/:id/libro", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.id);
    if (!id) return res.status(400).json({ error: "id inválido" });
    const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
    const f = z.object({ desde: fecha, hasta: fecha, buscar: z.string().max(80).optional() }).parse(req.query);
    res.json(await libroBanco(id, f));
  } catch (err) {
    next(err);
  }
});

// Estado de cuenta del banco (PDF, o el mismo texto en MD/TXT): primero se revisa y después se carga
const subirExtracto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const cajaDelForm = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);
capitalRouter.post("/bancos/extracto/revisar", requireAuth, SOLO_ADMIN, subirExtracto.single("archivo"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Elegí el archivo del estado de cuenta" });
    const texto = await textoDeArchivo(req.file.buffer, req.file.originalname, req.file.mimetype);
    res.json(await revisarExtracto(texto, cajaDelForm(req.body?.cajaId)));
  } catch (err) {
    next(err);
  }
});
capitalRouter.post("/bancos/extracto/cargar", requireAuth, SOLO_ADMIN, subirExtracto.single("archivo"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Elegí el archivo del estado de cuenta" });
    const texto = await textoDeArchivo(req.file.buffer, req.file.originalname, req.file.mimetype);
    res.status(201).json(await cargarExtracto(texto, req.file.originalname, cajaDelForm(req.body?.cajaId), req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Los últimos movimientos de una cuenta de banco
capitalRouter.get("/bancos/:id/movimientos", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.id);
    if (!id) return res.status(400).json({ error: "id inválido" });
    res.json(await movimientosBanco(id));
  } catch (err) {
    next(err);
  }
});

// Con qué se reconoce la cuenta en un capture: número de cuenta o pago móvil (cédula, banco y teléfono)
capitalRouter.get("/bancos/:id/datos", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.id);
    if (!id) return res.status(400).json({ error: "id inválido" });
    res.json(await listarDatosBanco(id));
  } catch (err) {
    next(err);
  }
});

const datoBancoSchema = z.object({
  tipo: z.enum(["CUENTA", "PAGO_MOVIL"]),
  banco: z.string().max(10).optional(),
  numero: z.string().max(40).optional(),
  cedula: z.string().max(20).optional(),
  telefono: z.string().max(20).optional(),
});
capitalRouter.post("/bancos/:id/datos", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.id);
    if (!id) return res.status(400).json({ error: "id inválido" });
    res.status(201).json(await agregarDatoBanco(id, datoBancoSchema.parse(req.body), req.user!.id));
  } catch (err) {
    next(err);
  }
});

capitalRouter.delete("/bancos/datos/:datoId", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const id = idDe(req.params.datoId);
    if (!id) return res.status(400).json({ error: "id inválido" });
    res.json(await quitarDatoBanco(id));
  } catch (err) {
    next(err);
  }
});

// Pasar plata de una cuenta de banco a otra
capitalRouter.post("/bancos/transferir", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const d = z
      .object({ origenId: z.number().int().positive(), destinoId: z.number().int().positive(), moneda: MONEDA, monto: MONTO, nota: z.string().max(200).optional() })
      .parse(req.body);
    res.status(201).json(await transferirEntreBancos(d, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Lo que se va escribiendo (tasas, filas a mano), guardado al instante
capitalRouter.get("/borrador", requireAuth, SOLO_ADMIN, async (_req, res, next) => {
  try {
    res.json(await obtenerBorrador());
  } catch (err) {
    next(err);
  }
});

capitalRouter.put("/borrador", requireAuth, SOLO_ADMIN, async (req, res, next) => {
  try {
    const { datos } = z.object({ datos: z.record(z.unknown()) }).parse(req.body);
    res.json(await guardarBorrador(datos, req.user!.id));
  } catch (err) {
    next(err);
  }
});
