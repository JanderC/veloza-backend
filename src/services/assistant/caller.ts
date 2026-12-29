/**
 * Cómo llega la asistente a los datos: las herramientas NO tocan la base, llaman a la propia API (127.0.0.1) con la
 * sesión del usuario, así aplican los mismos permisos que en el panel. Leer = solo GET de una lista blanca.
 * Escribir = solo al confirmar un borrador, y solo en las rutas de RUTAS_ESCRITURA.
 */
const RUTAS_LECTURA = [
  /^\/api\/taquillas$/,
  /^\/api\/taquilla(-\d+)?$/,
  /^\/api\/taquilla(-\d+)?\/(historial|movimientos-caja)$/,
  /^\/api\/solicitudes-wa(\/contador)?$/,
  /^\/api\/tasas\/(tablero|tablero\/historial|trm-colombia|externas)$/,
  /^\/api\/cajas\/tablero$/,
  /^\/api\/caja-fuerte$/,
  /^\/api\/terceros$/,
  /^\/api\/terceros\/\d+\/resumen$/,
  /^\/api\/cuentas-corrientes$/,
  /^\/api\/cuentas-corrientes\/\d+\/estado-cuenta$/,
  /^\/api\/capital\/(sistema|cuadres)$/,
  /^\/api\/gastos$/,
  /^\/api\/reportes\/(rendimiento|clientes-frecuentes)$/,
  /^\/api\/transacciones\/solicitudes$/,
  /^\/api\/monedas$/,
];

// Lo único que un borrador confirmado puede ejecutar
export const RUTAS_ESCRITURA: [string, RegExp][] = [
  ["PATCH", /^\/api\/tasas\/tablero$/],
  ["POST", /^\/api\/gastos$/],
  ["POST", /^\/api\/taquilla(-\d+)?\/(deudas|caja|caja-fuerte|operaciones)$/],
];

// Ni leer ni escribir, pase lo que pase con las listas de arriba
const PROHIBIDAS = /^\/api\/(assistant|auth|usuarios|whatsapp|contratos)(\/|$)/i;

export class ErrorApi extends Error {
  constructor(
    mensaje: string,
    public status: number | null = null,
    public codigo: string | null = null
  ) {
    super(mensaje);
    this.name = "ErrorApi";
  }
}

export interface Peticion {
  auth: string;
  soloLectura?: boolean;
  draftId?: string;
  fetchImpl?: typeof fetch;
  puerto?: string | number;
}

export function crearCaller({ auth, soloLectura = true, draftId, fetchImpl = fetch, puerto = process.env.PORT ?? 4000 }: Peticion) {
  const base = `http://127.0.0.1:${puerto}`;
  return async function llamar<T = any>(metodo: string, ruta: string, cuerpo?: unknown): Promise<T> {
    const m = metodo.toUpperCase();
    if (soloLectura && m !== "GET") throw new ErrorApi(`Las consultas solo pueden leer (se intentó ${m}).`);

    // La ruta se resuelve antes de revisarla: "/api/x/../auth" también queda bloqueada
    let url: URL;
    let camino: string;
    try {
      url = new URL(ruta, base);
      camino = decodeURIComponent(url.pathname);
    } catch {
      throw new ErrorApi("Ruta inválida.");
    }
    if (url.origin !== base || !camino.startsWith("/api/") || /\/{2,}|\.\.|\\/.test(camino) || PROHIBIDAS.test(camino)) {
      throw new ErrorApi("Ruta no permitida.");
    }
    const permitida = m === "GET" ? RUTAS_LECTURA.some((re) => re.test(camino)) : RUTAS_ESCRITURA.some(([x, re]) => x === m && re.test(camino));
    if (!permitida) throw new ErrorApi("Esa acción no está permitida para la asistente.");

    const headers: Record<string, string> = { Authorization: auth };
    if (cuerpo !== undefined) headers["Content-Type"] = "application/json";
    if (draftId) headers["x-assistant-draft"] = draftId;
    const sinRespuesta =
      m === "GET" ? "El sistema tardó demasiado en responder." : "No hubo respuesta del sistema: revisa en el panel si quedó hecho antes de repetirlo.";
    let r: Response;
    try {
      r = await fetchImpl(url.href, {
        method: m,
        headers,
        redirect: "error",
        body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
        signal: AbortSignal.timeout(m === "GET" ? 25_000 : 60_000),
      });
    } catch {
      throw new ErrorApi(sinRespuesta);
    }
    const datos = (await r.json().catch(() => null)) as { error?: string; codigo?: string } | null;
    if (!r.ok) {
      // una escritura con error del servidor pudo quedar a medias
      if (m !== "GET" && r.status >= 500) throw new ErrorApi("El sistema falló al guardarlo: revisa en el panel si quedó hecho antes de repetirlo.", r.status);
      throw new ErrorApi(datos?.error ?? `El sistema respondió ${r.status}.`, r.status, datos?.codigo ?? null);
    }
    return datos as T;
  };
}

