-- Verificador de comprobantes Zelle: lo leído de cada captura y su dictamen, para compararlas entre sí. Tabla nueva.
CREATE TABLE IF NOT EXISTS verificaciones_zelle (
  id           bigserial   PRIMARY KEY,
  huella       text        NOT NULL,
  numero       text,
  datos        jsonb       NOT NULL,
  nivel        text        NOT NULL CHECK (nivel IN ('VERDE', 'AMARILLO', 'NARANJA', 'ROJO')),
  puntaje      integer     NOT NULL,
  duplicado    boolean     NOT NULL DEFAULT false,
  hallazgos    jsonb       NOT NULL,
  imagen_key   text,
  usuario_id   integer     NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_verificaciones_zelle_numero ON verificaciones_zelle (lower(numero));
CREATE INDEX IF NOT EXISTS idx_verificaciones_zelle_huella ON verificaciones_zelle (huella);
