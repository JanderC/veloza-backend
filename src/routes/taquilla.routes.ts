import { Router, type Request } from "express";
import { z } from "zod";
import multer from "multer";
import { requireAuth, requireRole } from "../middleware/auth";
import {
  abrirSesionTaquilla,
  anularOperacionTaquilla,
  buscarSolicitudesPagadas,
  cerrarSesionTaquilla,
  confirmarOperacionTaquilla,
  confirmarSolicitudEnTaquilla,
  historialTaquilla,
  crearOperacionTaquilla,
  enTaquilla,
  moverConCajaFuerte,
  guardarComprobanteOperacion,
  moverCajaTaquilla,
  buscarDeudores,
  movimientoDeudaTaquilla,
  obtenerTaquilla,
  pagarSolicitud,
  urlComprobanteOperacion,
  cajaDeTaquilla,
} from "../services/taquilla.service";
import { movimientosDeCaja } from "../services/cajaFuerte.service";

// El mismo router atiende todas las taquillas: montado en /taquilla es la 1, en /taquilla-2 la 2, y así con las que se creen.
export const taquillaRouter = Router();
function t<T>(req: Request, fn: () => Promise<T>) {
  return enTaquilla(Number(/\/taquilla-(\d+)$/.exec(req.baseUrl)?.[1] ?? 1), fn);
}
const ROLES = requireRole("ADMIN", "ASESOR", "CAJERO");
const porMoneda = z.object({ COP: z.string().optional(), USD: z.string().optional(), EUR: z.string().optional() });

// La caja con su sesión, las solicitudes por pagar, las pagadas y el último cuadre
taquillaRouter.get("/", requireAuth, ROLES, async (req, res, next) => {
  try {
    res.json(await t(req, () => obtenerTaquilla()));
  } catch (err) {
    next(err);
  }
});

// Abrir la caja: con cuánto efectivo arranca en cada moneda
taquillaRouter.post("/sesion/abrir", requireAuth, ROLES, async (req, res, next) => {
  try {
    const { montos, desdeCajaFuerte } = z.object({ montos: porMoneda, desdeCajaFuerte: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await t(req, () => abrirSesionTaquilla({ montos, desdeCajaFuerte, usuarioId: req.user!.id })));
  } catch (err) {
    next(err);
  }
});

// Cerrar y cuadrar: lo contado en cada moneda contra lo que debía haber
taquillaRouter.post("/sesion/cerrar", requireAuth, ROLES, async (req, res, next) => {
  try {
    const { contado } = z.object({ contado: porMoneda }).parse(req.body);
    res.json(await t(req, () => cerrarSesionTaquilla({ contado, usuarioId: req.user!.id })));
  } catch (err) {
    next(err);
  }
});

// Deudas y préstamos (Cuentas por Cobrar): buscar el cliente
taquillaRouter.get("/deudores", requireAuth, ROLES, async (req, res, next) => {
  try {
    res.json(await buscarDeudores(String(req.query.buscar ?? "")));
  } catch (err) {
    next(err);
  }
});

// El cliente pagó su deuda en la taquilla (entra a la caja) o se le prestó (sale de la caja): va a su cuenta por cobrar
taquillaRouter.post("/deudas", requireAuth, ROLES, async (req, res, next) => {
  try {
    const datos = z
      .object({
        terceroId: z.number().int().positive(),
        monedaCodigo: z.enum(["COP", "USD", "EUR"]),
        monto: z.string().regex(/^\d+(\.\d+)?$/, "El monto no es un número válido"),
        tipo: z.enum(["PAGO", "PRESTAMO"]),
        nota: z.string().max(120).optional(),
      })
      .parse(req.body);
    res.status(201).json(await t(req, () => movimientoDeudaTaquilla({ ...datos, usuarioId: req.user!.id })));
  } catch (err) {
    next(err);
  }
});

// Sumar (+) o descontar (-) efectivo de la caja con la sesión abierta
taquillaRouter.post("/caja", requireAuth, ROLES, async (req, res, next) => {
  try {
    const datos = z.object({ monedaCodigo: z.enum(["COP", "USD", "EUR"]), monto: z.string(), referencia: z.string().max(300).optional() }).parse(req.body);
    res.status(201).json(await t(req, () => moverCajaTaquilla({ ...datos, usuarioId: req.user!.id })));
  } catch (err) {
    next(err);
  }
});

// Traer efectivo de la Caja Fuerte a la taquilla, o enviárselo
taquillaRouter.post("/caja-fuerte", requireAuth, ROLES, async (req, res, next) => {
  try {
    const datos = z.object({ monedaCodigo: z.enum(["COP", "USD", "EUR"]), monto: z.string(), sentido: z.enum(["TRAER", "ENVIAR"]), referencia: z.string().max(300).optional() }).parse(req.body);
    res.status(201).json(await t(req, () => moverConCajaFuerte({ ...datos, usuarioId: req.user!.id })));
  } catch (err) {
    next(err);
  }
});

// Solicitudes ya pagadas que coinciden con lo buscado, en cualquiera de las dos taquillas
taquillaRouter.get("/solicitudes/pagadas", requireAuth, ROLES, async (req, res, next) => {
  try {
    res.json(await buscarSolicitudesPagadas(String(req.query.q ?? "")));
  } catch (err) {
    next(err);
  }
});

// Todo lo que entró y salió de la caja de esta taquilla, como hoja de Excel, con buscador (cliente, referencia…)
taquillaRouter.get("/movimientos-caja", requireAuth, ROLES, async (req, res, next) => {
  try {
    const f = z
      .object({
        pagina: z.coerce.number().int().min(1).optional(),
        porPagina: z.coerce.number().int().min(5).max(100).optional(),
        moneda: z.enum(["USD", "COP", "EUR"]).optional(),
        tipo: z.enum(["INGRESO", "EGRESO"]).optional(),
        buscar: z.string().max(100).optional(),
      })
      .parse(req.query);
    res.json(await t(req, async () => movimientosDeCaja((await cajaDeTaquilla()).id, f)));
  } catch (err) {
    next(err);
  }
});

// El historial de la taquilla: sus cierres, lo que entregó, las transferencias que confirmó y sus operaciones
taquillaRouter.get("/historial", requireAuth, ROLES, async (req, res, next) => {
  try {
    const FECHA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    const d = z.object({ desde: FECHA, hasta: FECHA }).parse(req.query);
    res.json(await t(req, () => historialTaquilla(d.desde, d.hasta)));
  } catch (err) {
    next(err);
  }
});

// Confirmar una transferencia en proceso (Western, Zelle) desde la taquilla: queda en el historial de esta taquilla
taquillaRouter.post("/solicitudes/:id/confirmar", requireAuth, ROLES, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "id inválido" });
    res.json(await t(req, () => confirmarSolicitudEnTaquilla(id, req.user!.id)));
  } catch (err) {
    next(err);
  }
});

