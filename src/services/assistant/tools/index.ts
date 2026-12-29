/** Todas las herramientas de la asistente: lo que el modelo ve y cómo se ejecutan. Nada genérico: una por cosa. */
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod/v4";
import { ErrorApi, toResult } from "../caller";
import { Aviso, type Ctx, type Herramienta, type Preparado } from "./base";
import { BORRADORES } from "./borradores";
import { calcularCambioTool } from "./calcular";
import { CONSULTAS } from "./consultas";

export const HERRAMIENTAS: Herramienta[] = [...CONSULTAS, calcularCambioTool, ...BORRADORES];
const POR_NOMBRE = new Map(HERRAMIENTAS.map((t) => [t.name, t]));

let paraLaApi: Anthropic.Beta.Messages.BetaTool[] | null = null;
/** Siempre la misma lista y en el mismo orden: si cambiara a mitad de una conversación, la IA la rechaza. */
export function apiTools() {
  return (paraLaApi ??= HERRAMIENTAS.map((t) => {
    const { $schema: _, ...esquema } = z.toJSONSchema(t.schema, { io: "input" });
    return { name: t.name, description: t.description, input_schema: esquema as Anthropic.Beta.Messages.BetaTool.InputSchema, eager_input_streaming: true };
  }));
}

export const etiqueta = (nombre: string) => POR_NOMBRE.get(nombre)?.etiqueta ?? "Consultando…";

export interface Resultado {
  ok: boolean;
  content: string;
  params?: unknown;
  borrador?: Preparado;
}

const fallo = (error: string): Resultado => ({ ok: false, content: JSON.stringify({ error }) });

/** Nunca lanza: cualquier problema vuelve como { ok: false, content } para que el modelo lo explique. */
export async function runTool(nombre: string, entrada: unknown, ctx: Ctx): Promise<Resultado> {
  const t = POR_NOMBRE.get(nombre);
  if (!t) return fallo(`La herramienta "${nombre}" no existe.`);
  try {
    const p = t.schema.safeParse(entrada ?? {});
    if (!p.success) {
      return fallo(`Datos inválidos: ${p.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "datos"}: ${i.message}`).join("; ")}`);
    }
    const r = await t.run(p.data, ctx);
    if (t.borrador) {
      const borrador = r as Preparado;
      return { ok: true, borrador, params: p.data, content: toResult({ summary: borrador.summary, details: borrador.details }) };
    }
    return { ok: true, params: p.data, content: toResult(r) };
  } catch (e) {
    if (e instanceof Aviso || e instanceof ErrorApi) return fallo(e.message);
    console.error(`[asistente] ${nombre}:`, (e as Error).message);
    return fallo("No se pudo consultar esa información.");
  }
}
