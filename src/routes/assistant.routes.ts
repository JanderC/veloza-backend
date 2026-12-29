import { Router } from "express";
import { requireAuth } from "../middleware/auth";
import { duenoActivo } from "../services/assistant/acceso";
import { hayClave, NOMBRE_ASISTENTE } from "../services/assistant/config";

export const assistantRouter = Router();

assistantRouter.use(requireAuth);

/** Si el panel debe mostrar a la asistente. A quien no es dueño se le responde 403 y no ve nada. */
assistantRouter.get("/status", async (req, res, next) => {
  try {
    const dueno = await duenoActivo(req.user!.id);
    if (!dueno) return res.status(403).json({ error: "No tienes acceso al asistente" });
    res.json({ nombre: NOMBRE_ASISTENTE, trato: dueno.trato, configured: hayClave() });
  } catch (err) {
    next(err);
  }
});
