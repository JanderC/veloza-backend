import { claveDe, leerConfig } from "./whatsapp/config";
import { ejecutarTurno, ErrorIA } from "./whatsapp/ia";

export interface DatosComprobante {
  referencia: string | null; // número de la transferencia o del comprobante
  monto: string | null; // decimal normalizado: "1250000" o "403.5"
  moneda: string | null; // COP, USD, VES, EUR, USDT
  fecha: string | null; // AAAA-MM-DD
  hora: string | null; // HH:MM, 24 horas
  banco: string | null;
  remitente: string | null; // quién envió
  destinatario: string | null; // a quién se le envió (en Zelle: "A", "Para", "Enviado a")
  cuentaOrigen: string | null; // la cuenta o el teléfono de donde salió, como aparece ("0102****8515")
  cuentaDestino: string | null; // la cuenta o el teléfono a donde llegó ("04147320762")
  metodo: string | null; // qué es: NEQUI, BANCOLOMBIA, ZELLE, REMITLY, WESTERN_BANCOLOMBIA, WESTERN_TAQUILLA, PAGO_FACTURA, BANCOLOMBIA_INTERNACIONAL
}

// Los métodos que reconoce Confirmaciones (cada uno con su medio y su comisión)
const METODOS = ["NEQUI", "BANCOLOMBIA", "ZELLE", "BOLIVARES", "USDT", "REMITLY", "WESTERN_BANCOLOMBIA", "WESTERN_TAQUILLA", "PAGO_FACTURA", "BANCOLOMBIA_INTERNACIONAL"];

function errorHttp(mensaje: string, status: number) {
  return Object.assign(new Error(mensaje), { status });
}

const texto = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** "1.250.000,50", "1,250,000.50" o "403.5" -> "1250000.5" / "403.5". null si no es un número. */
function normalizarMonto(v: unknown): string | null {
  const crudo = typeof v === "number" ? String(v) : texto(v);
  if (!crudo) return null;
  let s = crudo.replace(/[^\d.,]/g, "");
  if (!/\d/.test(s)) return null;
  const ultimaComa = s.lastIndexOf(",");
  const ultimoPunto = s.lastIndexOf(".");
  const separador = Math.max(ultimaComa, ultimoPunto);
  // El último separador es decimal solo si deja 1 o 2 dígitos detrás; si deja 3, es de miles
  const decimales = separador >= 0 ? s.length - separador - 1 : 0;
  if (separador >= 0 && decimales >= 1 && decimales <= 2) {
    s = `${s.slice(0, separador).replace(/[.,]/g, "")}.${s.slice(separador + 1)}`;
  } else {
    s = s.replace(/[.,]/g, "");
  }
  const limpio = s.replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return /[1-9]/.test(limpio) ? limpio : null;
}

/** "07:07 p. m.", "19:07" o "7:07 PM" -> "19:07". null si no es una hora. */
function horaDe(t: string | null): string | null {
  const m = t ? /(\d{1,2})[:.](\d{2})(?:[:.]\d{2})?\s*([ap])?/i.exec(t) : null;
  if (!m) return null;
  let h = Number(m[1]);
  const pm = m[3]?.toLowerCase() === "p";
  if (m[3] && h === 12) h = pm ? 12 : 0;
  else if (pm) h += 12;
  if (h > 23 || Number(m[2]) > 59) return null;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

/** Deja lo leído por la IA en el formato de siempre, descartando lo que no sirve. */
function ordenar(datos: Record<string, unknown>): DatosComprobante {
  const fecha = texto(datos.fecha);
  const hora = horaDe(texto(datos.hora));
  const moneda = texto(datos.moneda)?.toUpperCase() ?? null;
  const limpio = (v: unknown) => {
    const t = texto(v);
    return t && !/^(null|n\/?a|ninguno|no aparece|desconocido)$/i.test(t) ? t : null;
  };
  return {
    referencia: limpio(datos.referencia)?.replace(/\s+/g, "") ?? null,
    monto: normalizarMonto(datos.monto),
    moneda: moneda && ["COP", "USD", "VES", "EUR", "USDT"].includes(moneda) ? moneda : null,
    fecha: fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha) && !Number.isNaN(Date.parse(fecha)) ? fecha : null,
    hora,
    banco: limpio(datos.banco),
    remitente: limpio(datos.remitente),
    destinatario: limpio(datos.destinatario),
    cuentaOrigen: limpio(datos.cuenta_origen)?.slice(0, 40) ?? null,
    cuentaDestino: limpio(datos.cuenta_destino)?.slice(0, 40) ?? null,
    metodo: (() => {
      const m = texto(datos.metodo)?.toUpperCase().replace(/[\s-]+/g, "_") ?? null;
      return m && METODOS.includes(m) ? m : null;
    })(),
  };
}

