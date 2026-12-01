// Los nombres de los clientes se guardan siempre igual, aunque se escriban apurados o con mayúsculas al azar:
//   "juan  de la CRUZ" → "Juan de la Cruz" · "MARÍA josé PÉREZ" → "María José Pérez"
// Cada palabra con la primera letra en mayúscula y el resto en minúscula; los enlaces (de, del, la…) en minúscula,
// salvo al principio. Los guiones y apóstrofos también separan ("ana-maría" → "Ana-María", "o'neil" → "O'Neil").
const ENLACES = new Set(["de", "del", "la", "las", "los", "y", "e", "da", "do", "dos", "das", "van", "von"]);

function palabra(p: string) {
  return p
    .split(/([-'’])/)
    .map((trozo) => (/^[-'’]$/.test(trozo) || !trozo ? trozo : trozo.charAt(0).toLocaleUpperCase("es") + trozo.slice(1)))
    .join("");
}

export function nombrePropio(nombre: string): string {
  const limpio = nombre.trim().replace(/\s+/g, " ").toLocaleLowerCase("es");
  if (!limpio) return limpio;
  return limpio
    .split(" ")
    .map((p, i) => (i > 0 && ENLACES.has(p) ? p : palabra(p)))
    .join(" ");
}
