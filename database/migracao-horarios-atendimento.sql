BEGIN;

CREATE TABLE IF NOT EXISTS configuracao_atendimento (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  resposta_ativa boolean NOT NULL DEFAULT false,
  horarios jsonb NOT NULL DEFAULT '{"1":["08:00","20:00"],"2":["08:00","20:00"],"3":["08:00","20:00"],"4":["08:00","20:00"],"5":["08:00","20:00"],"6":["09:00","16:00"]}',
  feriados date[] NOT NULL DEFAULT '{}',
  mensagem_ausencia text NOT NULL DEFAULT 'Olá! Recebemos sua mensagem fora do horário de atendimento. Nossa equipe responderá no próximo expediente.',
  inatividade_desde timestamptz
);
INSERT INTO configuracao_atendimento (id) VALUES (true) ON CONFLICT DO NOTHING;

ALTER TABLE atendimentos ADD COLUMN IF NOT EXISTS resposta_ausencia_ate timestamp;
ALTER TABLE atendimentos ADD COLUMN IF NOT EXISTS encerrado_inatividade_em timestamptz;
ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS resposta_ausencia boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS avisos_whatsapp_atendimento (
  atendimento_id uuid NOT NULL REFERENCES atendimentos(id) ON DELETE CASCADE,
  mensagem_id uuid NOT NULL REFERENCES mensagens(id) ON DELETE CASCADE,
  etapa smallint NOT NULL CHECK (etapa BETWEEN 1 AND 4),
  registrado_por uuid REFERENCES usuarios_atendimento(id) ON DELETE SET NULL,
  registrado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mensagem_id, etapa)
);

CREATE OR REPLACE FUNCTION responder_ausencia_atendimento() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  fim_inatividade timestamptz;
  config configuracao_atendimento%ROWTYPE;
  hora_local timestamp;
  expediente jsonb;
  proxima_abertura timestamp;
BEGIN
  IF NOT NEW.visivel_cliente OR NEW.tipo_remetente NOT IN ('CLIENTE', 'ATENDENTE') THEN
    RETURN NEW;
  END IF;

  SELECT encerrado_inatividade_em INTO fim_inatividade FROM atendimentos
  WHERE id = NEW.atendimento_id FOR NO KEY UPDATE;
  IF fim_inatividade IS NOT NULL THEN
    RAISE EXCEPTION 'Atendimento encerrado por inatividade' USING ERRCODE = '55000';
  END IF;
  IF NEW.tipo_remetente <> 'CLIENTE' THEN RETURN NEW; END IF;

  SELECT * INTO config FROM configuracao_atendimento WHERE id AND resposta_ativa;
  IF NOT FOUND THEN RETURN NEW; END IF;
  hora_local := NEW.criado_em AT TIME ZONE 'America/Sao_Paulo';
  expediente := config.horarios -> extract(isodow FROM hora_local)::int::text;
  IF NOT (hora_local::date = ANY(config.feriados))
    AND hora_local::time >= (expediente ->> 0)::time
    AND hora_local::time < (expediente ->> 1)::time THEN
    RETURN NEW;
  END IF;

  SELECT dia::date + (turno ->> 0)::time INTO proxima_abertura
  FROM generate_series(hora_local::date::timestamp, hora_local::date::timestamp + interval '730 days', interval '1 day') dia
  CROSS JOIN LATERAL (SELECT config.horarios -> extract(isodow FROM dia)::int::text AS turno) t
  WHERE NOT (dia::date = ANY(config.feriados))
    AND dia::date + (turno ->> 0)::time > hora_local
  ORDER BY dia LIMIT 1;
  proxima_abertura := coalesce(proxima_abertura, 'infinity'::timestamp);

  UPDATE atendimentos SET resposta_ausencia_ate = proxima_abertura
  WHERE id = NEW.atendimento_id AND resposta_ausencia_ate IS DISTINCT FROM proxima_abertura;
  IF FOUND THEN
    INSERT INTO mensagens (atendimento_id, tipo_remetente, texto, criado_em, resposta_ausencia)
    VALUES (NEW.atendimento_id, 'SISTEMA', config.mensagem_ausencia, NEW.criado_em + interval '1 millisecond', true);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mensagens_responder_ausencia ON mensagens;
CREATE TRIGGER mensagens_responder_ausencia AFTER INSERT ON mensagens
FOR EACH ROW EXECUTE FUNCTION responder_ausencia_atendimento();

