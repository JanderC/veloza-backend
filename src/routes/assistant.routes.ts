import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod/v4";
import { requireAuth } from "../middleware/auth";
import { duenoActivo, type Dueno } from "../services/assistant/acceso";
import { chat, mensajeDeError } from "../services/assistant/agent";
import { hayClave, limiteDiario, NOMBRE_ASISTENTE } from "../services/assistant/config";
import * as db from "../services/assistant/db";
import { cancelar, confirmar, type Decision } from "../services/assistant/drafts";

export const assistantRouter = Router();

assistantRouter.use(requireAuth);
// Solo los dueños, y se mira en la tabla en CADA petición (el token dura un año)
assistantRouter.use(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dueno = await duenoActivo(req.user!.id);
    if (!dueno) return res.status(403).json({ error: "No tienes acceso al asistente" });
    res.locals.dueno = dueno;
    next();
  } catch (err) {
    next(err);
  }
});

/** ¿Puede conversar? Necesita la clave y las tablas (migración 062). Sin eso, solo saluda. */
const conversa = async () => hayClave() && (await db.tablasListas());

assistantRouter.get("/status", async (_req, res, next) => {
  try {
    res.json({ nombre: NOMBRE_ASISTENTE, trato: (res.locals.dueno as Dueno).trato, configured: await conversa() });
  } catch (err) {
    next(err);
  }
});

const mensaje = z.strictObject({ message: z.string().trim().min(1).max(2000), conversationId: z.uuid().optional(), voice: z.boolean().optional() });

/** Un mensaje: la respuesta llega a medida que se escribe (eventos conversation, tool, text, draft, error y done). */
assistantRouter.post("/chat", async (req, res, next) => {
  try {
    const cuerpo = mensaje.safeParse(req.body);
    if (!cuerpo.success) return res.status(400).json({ error: "Mensaje no válido (máximo 2.000 caracteres)" });
    if (!(await conversa())) return res.status(503).json({ error: "Todavía no estoy conectada para conversar." });

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    const emit = (evento: string, datos: unknown) => {
      if (!res.writableEnded && !res.destroyed) res.write(`event: ${evento}\ndata: ${JSON.stringify(datos)}\n\n`);
    };
    const latido = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(": sigo aquí\n\n");
    }, 15_000);
    const abortar = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abortar.abort();
    });
    try {
      await chat({
        userId: req.user!.id,
        trato: (res.locals.dueno as Dueno).trato,
        auth: req.headers.authorization!,
        message: cuerpo.data.message,
        conversationId: cuerpo.data.conversationId,
        voice: cuerpo.data.voice,
        limite: limiteDiario(),
        emit,
        signal: abortar.signal,
      });
      emit("done", {});
    } catch (e) {
      // al registro solo va el tipo y el mensaje del error: nunca la clave ni la conversación
      if (!abortar.signal.aborted) console.error("[asistente] chat:", (e as Error).name, (e as Error).message.slice(0, 300));
      emit("error", { error: mensajeDeError(e) });
    } finally {
      clearInterval(latido);
      res.end();
    }
  } catch (err) {
    next(err);
  }
});

const responder = (res: Response, d: Decision) =>
  d.ok ? res.json({ ok: true, summary: d.summary, avisos: d.avisos ?? [] }) : res.status(d.status).json({ error: d.error });

const idBorrador = (req: Request) => {
  const id = String(req.params.id ?? "");
  return /^\d{1,15}$/.test(id) ? id : null;
};

assistantRouter.post("/drafts/:id/confirm", async (req, res, next) => {
  try {
    const id = idBorrador(req);
    if (!id || !(await db.tablasListas())) return res.status(404).json({ error: "No encontré ese borrador." });
    responder(res, await confirmar({ id, userId: req.user!.id, auth: req.headers.authorization! }));
  } catch (err) {
    next(err);
  }
});

assistantRouter.post("/drafts/:id/cancel", async (req, res, next) => {
  try {
    const id = idBorrador(req);
    if (!id || !(await db.tablasListas())) return res.status(404).json({ error: "No encontré ese borrador." });
    responder(res, await cancelar({ id, userId: req.user!.id }));
  } catch (err) {
    next(err);
  }
});
