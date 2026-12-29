/**
 * Confirmar o cancelar un borrador. Es el ÚNICO sitio donde la asistente escribe, y solo porque el dueño tocó
 * «Confirmar» en su pantalla.
 */
import { crearCaller, ErrorApi, redact } from "./caller";
import * as db from "./db";
import { runTool } from "./tools";

// Compara sin importar el orden de las claves (jsonb las reordena)
const canon = (x: unknown): unknown =>
  Array.isArray(x)
    ? x.map(canon)
    : x && typeof x === "object"
      ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon((x as Record<string, unknown>)[k])]))
      : x;
export const iguales = (a: unknown, b: unknown) => JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null));

export type Decision = { ok: true; summary?: string; avisos?: string[] } | { ok: false; status: number; error: string };
const falla = (status: number, error: string): Decision => ({ ok: false, status, error });

export async function confirmar({ id, userId, auth, fetchImpl }: { id: string; userId: number; auth: string; fetchImpl?: typeof fetch }): Promise<Decision> {
  const previo = await db.borrador(id, userId);
  if (!previo) return falla(404, "No encontré ese borrador.");
  if (previo.status !== "PENDIENTE") return falla(409, previo.status === "EJECUTANDO" ? "Ya se está ejecutando." : "Ese borrador ya se decidió.");
  const registro = { userId, conversationId: previo.conversation_id, draftId: id, tool: previo.tool, params: previo.request.params };
  if (db.vencido(previo)) {
    await db.cancelarBorradores([id], userId, "vencido");
    await db.auditar({ ...registro, accion: "vencido" });
    return falla(410, `Ese borrador venció (duran ${db.MINUTOS_BORRADOR} minutos). Pídemelo otra vez.`);
  }

  const d = await db.tomarBorrador(id, userId);
  if (!d) return falla(409, "Ese borrador ya se está ejecutando.");

  const terminar = async (status: "CONFIRMADO" | "ERROR", http: number, error: string | null, avisos: string[] = []): Promise<Decision> => {
    await db.terminarBorrador(id, status, redact({ ...(error ? { error } : {}), avisos }));
    await db.auditar({ ...registro, accion: status === "CONFIRMADO" ? "confirmado" : "error", result: error ?? "Ejecutado" });
    return error ? falla(http, error) : { ok: true, summary: d.summary, avisos };
  };

  try {
    // Se vuelve a preparar con los mismos datos: si algo cambió desde que se mostró, no se ejecuta
    const leer = crearCaller({ auth, fetchImpl });
    const ahora = await runTool(d.tool, d.request.params, { get: (ruta) => leer("GET", ruta) });
    if (!ahora.ok || !ahora.borrador) return await terminar("ERROR", 409, (JSON.parse(ahora.content) as { error: string }).error);
    if (!iguales(ahora.borrador.calls, d.request.calls) || !iguales(ahora.borrador.firma, d.request.firma)) {
      return await terminar("ERROR", 409, "Algo cambió desde que preparé esto, así que no lo ejecuté. Pídemelo otra vez.");
    }

    const escribir = crearCaller({ auth, soloLectura: false, draftId: id, fetchImpl });
    const calls = d.request.calls as { method: string; path: string; body: unknown }[];
    for (const c of calls) await escribir(c.method, c.path, c.body);
    return await terminar("CONFIRMADO", 200, null);
  } catch (e) {
    if (e instanceof ErrorApi) {
      // "parece repetido" no se fuerza nunca: lo decide una persona en el panel
      if (e.codigo === "POSIBLE_DOBLE") return terminar("ERROR", 409, `${e.message} No lo forcé: míralo en el panel y, si de verdad es otro, regístralo allá.`);
      return terminar("ERROR", e.status && e.status < 500 ? e.status : 502, e.message);
    }
    console.error("[asistente] confirmar:", (e as Error).message);
    return terminar("ERROR", 502, "No se pudo ejecutar. Revisa en el panel si quedó hecho antes de repetirlo.");
  }
}

export async function cancelar({ id, userId }: { id: string; userId: number }): Promise<Decision> {
  const [d] = await db.cancelarBorradores([id], userId, "cancelado por el usuario");
  if (!d) return falla(409, "Ese borrador ya no se puede cancelar.");
  await db.auditar({ userId, conversationId: d.conversation_id, draftId: id, accion: "cancelado", tool: d.tool, params: d.request.params });
  return { ok: true };
}