CREATE OR REPLACE FUNCTION proteger_orcamento_inatividade() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  fim_inatividade timestamptz;
BEGIN
  IF NEW.status_orcamento = 'CANCELADO' THEN RETURN NEW; END IF;
  SELECT encerrado_inatividade_em INTO fim_inatividade FROM atendimentos
  WHERE id = NEW.atendimento_id FOR NO KEY UPDATE;
  IF fim_inatividade IS NOT NULL THEN
    RAISE EXCEPTION 'Atendimento encerrado por inatividade' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orcamentos_proteger_inatividade ON orcamentos;
CREATE TRIGGER orcamentos_proteger_inatividade AFTER INSERT OR UPDATE OF status_orcamento ON orcamentos
FOR EACH ROW EXECUTE FUNCTION proteger_orcamento_inatividade();

CREATE OR REPLACE VIEW atendimentos_aguardando_cliente AS
SELECT a.id, a.numero_atendimento, a.nome_cliente, a.telefone, a.atendente_id, a.encerrado_inatividade_em,
       m.id AS mensagem_id, m.criado_em AS desde,
       CASE
         WHEN a.encerrado_inatividade_em IS NOT NULL THEN 4
         WHEN m.criado_em > now() - interval '30 minutes'
           OR m.criado_em <= now() - interval '24 hours' THEN NULL
         WHEN m.criado_em <= now() - interval '5 hours 30 minutes' THEN 3
         WHEN m.criado_em <= now() - interval '3 hours 30 minutes' THEN 2
         ELSE 1
       END AS etapa
FROM configuracao_atendimento config
JOIN atendimentos a ON a.encerrado_inatividade_em IS NOT NULL OR (
  config.inatividade_desde IS NOT NULL AND a.status = 'PENDENTE' AND a.montador_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM orcamentos o WHERE o.atendimento_id = a.id
    AND (o.status_orcamento <> 'CANCELADO' OR o.aceito_cliente_em IS NOT NULL OR o.status_pag_cliente = 'PAGO')
  )
)
CROSS JOIN LATERAL (
  SELECT id, tipo_remetente, criado_em FROM mensagens
  WHERE atendimento_id = a.id AND visivel_cliente AND tipo_remetente IN ('CLIENTE', 'ATENDENTE')
  ORDER BY criado_em DESC, (tipo_remetente = 'CLIENTE') DESC, id DESC LIMIT 1
) m
WHERE config.id AND m.tipo_remetente = 'ATENDENTE'
  AND (a.encerrado_inatividade_em IS NOT NULL OR m.criado_em >= config.inatividade_desde);

CREATE OR REPLACE FUNCTION encerrar_atendimentos_inativos() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  candidato record;
  total integer := 0;
  encerramento text := 'Encerramos este atendimento porque não recebemos sua resposta em 24 horas. Se ainda precisar de ajuda, abra um novo atendimento pelo portal da JLL Montagens.';
BEGIN
  FOR candidato IN
    SELECT id, mensagem_id FROM atendimentos_aguardando_cliente
    WHERE encerrado_inatividade_em IS NULL AND desde <= now() - interval '24 hours'
    ORDER BY desde LIMIT 50
  LOOP
    PERFORM 1 FROM atendimentos WHERE id = candidato.id FOR NO KEY UPDATE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    -- Reavalia com a linha bloqueada, pois uma mensagem ou um orçamento pode ter chegado.
    IF NOT EXISTS (
      SELECT 1 FROM atendimentos_aguardando_cliente
      WHERE id = candidato.id AND mensagem_id = candidato.mensagem_id
      AND encerrado_inatividade_em IS NULL AND desde <= now() - interval '24 hours'
    ) THEN CONTINUE; END IF;

    UPDATE atendimentos SET status = 'ATENDIMENTO_FINALIZADO', encerrado_em = now(),
      encerrado_inatividade_em = now(), atualizado_em = now() WHERE id = candidato.id;
    INSERT INTO mensagens (atendimento_id, tipo_remetente, texto)
    VALUES (candidato.id, 'SISTEMA', encerramento);
    INSERT INTO eventos_atendimento (atendimento_id, tipo_evento, detalhes)
    VALUES (candidato.id, 'ATENDIMENTO_ENCERRADO_INATIVIDADE', jsonb_build_object('ultimaMensagemId', candidato.mensagem_id));
    total := total + 1;
  END LOOP;
  RETURN total;
END;
$$;

COMMIT;
