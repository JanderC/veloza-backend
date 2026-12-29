-- La asistente de los dueños (Sofía): borradores que se confirman tocando un botón, consumo diario y auditoría.
-- Solo tablas nuevas: no toca nada de lo que ya existe.
CREATE TABLE IF NOT EXISTS assistant_drafts (
  id              bigserial   PRIMARY KEY,
  user_id         integer     NOT NULL,
  conversation_id uuid        NOT NULL,
  tool            text        NOT NULL,
  summary         text        NOT NULL,
  request         jsonb       NOT NULL,
  status          text        NOT NULL DEFAULT 'PENDIENTE' CHECK (status IN ('PENDIENTE', 'EJECUTANDO', 'CONFIRMADO', 'CANCELADO', 'ERROR')),
  result          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz
);
CREATE INDEX IF NOT EXISTS idx_assistant_drafts_conversacion ON assistant_drafts (conversation_id);

-- Un renglón por mensaje: para el tope diario y para saber cuánto se gasta
CREATE TABLE IF NOT EXISTS assistant_messages (
  id                 bigserial   PRIMARY KEY,
  user_id            integer     NOT NULL,
  conversation_id    uuid        NOT NULL,
  input_tokens       integer     NOT NULL DEFAULT 0,
  output_tokens      integer     NOT NULL DEFAULT 0,
  cache_read_tokens  integer     NOT NULL DEFAULT 0,
  cache_write_tokens integer     NOT NULL DEFAULT 0,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_assistant_messages_dia ON assistant_messages (user_id, created_at);

CREATE TABLE IF NOT EXISTS assistant_audit (
  id              bigserial   PRIMARY KEY,
  user_id         integer     NOT NULL,
  conversation_id uuid,
  draft_id        bigint,
  accion          text        NOT NULL,
  tool            text        NOT NULL,
  params          jsonb,
  result          text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_assistant_audit_fecha ON assistant_audit (created_at);
