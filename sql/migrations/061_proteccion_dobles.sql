-- Confirmaciones dobles: la huella (SHA-256) de cada foto de comprobante, para no cargar la misma foto dos veces,
-- y quién dijo "es otra transferencia" cuando el sistema avisó que parecía repetida.
CREATE TABLE IF NOT EXISTS huellas_comprobantes (
  huella        text        NOT NULL,
  movimiento_id integer     NOT NULL REFERENCES movimientos_cuenta_corriente(id) ON DELETE CASCADE,
  creado_en     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (huella, movimiento_id)
);

CREATE TABLE IF NOT EXISTS dobles_confirmados (
  id            serial PRIMARY KEY,
  movimiento_id integer     NOT NULL REFERENCES movimientos_cuenta_corriente(id) ON DELETE CASCADE,
  parecido_id   integer     REFERENCES movimientos_cuenta_corriente(id) ON DELETE SET NULL,
  usuario_id    integer     REFERENCES usuarios(id),
  creado_en     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_dobles_confirmados_movimiento ON dobles_confirmados (movimiento_id);