// ---------- lo que se le muestra al modelo ----------
export const MAX_CARACTERES = 24_000;

// Se quitan a cualquier profundidad. "confirmada" contiene "firma": por eso (?<!con)
const CLAVE_SENSIBLE = /password|contrasena|hash|huella|token|secret|api_?key|authorization|session|(?<!con)firma/i;
const PALABRAS_SENSIBLES = new Set(["pin", "qr", "seed"]);
// Cédulas y cuentas: solo los últimos 4 dígitos
const CLAVE_DOCUMENTO = /cedula|identificacion|numero_?cuenta|cuenta_destino/i;

const claveSensible = (k: string) =>
  CLAVE_SENSIBLE.test(k) ||
  k
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_\s-]+/)
    .some((p) => PALABRAS_SENSIBLES.has(p));

const tapar = (numeros: string) => {
  const d = numeros.replace(/\D/g, "");
  return d.length < 6 ? numeros : `•••${d.slice(-4)}`;
};
const taparDocumento = (t: string) => t.replace(/\d[\d.\s-]*\d/g, tapar);

// Lo que en un texto anuncia una cédula o una cuenta ("cuenta" sola no: "abono a cuenta 500.000" es plata)
const ETIQUETA = [
  "c[eé]dula", "\\bc\\.?\\s?[ci]\\b\\.?", "documento", "identificaci[oó]n", "(?:n[uú]mero|nro\\.?|no\\.|#)\\s*(?:de\\s+)?cuenta",
  "cuenta\\s*(?::|#|de ahorros|corriente|bancaria)", "\\bcta\\b\\.?", "ahorros", "corriente", "pago m[oó]vil",
].join("|");
const CON_ETIQUETA = new RegExp(`((?:${ETIQUETA})[^\\d\\n]{0,20})(\\d[\\d.\\s-]{4,30}\\d)`, "gi");

/** En texto libre: números con etiqueta de cédula o cuenta, cédulas venezolanas y tiras muy largas. */
export function taparTexto(t: string) {
  return t
    .replace(CON_ETIQUETA, (_m, antes: string, n: string) => antes + tapar(n))
    .replace(/\b([VE])-?(\d{7,9}|\d{1,2}(?:\.\d{3}){2})\b/g, (_m, letra: string, n: string) => `${letra}-${tapar(n)}`)
    .replace(/\d{4}(?:[ -]\d{4}){3,}|\d{14,}/g, tapar);
}

export function redact(valor: unknown, clave = ""): unknown {
  if (Array.isArray(valor)) return valor.map((v) => redact(v, clave));
  if (valor instanceof Date) return valor.toISOString();
  if (valor && typeof valor === "object") {
    const limpio: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(valor)) if (!claveSensible(k)) limpio[k] = redact(v, k);
    return limpio;
  }
  if (typeof valor === "number" && CLAVE_DOCUMENTO.test(clave)) return tapar(String(valor));
  if (typeof valor !== "string") return valor;
  if (/^data:[^,]{0,100};base64,/i.test(valor)) return "[archivo]";
  return CLAVE_DOCUMENTO.test(clave) ? taparDocumento(valor) : taparTexto(valor);
}

/** JSON sin datos sensibles y de tamaño limitado: si no cabe se quitan filas del final de `items`. */
export function toResult(datos: unknown): string {
  const limpio = redact(datos) as { items?: unknown[] } | null;
  const texto = JSON.stringify(limpio) ?? "null";
  if (texto.length <= MAX_CARACTERES) return texto;
  if (limpio && Array.isArray(limpio.items)) {
    const items = [...limpio.items];
    while (items.length) {
      items.length = Math.floor(items.length * 0.8);
      const t = JSON.stringify({ ...limpio, items, recortado: true, aviso: "Resultado recortado por tamaño: pide menos filas o filtra más." });
      if (t.length <= MAX_CARACTERES) return t;
    }
  }
  return JSON.stringify({ recortado: true, aviso: "Resultado recortado por tamaño: filtra más.", texto: texto.slice(0, MAX_CARACTERES / 2) }).slice(0, MAX_CARACTERES);
}
