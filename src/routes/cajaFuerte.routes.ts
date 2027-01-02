import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth";
import { obtenerCajaFuerte, registrarMovimientoCajaFuerte } from "../services/cajaFuerte.service";
import { corregirMovimientoCajaFuerte } from "../services/correccionCajaFuerte.service";

export const cajaFuerteRouter = Router();
// La ven administración y caja; solo administración ingresa o egresa dinero
const VER = requireRole("ADMIN", "CAJERO");
const MOVER = requireRole("ADMIN");

const filtrosSchema = z.object({
  pagina: z.coerce.number().int().min(1).optional(),
  porPagina: z.coerce.number().int().min(5).max(100).optional(),
  moneda: z.enum(["USD", "COP", "EUR"]).optional(),
  tipo: z.enum(["INGRESO", "EGRESO"]).optional(),
  cajaId: z.coerce.number().int().optional(),
  buscar: z.string().max(100).optional(),
});

// Saldos en dólares, pesos y euros, lo de hoy y los movimientos paginados
cajaFuerteRouter.get("/", requireAuth, VER, async (req, res, next) => {
  try {
    res.json(await obtenerCajaFuerte(filtrosSchema.parse(req.query), req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Ingresar o egresar dinero, con su concepto
cajaFuerteRouter.post("/movimientos", requireAuth, MOVER, async (req, res, next) => {
  try {
    const datos = z
      .object({ tipo: z.enum(["INGRESO", "EGRESO"]), monedaCodigo: z.enum(["USD", "COP", "EUR"]), monto: z.string(), concepto: z.string().max(300), porPagina: z.number().int().optional() })
      .parse(req.body);
    await registrarMovimientoCajaFuerte({ ...datos, usuarioId: req.user!.id });
    // vuelve la primera página, con el movimiento nuevo arriba
    res.status(201).json(await obtenerCajaFuerte({ porPagina: datos.porPagina }, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Corregir o eliminar un movimiento cargado a mano: solo David y Yisel (se revisa adentro), siempre con el motivo
const idSchema = z.coerce.number().int().positive();
const motivoSchema = z.string().max(300);
cajaFuerteRouter.put("/movimientos/:id", requireAuth, VER, async (req, res, next) => {
  try {
    const { motivo, ...cambio } = z
      .strictObject({ tipo: z.enum(["INGRESO", "EGRESO"]), monedaCodigo: z.enum(["USD", "COP", "EUR"]), monto: z.string().max(30), concepto: z.string().max(300), motivo: motivoSchema })
      .parse(req.body);
    await corregirMovimientoCajaFuerte(idSchema.parse(req.params.id), cambio, motivo, req.user!.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

cajaFuerteRouter.post("/movimientos/:id/eliminar", requireAuth, VER, async (req, res, next) => {
  try {
    const { motivo } = z.strictObject({ motivo: motivoSchema }).parse(req.body);
    await corregirMovimientoCajaFuerte(idSchema.parse(req.params.id), null, motivo, req.user!.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
