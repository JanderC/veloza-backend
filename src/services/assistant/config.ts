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

/** Si ya hay clave de IA. La clave en sí no sale nunca de aquí. */
export const hayClave = () => !!env.ASSISTANT_ANTHROPIC_API_KEY?.trim();
