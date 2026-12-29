import { env } from "../../config/env";

/** Cómo se llama la asistente. El panel toma el nombre de aquí (llega en /status). */
export const NOMBRE_ASISTENTE = "Sofía";

/** Los dos dueños (ids de la tabla usuarios). ASSISTANT_USER_IDS los cambia sin tocar el código. */
const DUENOS = [5, 7];

export function idsConAcceso(): number[] {
  const propios = (env.ASSISTANT_USER_IDS ?? "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return propios.length ? propios : DUENOS;
}

/** La clave de la IA: solo la usa agent.ts para llamar a Claude; nunca va al navegador ni a los registros. */
export const claveIa = () => env.ASSISTANT_ANTHROPIC_API_KEY?.trim() ?? "";
export const hayClave = () => !!claveIa();
/** Una clave de OpenRouter (sk-or-…) va en la misma variable: mismo formato de mensajes, otra dirección. */
export const porOpenRouter = () => claveIa().startsWith("sk-or-");
/**
 * ASSISTANT_GRATIS=si (solo con clave de OpenRouter): un modelo sin costo, para probar. OJO: su proveedor entrena con
 * lo que recibe, incluidos nombres, teléfonos y saldos de clientes. Apagado por defecto.
 */
export const usaGratis = () => porOpenRouter() && /^(si|sí|1|true)$/i.test(env.ASSISTANT_GRATIS?.trim() ?? "");
const MODELO_GRATIS = "nvidia/nemotron-3.5-lightning:free";
export const modelo = () => env.ASSISTANT_MODEL?.trim() || (usaGratis() ? MODELO_GRATIS : porOpenRouter() ? "anthropic/claude-sonnet-5.6" : "claude-sonnet-5-6");
/** Mensajes por persona y por día. */
export const limiteDiario = () => {
  const n = Number(env.ASSISTANT_DAILY_LIMIT);
  return Number.isInteger(n) && n > 0 ? n : 100;
};