// ---------- Lectura directa con un modelo de visión de Groq ----------
// Se activa con GROQ_API_KEY en el servidor. COMPROBANTES_IA_MODELO permite cambiar el modelo sin tocar el código.
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODELOS_GROQ = [process.env.COMPROBANTES_IA_MODELO, "meta-llama/llama-4-scout-17b-16e-instruct", "meta-llama/llama-4-maverick-17b-128e-instruct"].filter(
  (m): m is string => !!m
);

const INSTRUCCIONES = [
  "Lees capturas de comprobantes de pago para una casa de cambio: Zelle (Bank of America, Chase, Wells Fargo y otros), transferencias, pago móvil, Nequi, Bancolombia, Binance, Western Union.",
  "Devuelve SOLO un objeto JSON con estas claves. Si un dato no aparece en la imagen va null. No inventes nada.",
  '- "referencia": el número o código de confirmación, referencia, transacción o MTCN, copiado EXACTO carácter por carácter, respetando mayúsculas y minúsculas (ejemplo: "e8kau6vdn"). No es el número de cuenta, ni los últimos 4 dígitos de la cuenta, ni un teléfono.',
  '- "monto": el monto enviado tal como aparece, sin símbolo (ejemplos: "10.00", "1.250.000"). Si hay una comisión aparte, el monto es lo enviado, no el total con comisión.',
  '- "moneda": COP, USD, VES, EUR o USDT. Zelle siempre es USD.',
  '- "fecha": la fecha de la transacción en formato AAAA-MM-DD (no la hora que marca el teléfono).',
  '- "hora": la hora de la transacción que dice el comprobante, en formato HH:MM de 24 horas ("07:07 p. m." es "19:07"); no la hora de la barra del teléfono.',
  '- "banco": el medio o banco: "Zelle", "Bancolombia", "Nequi", "Banco de Venezuela", "Western Union"... Si es una pantalla de Zelle dentro de la app de un banco, es "Zelle".',
  '- "remitente": el nombre de la PERSONA que envía el dinero, solo si aparece como tal ("De", "From", "Enviado por"). El nombre de una cuenta ("Adv SafeBalance Banking - 2839") no es una persona.',
  '- "destinatario": el nombre de la persona que recibe ("A", "Para", "To", "Enviado a", "Inscrito como").',
  '- "cuenta_origen": el número de cuenta o el teléfono de donde SALIÓ el dinero, copiado tal como aparece, con asteriscos si viene enmascarado ("Origen", "Cuenta origen", "Producto origen", "Desde"; ejemplo: "0102****8515").',
  '- "cuenta_destino": el número de cuenta o el teléfono a donde LLEGÓ el dinero, tal como aparece ("Destino", "Cuenta destino", "Producto destino", "Teléfono", "Celular"; ejemplo: "04147320762").',
  "Las capturas pueden venir en modo oscuro (fondo negro, letras blancas). En PagomóvilBDV (pago móvil del Banco de Venezuela) el monto va arriba en un recuadro gris (\"50.000,00 Bs\": 50000,00 bolívares, VES), la referencia es el número de \"Operación\" (ej. 008132442338, con sus ceros), \"Origen\" es la cuenta que envía, \"Destino\" el teléfono que recibe y \"Identificación\" es la cédula (no es la referencia). El método es BOLIVARES. En el Banco Provincial (BBVA Provincial, \"Transferencia exitosa\") el monto es \"Monto transferido\" (\"Bs. 850.000,00\": 850000,00 VES), la referencia es el \"Número de referencia\" con sus ceros (ej. 000011180), \"Cuenta origen\" viene como \"Corriente •8522\" (cuenta_origen \"•8522\"), el destino es un nombre con los últimos 4 dígitos de la cuenta (cuenta_destino \"•1788\") y la hora es la de \"Fecha y hora\" (no la del reloj del teléfono). También es BOLIVARES.",
  'Los movimientos de Zelle en Chase se ven así: "ZELLE PAYMENT TO MATERIALES DE CONSTRUCCION SAN RL, MIAMI, FL JPM99D5NC6Y5" con el monto al lado ("-$2,000.00"). Ahí la "referencia" es el código que empieza por JPM, completo y exacto (JPM99D5NC6Y5); el "destinatario" es el nombre que va después de "ZELLE PAYMENT TO" (sin la ciudad ni el estado); el monto es 2000.00 en USD (el signo menos solo dice que salió); el método es ZELLE y el banco "Zelle".',
  '- "metodo": qué tipo de comprobante es, uno de estos (o null si no se sabe):',
  '  "NEQUI": comprobante de la app Nequi ("Envío a banco", "Escanea este QR con Nequi", referencias como M05115493);',
  '  "BANCOLOMBIA": transferencia nacional de Bancolombia ("¡Transferencia exitosa!", "Comprobante No.", "Producto destino / Producto origen");',
  '  "ZELLE": pago por Zelle, en la app del banco de EE. UU. o como movimiento ("ZELLE PAYMENT TO", "Pago a través de Zelle", Chase, Bank of America);',
  '  "BOLIVARES": transferencia o pago móvil de un banco de Venezuela (Banco de Venezuela, Banesco, Mercantil, Provincial, BNC, Bancamiga…), en bolívares;',
  '  "USDT": envío de USDT (Binance, Tether, TRC20);',
  '  "REMITLY": envío por Remitly (número de referencia que empieza con R, montos en USD y COP, "Remitly");',
  '  "WESTERN_BANCOLOMBIA": envío de Western Union a una cuenta Bancolombia desde la app ("Número de envío", "Importe enviado", "obtiene ... COP");',
  '  "WESTERN_TAQUILLA": pago de giro Western Union en ventanilla (formulario con "Código del Giro (MTCN)", Banco Unión, declaración de cambio);',
  '  "PAGO_FACTURA": recibo de pago de una factura o servicio (Efecty, "Orden de servicio", "Valor recibido"), también si se pagó desde Bancolombia (en ese caso "banco" es Bancolombia);',
  '  "BANCOLOMBIA_INTERNACIONAL": transferencia internacional a Bancolombia (correo con "Total al destinatario COP", "ID de transferencia").',
].join("\n");

