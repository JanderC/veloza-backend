-- Caja Fuerte: corregir o eliminar un movimiento cargado a mano (solo los dueños de ese permiso). Nada se borra: el
-- eliminado queda en la lista con monto 0 y marcado, y cada cambio se guarda con cómo estaba, cómo quedó, quién y por qué.
ALTER TABLE movimientos_caja ADD COLUMN IF NOT EXISTS anulado boolean NOT NULL DEFAULT false;
ALTER TABLE movimientos_caja DROP CONSTRAINT IF EXISTS movimientos_caja_monto_check;
ALTER TABLE movimientos_caja ADD CONSTRAINT movimientos_caja_monto_check CHECK (monto > 0 OR (anulado AND monto = 0));

CREATE TABLE IF NOT EXISTS movimientos_caja_ediciones (
  id            bigserial   PRIMARY KEY,
  movimiento_id integer     NOT NULL,
  accion        text        NOT NULL CHECK (accion IN ('EDITADO', 'ELIMINADO')),
  antes         jsonb       NOT NULL,
  despues       jsonb,
  motivo        text        NOT NULL,
  usuario_id    integer     NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_movimientos_caja_ediciones ON movimientos_caja_ediciones (movimiento_id);
