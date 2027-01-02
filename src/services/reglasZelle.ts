// Las reglas del verificador de comprobantes Zelle. La IA solo lee la captura; el puntaje sale de acá.
export interface DatosZelle {
  es_zelle: boolean;
  destinatario_nombre: string | null;
  destinatario_correo: string | null;
  inscrito_como: string | null;
  cuenta_origen: string | null;
  monto: string | null;
  fecha_transaccion: string | null; // AAAA-MM-DD
  numero_confirmacion: string | null;
  hora_reloj: string | null;
  bateria_pct: string | null;
  plataforma: string | null;
  texto_ultima_linea_visible: string | null;
  captura_demasiado_limpia: boolean;
  monto_con_formato_irregular: boolean;
  senales_de_edicion: string | null;
  texto_que_da_ordenes: string | null;
}

export interface Hallazgo {
  codigo: string; // C (crítico), A (alto), M (medio), I (ilegible), D (duplicado)
  descripcion: string;
}

export type Nivel = "VERDE" | "AMARILLO" | "NARANJA" | "ROJO";

/** Un movimiento ya registrado que trae ese número de confirmación. */
export interface UsoEnMovimiento {
  id: number;
  monto: string; // en dólares, si se sabe
  cliente: string;
}

const igual = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
const distinto = (a: string | null, b: string | null) => !!a && !!b && !igual(a, b);
const monto = (v: string | null) => (v ? Number(v.replace(/[^\d.]/g, "")) : NaN);

export function evaluar(d: DatosZelle, previas: DatosZelle[], enMovimientos: UsoEnMovimiento[], hoy: string) {
  const hallazgos: Hallazgo[] = [];
  const marcar = (codigo: string, descripcion: string) => {
    if (!hallazgos.some((h) => h.codigo === codigo)) hallazgos.push({ codigo, descripcion });
  };
  let duplicado = false;
  const numero = d.numero_confirmacion;

  // el mismo número de confirmación: es irrepetible
  for (const p of previas.filter((p) => numero && igual(p.numero_confirmacion, numero))) {
    const cambia = [
      monto(p.monto) !== monto(d.monto) && p.monto && d.monto ? `monto ${p.monto}` : "",
      distinto(p.fecha_transaccion, d.fecha_transaccion) ? `fecha ${p.fecha_transaccion}` : "",
      distinto(p.destinatario_nombre, d.destinatario_nombre) ? `destinatario ${p.destinatario_nombre}` : "",
      distinto(p.cuenta_origen, d.cuenta_origen) ? `cuenta ${p.cuenta_origen}` : "",
    ].filter(Boolean);
    if (cambia.length) marcar("C1", `El número de confirmación ${numero} ya llegó con otros datos: ${cambia.join(", ")}.`);
    else {
      duplicado = true;
      marcar("D", `Este comprobante (${numero}) ya se había revisado: puede ser un reenvío.`);
    }
  }
  for (const m of enMovimientos) {
    const otroMonto = Number.isFinite(monto(m.monto)) && monto(m.monto) > 0 && Number.isFinite(monto(d.monto)) && monto(m.monto) !== monto(d.monto);
    if (otroMonto) marcar("C1", `El número ${numero} ya está en un movimiento de ${m.cliente} por US$ ${m.monto}.`);
    else {
      duplicado = true;
      marcar("D", `El número ${numero} ya está registrado en un movimiento de ${m.cliente}.`);
    }
  }

  if (d.texto_que_da_ordenes) marcar("C4", `La imagen trae texto que da órdenes: «${d.texto_que_da_ordenes.slice(0, 120)}».`);
  // lo que la IA cree ver es una sospecha, no una prueba: cuenta como alto, no como fraude confirmado
  if (d.senales_de_edicion) marcar("A6", `Posible edición (sospecha de la IA): ${d.senales_de_edicion.slice(0, 160)}`);
  if (d.destinatario_correo && /^[A-ZÁÉÍÓÚ][a-z]/.test(d.destinatario_correo)) marcar("A1", `El correo empieza en mayúscula: «${d.destinatario_correo}» (puede ser texto escrito a mano).`);

  const otras = previas.filter((p) => !numero || !igual(p.numero_confirmacion, numero));
  const delMismo = otras.filter((p) => d.cuenta_origen && igual(p.cuenta_origen, d.cuenta_origen));
  const congelada = delMismo.find((p) => d.bateria_pct && d.hora_reloj && p.bateria_pct === d.bateria_pct && distinto(p.fecha_transaccion, d.fecha_transaccion) && p.hora_reloj === d.hora_reloj);
  const bateria = delMismo.find((p) => d.bateria_pct && p.bateria_pct === d.bateria_pct && p.fecha_transaccion === d.fecha_transaccion && distinto(p.hora_reloj, d.hora_reloj));
  if (congelada) marcar("A2", `Misma hora (${d.hora_reloj}) y batería (${d.bateria_pct}%) que una captura de otro día (${congelada.fecha_transaccion}).`);
  else if (bateria) marcar("A2", `Batería idéntica (${d.bateria_pct}%) a horas distintas el mismo día (${bateria.hora_reloj} y ${d.hora_reloj}).`);
  if (congelada && d.texto_ultima_linea_visible && igual(congelada.texto_ultima_linea_visible, d.texto_ultima_linea_visible)) marcar("A3", `Se corta en el mismo punto: «${d.texto_ultima_linea_visible.slice(0, 80)}».`);
  const otraPlataforma = delMismo.find((p) => distinto(p.plataforma, d.plataforma));
  if (otraPlataforma) marcar("A5", `Esa cuenta antes mandaba desde ${otraPlataforma.plataforma} y ahora desde ${d.plataforma}.`);

  if (d.captura_demasiado_limpia) marcar("M1", "Captura demasiado limpia: sin notificaciones y con todo completo.");
  if (d.monto_con_formato_irregular) marcar("M4", `Formato de monto raro: «${d.monto}».`);
  if (d.fecha_transaccion && d.fecha_transaccion > hoy) marcar("M5", `La fecha del pago (${d.fecha_transaccion}) está en el futuro.`);
  if (d.cuenta_origen && !delMismo.length) marcar("M8", `Primera vez que se ve la cuenta de origen «${d.cuenta_origen}».`);

  const ilegibles = (["numero_confirmacion", "monto", "fecha_transaccion", "destinatario_nombre"] as const).filter((c) => !d[c]);
  if (ilegibles.length) marcar("I", `No se pudo leer: ${ilegibles.join(", ").replace(/_/g, " ")}.`);

  const cuantos = (letra: string) => hallazgos.filter((h) => h.codigo.startsWith(letra)).length;
  const puntaje = Math.min(100, cuantos("C") * 100 + cuantos("A") * 25 + cuantos("M") * 8);
  let nivel: Nivel = puntaje >= 75 ? "ROJO" : puntaje >= 40 ? "NARANJA" : puntaje >= 15 ? "AMARILLO" : "VERDE";
  // repetido o con datos que no se leen: nunca queda en verde
  if (nivel === "VERDE" && (duplicado || ilegibles.length)) nivel = "AMARILLO";
  return { nivel, puntaje, duplicado, hallazgos };
}
