/** La cuenta de la ventanilla, con las mismas reglas de crearOperacionTaquilla (taquilla.service). */
import Decimal from "decimal.js";
import { z } from "zod/v4";
import { decimalesDe, dinero, numero } from "../textos";
import { Aviso, herramienta, lista, moneda, monto, tasa, type Ctx } from "./base";

export const operacion = z.enum(["multiplicar", "dividir"]).default("multiplicar").describe("multiplicar: monto × tasa · dividir: monto ÷ tasa");
export const comision = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,4})?$/, "La comisión es un porcentaje menor que 100 (ej. 4 o 2.5)")
  .describe('Comisión en % que se descuenta, como texto: "4" o "2.5"');

export interface Cuenta {
  monto: string;
  moneda_monto: string;
  operacion: "multiplicar" | "dividir";
  tasa?: string;
  comision_pct?: string;
  moneda_resultado: string;
}

export async function calcularCambio(ctx: Ctx, p: Cuenta) {
  if (p.operacion === "dividir" && !p.tasa) throw new Aviso("Para dividir hace falta la tasa. Pregúntala.");
  if (p.moneda_monto !== p.moneda_resultado && !p.tasa) throw new Aviso(`Falta la tasa para pasar de ${p.moneda_monto} a ${p.moneda_resultado}. Pregúntala.`);
  const monedas = lista<{ codigo: string; decimales: number | string }>(await ctx.get("/api/monedas"));
  const decimales = (codigo: string) => Number(monedas.find((m) => m.codigo === codigo)?.decimales ?? decimalesDe(codigo));

  const cantidad = new Decimal(p.monto);
  const t = p.tasa ? new Decimal(p.tasa) : null;
  const resultado = (p.operacion === "dividir" && t ? cantidad.div(t) : cantidad.times(t ?? 1))
    .times(new Decimal(1).minus(new Decimal(p.comision_pct ?? 0).div(100)))
    .toDecimalPlaces(decimales(p.moneda_resultado), Decimal.ROUND_HALF_UP);
  if (!resultado.gt(0)) throw new Aviso("El resultado da cero: revisa el monto, la tasa o la comisión.");

  const partes = [dinero(cantidad.toDecimalPlaces(decimales(p.moneda_monto), Decimal.ROUND_HALF_UP), p.moneda_monto)];
  if (t) partes.push(`${p.operacion === "dividir" ? "÷" : "×"} ${numero(t)}`);
  if (p.comision_pct && new Decimal(p.comision_pct).gt(0)) partes.push(`− ${numero(p.comision_pct)}%`);
  return { resultado, texto: dinero(resultado, p.moneda_resultado), cuenta: `${partes.join(" ")} = ${dinero(resultado, p.moneda_resultado)}` };
}

export const calcularCambioTool = herramienta({
  name: "calcular_cambio",
  etiqueta: "Haciendo la cuenta…",
  description:
    "Calcula un cambio de moneda o una comisión con las mismas reglas y redondeo de Taquilla. Úsala SIEMPRE que haya que multiplicar, dividir o descontar un porcentaje de un monto de dinero.",
  schema: z.strictObject({ monto, moneda_monto: moneda, operacion, tasa: tasa.optional(), comision_pct: comision.optional(), moneda_resultado: moneda }),
  async run(p, ctx) {
    const r = await calcularCambio(ctx, p);
    return { cuenta: r.cuenta, resultado: r.texto };
  },
});