// Si Groq rechaza la clave o la red del servidor (401/403), no se insiste en cada comprobante: se deja de intentar
// un rato y la pantalla lee la imagen por su cuenta.
let groqPausadoHasta = 0;
// El modelo que ya respondió bien se prueba primero la próxima vez
let modeloQueFunciona: string | null = null;

/** Los modelos de visión que ofrece la cuenta de Groq, por si los que vienen por defecto fueron dados de baja. */
async function modelosDeVisionDeGroq(clave: string): Promise<string[]> {
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${clave}` }, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return [];
    const ids = ((await res.json()) as { data?: { id: string }[] }).data?.map((m) => m.id) ?? [];
    return ids.filter((id) => /vision|llama-4|scout|maverick|llava|pixtral|qwen.*vl/i.test(id) && !/guard|whisper|tts/i.test(id));
  } catch {
    return [];
  }
}

async function leerConGroq(clave: string, imagen: Buffer, mime: string, instrucciones = INSTRUCCIONES): Promise<Record<string, unknown>> {
  if (Date.now() < groqPausadoHasta) throw errorHttp("La lectura con IA no está disponible en este momento", 501);
  let ultimo = "sin respuesta";
  const candidatos = [...new Set([modeloQueFunciona, ...MODELOS_GROQ].filter((m): m is string => !!m))];
  let descubiertos = false;
  for (let i = 0; i < candidatos.length || !descubiertos; i++) {
    if (i >= candidatos.length) {
      // ninguno de los conocidos sirvió: se le pregunta a Groq qué modelos de visión tiene la cuenta
      descubiertos = true;
      const nuevos = (await modelosDeVisionDeGroq(clave)).filter((m) => !candidatos.includes(m)).slice(0, 3);
      if (!nuevos.length) break;
      candidatos.push(...nuevos);
    }
    const modelo = candidatos[i]!;
    let res: Response;
    try {
      res = await fetch(GROQ_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${clave}` },
        body: JSON.stringify({
          model: modelo,
          temperature: 0,
          max_completion_tokens: instrucciones === INSTRUCCIONES ? 400 : 900,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: instrucciones },
                { type: "image_url", image_url: { url: `data:${mime};base64,${imagen.toString("base64")}` } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(12_000),
      });
    } catch (e) {
      ultimo = (e as Error).message;
      continue;
    }
    const cuerpo = await res.text();
    if (!res.ok) {
      // modelo dado de baja o saturado: se prueba el siguiente
      ultimo = `Groq ${res.status}: ${cuerpo.slice(0, 200)}`;
      console.warn(`[comprobantes] falló ${modelo}: ${ultimo}`);
      if (res.status === 401 || res.status === 403) {
        // no es cosa del modelo: la clave no sirve o Groq no acepta conexiones desde esta red
        // clave inválida: no se vuelve a probar en una hora (hay que poner una nueva en Railway, y eso reinicia)
        groqPausadoHasta = Date.now() + (res.status === 401 ? 60 : 10) * 60_000;
        throw errorHttp(`La IA rechazó la conexión (${res.status}): revisá GROQ_API_KEY y desde dónde se conecta el servidor`, 501);
      }
      continue;
    }
    try {
      const contenido = JSON.parse(cuerpo).choices?.[0]?.message?.content as string | undefined;
      const leido: unknown = JSON.parse(contenido ?? "");
      if (leido && typeof leido === "object") {
        modeloQueFunciona = modelo;
        return leido as Record<string, unknown>;
      }
      ultimo = "la IA no devolvió datos";
    } catch {
      ultimo = "la IA no devolvió datos legibles";
    }
  }
  throw errorHttp(`La IA no pudo leer la imagen: ${ultimo}`, 502);
}

