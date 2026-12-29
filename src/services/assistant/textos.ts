import Decimal from "decimal.js";

export const ZONA = "America/Bogota";

export const hoyBogota = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: ZONA }).format(d);

export const ahoraBogota = (d = new Date()) =>
  new Intl.DateTimeFormat("es-CO", {
    timeZone: ZONA,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);

export function fechaHora(f: unknown): string | null {
  if (!f) return null;
  const d = new Date(f as string);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("es-CO", { timeZone: ZONA, day: "2-digit", month: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}

// ---------- dinero: siempre texto y decimal.js, nunca number ----------
export const NOMBRE_MONEDA: Record<string, string> = { COP: "pesos", USD: "dólares", EUR: "euros", VES: "bolívares", USDT: "USDT" };
export const decimalesDe = (codigo: string) => (codigo === "COP" ? 0 : 2);

/** "1500000.0000" -> "1.500.000", "3.30" -> "3,3". */
export function numero(valor: Decimal.Value, decimales?: number): string {
  const d = new Decimal(valor);
  const fijo = decimales === undefined ? d.toFixed() : d.toDecimalPlaces(decimales, Decimal.ROUND_HALF_UP).toFixed();
  const [entero = "0", decimal = ""] = fijo.replace("-", "").split(".");
  const miles = entero.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const negativo = fijo.startsWith("-") && /[1-9]/.test(fijo);
  return `${negativo ? "-" : ""}${miles}${decimal ? `,${decimal}` : ""}`;
}

export const dinero = (valor: Decimal.Value, codigo: string) => `${numero(valor, decimalesDe(codigo))} ${NOMBRE_MONEDA[codigo] ?? codigo}`;

/** Totales por moneda. Nunca se suman monedas distintas. */
export function porMoneda<T>(filas: T[], moneda: (f: T) => string, monto: (f: T) => Decimal.Value) {
  const totales = new Map<string, { suma: Decimal; cantidad: number }>();
  for (const f of filas) {
    const codigo = moneda(f);
    const t = totales.get(codigo) ?? { suma: new Decimal(0), cantidad: 0 };
    totales.set(codigo, { suma: t.suma.plus(monto(f)), cantidad: t.cantidad + 1 });
  }
  return [...totales.entries()].map(([codigo, t]) => ({ moneda: codigo, total: dinero(t.suma, codigo), cantidad: t.cantidad }));
}

/** Sin tildes, en minúsculas y sin espacios de más: para comparar nombres dictados. */
export const plano = (t: unknown) =>
  String(t ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
