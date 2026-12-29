/** Las piezas que comparten las herramientas: tipos, esquemas y ayudas. */
import Decimal from "decimal.js";
import { z } from "zod/v4";
import { dinero, hoyBogota } from "../textos";

export interface Ctx {
  get<T = any>(ruta: string): Promise<T>;
}

export interface Fila {
  etiqueta: string;
  valor: string;
}

export interface Preparado {
  summary: string;
  details: { filas: Fila[]; avisos: string[] };
  calls: { method: "POST" | "PATCH"; path: string; body: Record<string, unknown> }[];
  /** Lo que se miró al prepararlo: si cambia antes de confirmar, no se ejecuta. */
  firma?: unknown;
}

export interface Herramienta {
  name: string;
  etiqueta: string;
  description: string;
  schema: z.ZodType;
  borrador?: boolean;
  run(params: any, ctx: Ctx): Promise<unknown>;
}

/** Une el esquema con su función, para que los parámetros lleguen con tipo. */
export function herramienta<S extends z.ZodType>(t: Omit<Herramienta, "schema" | "run"> & { schema: S; run(params: z.output<S>, ctx: Ctx): Promise<unknown> }): Herramienta {
  return t;
}

/** Algo que el modelo puede leer y explicar (no es una falla del sistema). */
export class Aviso extends Error {}

export const MONEDAS = ["COP", "VES", "USD", "USDT", "EUR"] as const;
export const DE_CAJA = ["COP", "USD", "EUR"] as const;

// ---------- piezas de los esquemas ----------
export const pagina = z.number().int().min(1).max(500).default(1).describe("Página de resultados (empieza en 1)");
export const porPagina = z.number().int().min(1).max(50).default(20).describe("Filas por página (máximo 50)");
export const taquilla = z.number().int().min(1).max(50).default(1).describe("Número de taquilla (1 si no dice otra)");
export const monedaCaja = z.enum(DE_CAJA).describe("COP (pesos), USD (dólares) o EUR (euros)");
export const moneda = z.enum(MONEDAS).describe("COP pesos, VES bolívares, USD dólares, USDT, EUR euros");

export const fecha = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha en formato AAAA-MM-DD")
  .refine((f) => {
    const d = new Date(`${f}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f;
  }, "Esa fecha no existe")
  .refine((f) => f <= hoyBogota(), "La fecha no puede ser futura");

const NUMERO_2 = /^\d+(\.\d{1,2})?$/;
export const monto = z
  .string()
  .trim()
  .regex(NUMERO_2, "Escribe el monto sin puntos de miles y con punto para los decimales (ej. 1500000 o 35.5)")
  .refine((v) => NUMERO_2.test(v) && new Decimal(v).gt(0) && new Decimal(v).lte("1000000000000"), "El monto debe ser mayor que cero")
  .describe('Monto como texto, sin separador de miles: "1500000" o "35.5"');

const NUMERO_8 = /^\d+(\.\d{1,8})?$/;
// "3.200" puede ser tres mil doscientos o tres coma dos: no se adivina
const PARECE_MILES = /^[1-9]\d{0,2}\.\d{3}$/;
export const tasa = z
  .string()
  .trim()
  .regex(NUMERO_8, "Escribe la tasa como número, con punto para los decimales (ej. 3200 o 3.3)")
  .refine((v) => !PARECE_MILES.test(v), "Esa tasa puede ser en miles o decimal: escríbela 3200 (miles) o 3.2000 (decimal)")
  .refine((v) => NUMERO_8.test(v) && new Decimal(v).gt(0), "La tasa debe ser mayor que cero")
  .describe('Tasa como texto: "3200" o "3.3" (nunca "3.200")');

export const texto = (max: number) => z.string().trim().min(1).max(max);

// ---------- ayudas ----------
export const lista = <T = any>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
export const rutaTaquilla = (n: number) => (n === 1 ? "/api/taquilla" : `/api/taquilla-${n}`);
export const paginar = <T>(items: T[], p: { pagina?: number; por_pagina?: number }) => {
  const n = p.por_pagina ?? 20;
  const actual = p.pagina ?? 1;
  return { total: items.length, pagina: actual, paginas: Math.max(1, Math.ceil(items.length / n)), items: items.slice((actual - 1) * n, actual * n) };
};
export const fila = (etiqueta: string, valor: unknown): Fila => ({ etiqueta, valor: String(valor) });

export const MODULOS: Record<string, string> = {
  CORRIENTE: "Cuentas Corrientes",
  POR_COBRAR: "Cuentas por Cobrar",
  POR_PAGAR: "Cuentas por Pagar",
  CAJA: "Confirmaciones",
};

/**
 * Quién le debe a quién, igual que en el panel: en negativo es lo que el negocio debe; en Confirmaciones es al revés
 * (en positivo es lo que se le debe al cliente, que todavía no ha venido a retirar).
 */
export function lecturaSaldo(saldo: string, modulo: string): "te_debe" | "le_debes" | "en_cero" | "pagado_de_mas" {
  if (!/[1-9]/.test(saldo)) return "en_cero";
  const negocioDebe = saldo.startsWith("-") !== (modulo === "CAJA");
  if (negocioDebe) return "le_debes";
  return modulo === "CAJA" ? "pagado_de_mas" : "te_debe";
}

export const absoluto = (v: string) => v.replace(/^-/, "");
export const saldoTexto = (saldo: string, modulo: string, codigo: string) => {
  const l = lecturaSaldo(saldo, modulo);
  if (l === "en_cero") return "en cero";
  const cuanto = dinero(absoluto(saldo), codigo);
  return l === "te_debe" ? `te debe ${cuanto}` : l === "le_debes" ? `le debes ${cuanto}` : `pagado de más ${cuanto} (revisar)`;
};

// ---------- la tasa del día (los mismos nombres que el tablero del panel) ----------
export const NOMBRES_TASA: Record<string, string> = {
  "dolar.compra.100-50": "Dólar compra 100-50",
  "dolar.compra.20-10-5": "Dólar compra 20-10-5",
  "dolar.compra.1": "Dólar compra de 1",
  "dolar.compra.deteriorado": "Dólar deteriorado",
  "dolar.venta.100-50": "Dólar venta 100-50",
  "dolar.venta.menor": "Dólar venta menor",
  "dolar.venta.bancolombia": "Dólar Bancolombia",
  "euro.compra.50-20-10-5": "Euro compra 50-20-10-5",
  "euro.compra.200-100": "Euro compra 200-100",
  "euro.compra.500": "Euro compra 500",
  "euro.venta": "Euro venta",
  bs: "Bolívares",
  zelle: "Zelle",
  "zelle.ajuste": "Zelle (ajuste %)",
  western: "Western (%)",
  "usdt.compra": "USDT compra",
  "usdt.venta": "USDT venta",
};
export const nombreTasa = (clave: string) => NOMBRES_TASA[clave] ?? clave;