// "Se pagó": en efectivo descuenta de la caja; por Bancolombia no la toca. En los dos casos salda la cuenta del cliente
taquillaRouter.post("/solicitudes/:id/pagar", requireAuth, ROLES, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    const { medio, retira } = z
      .object({
        medio: z.enum(["EFECTIVO", "BANCOLOMBIA", "OTROS"]).default("EFECTIVO"),
        // retira otra persona (no el cliente): opcional, se guarda lo que se haya escrito
        retira: z
          .object({
            nombre: z.string().trim().max(120).default(""),
            cedula: z.string().trim().max(40).default(""),
            telefono: z.string().trim().max(40).default(""),
          })
          .nullish(),
      })
      .parse(req.body ?? {});
    res.json(await t(req, () => pagarSolicitud(id, req.user!.id, medio, retira && (retira.nombre || retira.cedula || retira.telefono) ? retira : null)));
  } catch (err) {
    next(err);
  }
});

// ---------- Ingresos y egresos de ventanilla ----------
const operacionSchema = z.object({
  tipo: z.enum(["INGRESO", "EGRESO"]),
  cantidad: z.string(),
  monedaOperacion: z.string().min(2).max(10),
  tasa: z.string().optional(),
  dividir: z.boolean().optional(),
  comisionPct: z.string().optional(),
  monedaResultado: z.string().min(2).max(10),
  cajaLado: z.enum(["MONTO", "RESULTADO", "AMBOS"]),
  resultado: z.string().optional(),
  medio: z.enum(["EFECTIVO", "BANCOLOMBIA", "OTROS"]).optional(),
  descripcion: z.string().max(1000).optional(), // varias líneas: es el mensaje que se le envía al cliente
  clienteNombre: z.string().max(120).optional(),
  clienteTelefono: z.string().max(40).optional(),
  clienteCedula: z.string().max(40).optional(),
  confirmada: z.boolean().optional(),
  // ya vio el aviso de "parece repetido" y dijo que es otro
  confirmarDoble: z.boolean().optional(),
});

taquillaRouter.post("/operaciones", requireAuth, ROLES, async (req, res, next) => {
  try {
    res.status(201).json(await t(req, () => crearOperacionTaquilla({ ...operacionSchema.parse(req.body), usuarioId: req.user!.id })));
  } catch (err) {
    next(err);
  }
});

// Confirmar un ingreso pendiente: ahí suma a la caja
taquillaRouter.post("/operaciones/:id/confirmar", requireAuth, ROLES, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    res.json(await t(req, () => confirmarOperacionTaquilla(id, req.user!.id)));
  } catch (err) {
    next(err);
  }
});

taquillaRouter.post("/operaciones/:id/anular", requireAuth, ROLES, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    res.json(await t(req, () => anularOperacionTaquilla(id)));
  } catch (err) {
    next(err);
  }
});

// La imagen del comprobante de un ingreso o egreso: guardarla y verla
const subida = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

taquillaRouter.post("/operaciones/:id/comprobante", requireAuth, ROLES, subida.single("imagen"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    if (!req.file) return res.status(400).json({ error: "Adjuntá la imagen del comprobante" });
    if (!/^image\/(jpeg|png|webp|gif)$/.test(req.file.mimetype)) return res.status(400).json({ error: "El comprobante tiene que ser una imagen (JPG, PNG o WebP)" });
    const { buffer, mimetype } = req.file;
    res.status(201).json(await t(req, () => guardarComprobanteOperacion(id, buffer, mimetype)));
  } catch (err) {
    next(err);
  }
});

taquillaRouter.get("/operaciones/:id/comprobante", requireAuth, ROLES, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "id inválido" });
    res.json(await t(req, () => urlComprobanteOperacion(id)));
  } catch (err) {
    next(err);
  }
});
