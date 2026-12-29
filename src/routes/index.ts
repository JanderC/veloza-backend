import { Router } from "express";
import { authRouter } from "./auth.routes";
import { transaccionesRouter } from "./transacciones.routes";
import { tercerosRouter } from "./terceros.routes";
import { monedasRouter } from "./monedas.routes";
import { tasasRouter } from "./tasas.routes";
import { solicitudesWaRouter } from "./solicitudesWa.routes";
import { gastosRouter } from "./gastos.routes";
import { cuentasPorCobrarRouter } from "./cuentasPorCobrar.routes";
import { cuentasPorPagarRouter } from "./cuentasPorPagar.routes";
import { cuentasCorrientesRouter } from "./cuentasCorrientes.routes";
import { cajasRouter } from "./cajas.routes";
import { cierreCajaRouter } from "./cierreCaja.routes";
import { reportesRouter } from "./reportes.routes";
import { metodosPagoRouter } from "./metodosPago.routes";
import { usuariosRouter } from "./usuarios.routes";
import { whatsappRouter } from "./whatsapp.routes";
import { cuentasTerceroRouter } from "./cuentasTercero.routes";
import { documentosTerceroRouter } from "./documentosTercero.routes";
import { taquillaRouter } from "./taquilla.routes";
import { taquillasRouter } from "./taquillas.routes";
import { cajaFuerteRouter } from "./cajaFuerte.routes";
import { capitalRouter } from "./capital.routes";
import { contratosRouter } from "./contratos.routes";
import { assistantRouter } from "./assistant.routes";

export const router = Router();

router.use("/auth", authRouter);
router.use("/transacciones", transaccionesRouter);
router.use("/terceros", tercerosRouter);
router.use("/terceros", cuentasTerceroRouter);
router.use("/terceros", documentosTerceroRouter);
router.use("/monedas", monedasRouter);
router.use("/tasas", tasasRouter);
router.use("/solicitudes-wa", solicitudesWaRouter);
router.use("/gastos", gastosRouter);
router.use("/cuentas-por-cobrar", cuentasPorCobrarRouter);
router.use("/cuentas-por-pagar", cuentasPorPagarRouter);
router.use("/cuentas-corrientes", cuentasCorrientesRouter);
router.use("/cajas", cajasRouter);
router.use("/cierres-caja", cierreCajaRouter);
router.use("/reportes", reportesRouter);
router.use("/metodos-pago", metodosPagoRouter);
router.use("/usuarios", usuariosRouter);
router.use("/whatsapp", whatsappRouter);
router.use("/taquilla", taquillaRouter);
// cualquier taquilla que se cree en Configuración: /taquilla-2, /taquilla-3, /taquilla-4…
router.use(/^\/taquilla-\d+(?=\/|$)/, taquillaRouter);
router.use("/taquillas", taquillasRouter);
router.use("/caja-fuerte", cajaFuerteRouter);
router.use("/capital", capitalRouter);
// contratos y firmas (con la página pública donde se firma con el link)
router.use("/contratos", contratosRouter);
// la asistente de los dueños
router.use("/assistant", assistantRouter);