// ---------- Lectura con Google AI Studio (Gemini) ----------
// Se activa con GEMINI_API_KEY en el servidor (la clave de aistudio.google.com). COMPROBANTES_GEMINI_MODELO pone otro modelo primero.
// Los "lite" leen un comprobante en 1-4 segundos, pero a veces uno se queda pegado o está saturado: por eso van en carrera
// (si el primero no contesta en ESCALON_MS arranca el siguiente a la par y gana el que llegue primero).
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta";
const MODELOS_GEMINI = [process.env.COMPROBANTES_GEMINI_MODELO, "gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-flash-lite-latest"].filter(
  (m): m is string => !!m
);
const ESCALON_MS = 3_500;
// la pantalla espera 14 s a la IA: el servidor contesta antes (con lo leído o con el error)
const TOPE_GEMINI_MS = 13_000;
// Google da 500 lecturas gratis por día a cada modelo, por proyecto: cada clave de otro proyecto suma otras tantas.
// GEMINI_API_KEY puede llevar varias separadas por coma, y también GEMINI_API_KEY_2 … GEMINI_API_KEY_5.
function clavesGemini(): string[] {
  const todas = [process.env.GEMINI_API_KEY, ...[2, 3, 4, 5].map((n) => process.env[`GEMINI_API_KEY_${n}`])]
    .flatMap((v) => (v ?? "").split(/[,\s]+/))
    .map((v) => v.trim())
    .filter(Boolean);
  return [...new Set(todas)];
}
// clave que Google rechazó (401/403) → hasta cuándo no se usa
const clavePausadaHasta = new Map<string, number>();
// el par clave + modelo que contestó la última vez: va primero
let parQueFunciona: string | null = null;
// clave + modelo → hasta cuándo no se le pide (cupo del día agotado, saturado, dado de baja)
const modeloPausadoHasta = new Map<string, number>();
const par = (clave: string, modelo: string) => `${clave.slice(-6)}|${modelo}`;
const nombreClave = (clave: string, claves: string[]) => (claves.length > 1 ? ` (clave ${claves.indexOf(clave) + 1})` : "");
// modelos que no aceptan la configuración de "pensar": se les pide sin ella
const sinConfigPensar = new Set<string>();

class FalloGemini extends Error {
  constructor(
    mensaje: string,
    readonly deLaClave = false
  ) {
    super(mensaje);
  }
}

