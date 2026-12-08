-- Libro de caja (Caja Fuerte y taquillas): de cada movimiento de caja se busca el cliente y la operación que lo generó.
CREATE INDEX IF NOT EXISTS idx_mov_cc_movimiento_caja ON movimientos_cuenta_corriente (movimiento_caja_id) WHERE movimiento_caja_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mov_cc_pagado_movimiento ON movimientos_cuenta_corriente (pagado_movimiento_id) WHERE pagado_movimiento_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_operaciones_taquilla_caja_confirmado ON operaciones_taquilla (caja_id, confirmado_en);
CREATE INDEX IF NOT EXISTS idx_operaciones_taquilla_caja_creado ON operaciones_taquilla (caja_id, created_at);
