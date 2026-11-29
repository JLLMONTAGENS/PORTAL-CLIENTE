BEGIN;

-- Reutiliza a regra de ausência na abertura e nas mensagens seguintes.
CREATE OR REPLACE FUNCTION reservar_resposta_ausencia_atendimento(
  atendimento uuid, ocorrido_em timestamptz
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  config configuracao_atendimento%ROWTYPE;
  hora_local timestamp;
  expediente jsonb;
  proxima_abertura timestamp;
BEGIN
  SELECT * INTO config FROM configuracao_atendimento WHERE id AND resposta_ativa;
  IF NOT FOUND THEN RETURN NULL; END IF;

  hora_local := ocorrido_em AT TIME ZONE 'America/Sao_Paulo';
  expediente := config.horarios -> extract(isodow FROM hora_local)::int::text;
  IF NOT (hora_local::date = ANY(config.feriados))
    AND hora_local::time >= (expediente ->> 0)::time
    AND hora_local::time < (expediente ->> 1)::time THEN
    RETURN NULL;
  END IF;

  SELECT dia::date + (turno ->> 0)::time INTO proxima_abertura
  FROM generate_series(hora_local::date::timestamp, hora_local::date::timestamp + interval '730 days', interval '1 day') dia
  CROSS JOIN LATERAL (SELECT config.horarios -> extract(isodow FROM dia)::int::text AS turno) t
  WHERE NOT (dia::date = ANY(config.feriados))
    AND dia::date + (turno ->> 0)::time > hora_local
  ORDER BY dia LIMIT 1;
  proxima_abertura := coalesce(proxima_abertura, 'infinity'::timestamp);

  UPDATE atendimentos SET resposta_ausencia_ate = proxima_abertura
  WHERE id = atendimento AND resposta_ausencia_ate IS DISTINCT FROM proxima_abertura;
  IF FOUND THEN RETURN config.mensagem_ausencia; END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION responder_ausencia_atendimento() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  fim_inatividade timestamptz;
  aviso text;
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

  aviso := reservar_resposta_ausencia_atendimento(NEW.atendimento_id, NEW.criado_em);
  IF aviso IS NOT NULL THEN
    INSERT INTO mensagens (atendimento_id, tipo_remetente, texto, criado_em, resposta_ausencia)
    VALUES (NEW.atendimento_id, 'SISTEMA', aviso, NEW.criado_em + interval '1 millisecond', true);
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