/** Los modelos "flash" que ofrece la cuenta de Google, por si los que vienen por defecto fueron dados de baja. */
async function modelosDeGemini(clave: string): Promise<string[]> {
  try {
    const res = await fetch(`${GEMINI_URL}/models?pageSize=200`, { headers: { "x-goog-api-key": clave }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return [];
    const lista = ((await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] }).models ?? [];
    return lista
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
      .map((m) => m.name.replace(/^models\//, ""))
      .filter((id) => /^gemini-.*flash/i.test(id) && !/image|tts|audio|live|thinking|preview|exp/i.test(id))
      .sort((a, b) => Number(/lite/.test(b)) - Number(/lite/.test(a)) || b.localeCompare(a));
  } catch {
    return [];
  }
}

// "pensar" apagado o al mínimo: para copiar datos de una imagen no hace falta y es lo que más demora
function configPensar(modelo: string): Record<string, unknown> | null {
  if (sinConfigPensar.has(modelo)) return null;
  if (/2\.5-flash/.test(modelo)) return { thinkingBudget: 0 };
  if (/lite/.test(modelo)) return { thinkingLevel: "minimal" };
  if (/gemini-3|latest/.test(modelo)) return { thinkingLevel: "low" };
  return null;
}

async function pedirAGemini(clave: string, modelo: string, imagen: { mime_type: string; data: string }, senal: AbortSignal, instrucciones = INSTRUCCIONES): Promise<Record<string, unknown>> {
  const pensar = configPensar(modelo);
  const res = await fetch(`${GEMINI_URL}/models/${encodeURIComponent(modelo)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": clave },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: instrucciones }, { inline_data: imagen }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 1024, responseMimeType: "application/json", ...(pensar ? { thinkingConfig: pensar } : {}) },
    }),
    signal: senal,
  });
  const cuerpo = await res.text();
  if (!res.ok) {
    if (res.status === 400 && pensar && /thinking/i.test(cuerpo)) {
      sinConfigPensar.add(modelo);
      return pedirAGemini(clave, modelo, imagen, senal, instrucciones);
    }
    const mensaje = `Gemini ${modelo} ${res.status}: ${cuerpo.replace(/\s+/g, " ").slice(0, 160)}`;
    if (res.status === 401 || res.status === 403) {
      console.warn(`[comprobantes] falló ${mensaje}`);
      throw new FalloGemini(`Google AI rechazó la clave (${res.status}): revisá GEMINI_API_KEY`, true);
    }
    // sin cupo: Google dice cuándo se renueva (el del día, a la medianoche de California); se respeta
    let pausa = res.status === 404 ? 24 * 60 * 60_000 : res.status >= 500 ? 60_000 : 0;
    if (res.status === 429) {
      const espera = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(cuerpo);
      const delDia = /PerDay/i.test(cuerpo);
      pausa = espera ? Math.max(30_000, Number(espera[1]) * 1000) : delDia ? 60 * 60_000 : 2 * 60_000;
      console.warn(`[comprobantes] Gemini ${modelo} sin cupo${delDia ? " del día" : ""}: en pausa ${Math.round(pausa / 60_000)} min`);
    } else console.warn(`[comprobantes] falló ${mensaje}`);
    if (pausa) modeloPausadoHasta.set(par(clave, modelo), Date.now() + pausa);
    throw new FalloGemini(res.status === 429 ? `Gemini ${modelo} sin cupo` : mensaje);
  }
  try {
    const partes = (JSON.parse(cuerpo).candidates?.[0]?.content?.parts ?? []) as { text?: string; thought?: boolean }[];
    const texto = partes
      .filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("")
      .trim()
      .replace(/^```(?:json)?\s*|\s*```$/g, "");
    const leido: unknown = JSON.parse(texto);
    const objeto = Array.isArray(leido) ? leido[0] : leido;
    if (objeto && typeof objeto === "object") return objeto as Record<string, unknown>;
  } catch {
    // abajo
  }
  throw new FalloGemini(`Gemini ${modelo}: no devolvió datos legibles`);
}

/** Los descubiertos de cada clave (los modelos flash que ofrece su cuenta), una vez por hora. */
const descubiertosDe = new Map<string, { hasta: number; modelos: string[] }>();
async function modelosExtra(clave: string) {
  const ya = descubiertosDe.get(clave);
  if (ya && ya.hasta > Date.now()) return ya.modelos;
  const modelos = await modelosDeGemini(clave);
  descubiertosDe.set(clave, { hasta: Date.now() + 60 * 60_000, modelos });
  return modelos;
}

async function leerConGemini(claves: string[], imagen: Buffer, mime: string, instrucciones = INSTRUCCIONES): Promise<Record<string, unknown>> {
  const vigentes = claves.filter((c) => (clavePausadaHasta.get(c) ?? 0) <= Date.now());
  if (!vigentes.length) throw errorHttp("La lectura con IA no está disponible en este momento: Google rechazó la clave", 501);
  const libre = (p: { clave: string; modelo: string }) => (modeloPausadoHasta.get(par(p.clave, p.modelo)) ?? 0) <= Date.now();
  // cada clave con sus modelos, en orden; el par que contestó la última vez va primero; los que están en pausa no
  let cola: { clave: string; modelo: string }[] = [];
  for (const clave of vigentes) {
    let suyos = MODELOS_GEMINI.map((modelo) => ({ clave, modelo })).filter(libre);
    // los de siempre están sin cupo: se suman los otros flash que tenga esa cuenta
    if (suyos.length < 2) suyos = [...suyos, ...(await modelosExtra(clave)).filter((m) => !MODELOS_GEMINI.includes(m)).map((modelo) => ({ clave, modelo })).filter(libre)];
    cola.push(...suyos);
  }
  cola = [...cola.filter((p) => par(p.clave, p.modelo) === parQueFunciona), ...cola.filter((p) => par(p.clave, p.modelo) !== parQueFunciona)].slice(0, 8);
  if (!cola.length) throw errorHttp("La IA no pudo leer la imagen: se acabaron las lecturas gratis del día de Google (se renuevan a la madrugada)", 502);
  const datos = { mime_type: mime, data: imagen.toString("base64") };
  const corte = new AbortController();

  return new Promise((resolver, rechazar) => {
    let siguiente = 0;
    let enCurso = 0;
    let terminado = false;
    let ultimo = "sin respuesta";
    let escalon: NodeJS.Timeout | undefined;
    const tope = setTimeout(() => cerrar(null, errorHttp(`La IA no pudo leer la imagen: tardó más de ${TOPE_GEMINI_MS / 1000} s`, 502)), TOPE_GEMINI_MS);
    function cerrar(leido: Record<string, unknown> | null, error?: Error) {
      if (terminado) return;
      terminado = true;
      clearTimeout(tope);
      clearTimeout(escalon);
      corte.abort(); // los que siguen corriendo se cortan
      if (leido) resolver(leido);
      else rechazar(error ?? errorHttp(`La IA no pudo leer la imagen: ${ultimo}`, 502));
    }
    function lanzar() {
      clearTimeout(escalon);
      if (terminado) return;
      if (siguiente >= cola.length) {
        if (enCurso === 0) cerrar(null);
        return;
      }
      const { clave, modelo } = cola[siguiente++]!;
      // esa clave fue rechazada mientras tanto: se salta
      if ((clavePausadaHasta.get(clave) ?? 0) > Date.now()) return lanzar();
      enCurso++;
      // si este se demora, el siguiente arranca a la par
      escalon = setTimeout(lanzar, ESCALON_MS);
      pedirAGemini(clave, modelo, datos, corte.signal, instrucciones).then(
        (leido) => {
          parQueFunciona = par(clave, modelo);
          cerrar(leido);
        },
        (e: unknown) => {
          enCurso--;
          if (terminado) return;
          ultimo = (e as Error).message;
          if (e instanceof FalloGemini && e.deLaClave) {
            // esa clave no sirve: 10 min sin usarla; si hay otra, sigue con ella
            clavePausadaHasta.set(clave, Date.now() + 10 * 60_000);
            ultimo = `${e.message}${nombreClave(clave, claves)}`;
          }
          lanzar(); // falló: el siguiente sin esperar
        }
      );
    }
    lanzar();
  });
}

/** Lee una imagen con otras instrucciones (lo usa el verificador de Zelle): Gemini y, si falla, Groq. */
export async function leerImagenConIA(imagen: Buffer, mime: string, instrucciones: string): Promise<Record<string, unknown>> {
  const claves = clavesGemini();
  const groq = process.env.GROQ_API_KEY?.trim();
  if (claves.length) {
    try {
      return await leerConGemini(claves, imagen, mime, instrucciones);
    } catch (e) {
      if (!groq) throw e;
    }
  }
  if (groq) return leerConGroq(groq, imagen, mime, instrucciones);
  throw errorHttp("La lectura con IA no está configurada en el servidor", 501);
}

/**
 * Lee la foto o captura de un comprobante y saca la referencia, el monto y la fecha de la transacción.
 * Con GEMINI_API_KEY usa Google AI Studio (Gemini); si falla y hay GROQ_API_KEY, prueba con Groq. Si no hay ninguna,
 * la IA configurada en WhatsApp → IA (el modelo tiene que aceptar imágenes). Sin nada responde 501 y la pantalla lee
 * la imagen por su cuenta.
 */
export async function leerComprobante(imagen: Buffer, mime: string): Promise<DatosComprobante> {
  const clavesDeGemini = clavesGemini();
  const claveGroq = process.env.GROQ_API_KEY?.trim();
  let falloGemini: unknown = null;
  if (clavesDeGemini.length) {
    try {
      return ordenar(await leerConGemini(clavesDeGemini, imagen, mime));
    } catch (e) {
      if (!claveGroq) throw e;
      falloGemini = e;
      console.warn(`[comprobantes] Gemini no leyó, se prueba con Groq: ${(e as Error).message}`);
    }
  }
  if (claveGroq) {
    try {
      return ordenar(await leerConGroq(claveGroq, imagen, mime));
    } catch (e) {
      // la pantalla ve por qué no leyó Gemini (lo principal), no el respaldo
      throw falloGemini ?? e;
    }
  }

  const config = await leerConfig();
  const clave = await claveDe(config.ia.proveedor);
  if (!clave || !config.ia.modelo) throw errorHttp("La lectura con IA no está configurada en el servidor", 501);

  let leido: Record<string, unknown> | null = null;
  try {
    await ejecutarTurno({
      proveedor: config.ia.proveedor,
      clave,
      modelo: config.ia.modelo,
      modelosRespaldo: config.ia.modelosRespaldo,
      sistema:
        "Lees comprobantes de pago (transferencias bancarias, Zelle, pago móvil, Nequi, Bancolombia, Binance) para una casa de cambio. " +
        "Mira la imagen y llama a registrar_comprobante con lo que se lee en ella. No inventes nada: si un dato no aparece, no lo mandes. " +
        "El monto va tal como aparece, sin símbolo de moneda. La fecha es la de la transacción, en formato AAAA-MM-DD. " +
        "La referencia se copia exacta, carácter por carácter.",
      historial: [{ rol: "user", texto: "Extrae los datos de este comprobante.", imagenes: [{ base64: imagen.toString("base64"), mime }] }],
      herramientas: [
        {
          nombre: "registrar_comprobante",
          descripcion: "Registra los datos leídos del comprobante.",
          parametros: {
            type: "object",
            properties: {
              referencia: { type: "string", description: "Número de referencia, de confirmación o de la transacción" },
              monto: { type: "string", description: "Monto transferido, como aparece en la imagen" },
              moneda: { type: "string", description: "COP, USD, VES, EUR o USDT" },
              fecha: { type: "string", description: "Fecha de la transacción, AAAA-MM-DD" },
              hora: { type: "string", description: "Hora de la transacción que dice el comprobante, HH:MM de 24 horas" },
              banco: { type: "string", description: "Banco o medio: Zelle, Bancolombia, Nequi, Banco de Venezuela..." },
              remitente: { type: "string", description: "Nombre de quien envía el dinero" },
              destinatario: { type: "string", description: "Nombre de quien recibe el dinero" },
              cuenta_origen: { type: "string", description: "Cuenta o teléfono de donde salió el dinero, tal como aparece (ej. 0102****8515)" },
              cuenta_destino: { type: "string", description: "Cuenta o teléfono a donde llegó el dinero, tal como aparece (ej. 04147320762)" },
              metodo: {
                type: "string",
                enum: METODOS,
                description:
                  "Tipo de comprobante: NEQUI (app Nequi), BANCOLOMBIA (transferencia nacional), ZELLE, BOLIVARES (banco de Venezuela o pago móvil), USDT (Binance), REMITLY, WESTERN_BANCOLOMBIA (Western a cuenta Bancolombia), WESTERN_TAQUILLA (giro Western con MTCN), PAGO_FACTURA (Efecty u orden de servicio), BANCOLOMBIA_INTERNACIONAL (correo con 'Total al destinatario')",
              },
            },
          },
        },
      ],
      ejecutar: async (_nombre, args) => {
        leido = args;
        return "Registrado.";
      },
      maxPasos: 2,
    });
  } catch (err) {
    if (err instanceof ErrorIA) throw errorHttp(`La IA no pudo leer la imagen: ${err.message}`, 502);
    throw err;
  }
  if (!leido) throw errorHttp("No pude sacar datos de esa imagen. Probá con una foto más nítida o cargalo a mano.", 422);
  return ordenar(leido as Record<string, unknown>);
}
