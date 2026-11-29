const { timingSafeEqual } = require('node:crypto');
const { getDatabase } = require('../_db');
const { authenticatedUser } = require('./_auth');
const { canManageAll, isAdministrator } = require('./_permissions');

const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const portal = 'https://www.jllmontagens.com.br/';

function validDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateSettings(body) {
  const { horarios, feriados, respostaAtiva, inatividadeAtiva } = body || {};
  const mensagem = typeof body?.mensagem === 'string' ? body.mensagem.trim() : '';
  if (typeof respostaAtiva !== 'boolean' || typeof inatividadeAtiva !== 'boolean' ||
      !horarios || typeof horarios !== 'object' || Array.isArray(horarios) ||
      !Array.isArray(feriados) || feriados.length > 100 || !feriados.every(validDate) ||
      !mensagem || mensagem.length > 1000) return null;
  for (const [day, range] of Object.entries(horarios)) {
    if (!/^[1-7]$/.test(day) || !Array.isArray(range) || range.length !== 2 ||
        !range.every(time => typeof time === 'string' && timePattern.test(time)) || range[0] >= range[1]) return null;
  }
  return { horarios, feriados: [...new Set(feriados)].sort(), mensagem, respostaAtiva, inatividadeAtiva };
}

async function loadSettings(sql) {
  const [settings] = await sql`
    SELECT horarios, feriados::text[] AS feriados, mensagem_ausencia AS mensagem,
      resposta_ativa AS "respostaAtiva", inatividade_desde IS NOT NULL AS "inatividadeAtiva",
      EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('mensagens')
          AND tgname = 'mensagens_responder_ausencia' AND tgenabled IN ('O', 'A')
          AND tgfoid = to_regprocedure('responder_ausencia_atendimento()')
      ) AS "respostaInstalada",
      COALESCE(NOT (local.agora::date = ANY(feriados))
        AND local.agora::time >= (turno.periodo ->> 0)::time
        AND local.agora::time < (turno.periodo ->> 1)::time, false) AS "dentroDoExpediente",
      to_char(local.agora, 'DD/MM/YYYY HH24:MI') AS "horarioBrasilia"
    FROM configuracao_atendimento
    CROSS JOIN LATERAL (SELECT now() AT TIME ZONE 'America/Sao_Paulo' AS agora) local
    CROSS JOIN LATERAL (SELECT horarios -> extract(isodow FROM local.agora)::int::text AS periodo) turno
    WHERE id`;
  return settings;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const action = req.query?.acao;
    if (action === 'processar') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
      const configured = process.env.ATENDIMENTO_CRON_SECRET;
      const expected = Buffer.from(`Bearer ${configured || ''}`);
      const received = Buffer.from(String(req.headers.authorization || ''));
      if (!configured || expected.length !== received.length || !timingSafeEqual(expected, received)) {
        return res.status(401).json({ error: 'Acesso não autorizado.' });
      }
      const sql = getDatabase();
      const [result] = await sql`SELECT encerrar_atendimentos_inativos() AS encerrados`;
      return res.status(200).json(result);
    }

    const user = await authenticatedUser(req);
    if (!user) return res.status(401).json({ error: 'Sessão expirada.' });
    const sql = getDatabase();
    if (action === 'abrir-whatsapp' && req.method === 'GET') {
      const { atendimentoId, mensagemId } = req.query;
      const etapa = Number(req.query.etapa);
      if (!isUuid(atendimentoId) || !isUuid(mensagemId) || ![1, 2, 3, 4].includes(etapa)) {
        return res.status(400).end('Aviso inválido.');
      }
      const [aviso] = await sql`
        SELECT a.telefone, a.numero_atendimento FROM atendimentos_aguardando_cliente a
        WHERE a.id = ${atendimentoId} AND a.mensagem_id = ${mensagemId} AND a.etapa = ${etapa}
          AND (${canManageAll(user)} OR a.atendente_id = ${user.id})
          AND NOT EXISTS (SELECT 1 FROM avisos_whatsapp_atendimento r WHERE r.mensagem_id = a.mensagem_id AND r.etapa = a.etapa)`;
      const phone = String(aviso?.telefone || '').replace(/\D/g, '');
      if (!aviso || !/^55\d{10,11}$/.test(phone)) {
        return res.status(409).end('Aviso indisponível ou telefone inválido. Volte à Central e atualize a fila.');
      }
      const status = etapa === 4
        ? `Encerramos o atendimento #${aviso.numero_atendimento} porque não recebemos sua resposta em 24 horas. Se ainda precisar de ajuda, acesse ${portal} e toque em Solicitar orçamento.`
        : `O atendimento #${aviso.numero_atendimento} está aguardando sua resposta. Acesse ${portal}, toque em Solicitar orçamento e depois em Continuar atendimento.`;
      res.setHeader('Location', `https://wa.me/${phone}?text=${encodeURIComponent(`Olá! Aqui é da JLL Montagens. ${status}`)}`);
      return res.status(302).end();
    }
    if (action === 'avisos') {
      const unrestricted = canManageAll(user);
      if (req.method === 'GET') {
        const avisos = await sql`
          SELECT a.id, a.numero_atendimento, a.nome_cliente, a.mensagem_id, a.etapa, a.desde
          FROM atendimentos_aguardando_cliente a
          WHERE a.etapa IS NOT NULL AND (${unrestricted} OR a.atendente_id = ${user.id})
            AND NOT EXISTS (SELECT 1 FROM avisos_whatsapp_atendimento r WHERE r.mensagem_id = a.mensagem_id AND r.etapa = a.etapa)
          ORDER BY a.encerrado_inatividade_em DESC NULLS LAST, a.desde
          LIMIT 100`;
        return res.status(200).json({ avisos });
      }
      if (req.method === 'POST') {
        const { atendimentoId, mensagemId, etapa } = req.body || {};
        if (!isUuid(atendimentoId) || !isUuid(mensagemId) || ![1, 2, 3, 4].includes(etapa)) {
          return res.status(400).json({ error: 'Aviso inválido.' });
        }
        const [, rows] = await sql.transaction([
          sql`SELECT id FROM atendimentos WHERE id = ${atendimentoId} FOR NO KEY UPDATE`,
          sql`INSERT INTO avisos_whatsapp_atendimento (atendimento_id, mensagem_id, etapa, registrado_por)
            SELECT id, mensagem_id, etapa, ${user.id} FROM atendimentos_aguardando_cliente
            WHERE id = ${atendimentoId} AND mensagem_id = ${mensagemId} AND etapa = ${etapa}
              AND (${unrestricted} OR atendente_id = ${user.id})
            ON CONFLICT DO NOTHING RETURNING registrado_em`
        ]);
        if (!rows.length) return res.status(409).json({ error: 'Este aviso já foi registrado ou deixou de estar pendente. Atualize a fila.' });
        return res.status(200).json({ registrado: true });
      }
      return res.status(405).json({ error: 'Método não permitido.' });
    }

    if (!isAdministrator(user)) return res.status(403).json({ error: 'Acesso exclusivo de administradores.' });
    if (req.method === 'GET') {
      const configuracao = await loadSettings(sql);
      return res.status(200).json({ configuracao, agendadorConfigurado: Boolean(process.env.ATENDIMENTO_CRON_SECRET) });
    }
    if (req.method === 'PUT') {
      const settings = validateSettings(req.body);
      if (!settings) return res.status(400).json({ error: 'Confira os horários, as datas dos feriados e a mensagem de ausência.' });
      await sql`UPDATE configuracao_atendimento SET horarios = ${JSON.stringify(settings.horarios)}::jsonb,
        feriados = ARRAY(SELECT value::date FROM jsonb_array_elements_text(${JSON.stringify(settings.feriados)}::jsonb)),
        mensagem_ausencia = ${settings.mensagem}, resposta_ativa = ${settings.respostaAtiva},
        inatividade_desde = CASE WHEN ${settings.inatividadeAtiva} THEN coalesce(inatividade_desde, now()) ELSE NULL END
        WHERE id`;
      return res.status(200).json({ salvo: true, configuracao: await loadSettings(sql) });
    }
    return res.status(405).json({ error: 'Método não permitido.' });
  } catch (error) {
    console.error('Horários de atendimento', error);
    if (error.code === '42P01' || error.code === '42883') {
      return res.status(503).json({ error: 'O recurso aguarda a migração de horários no banco de dados.' });
    }
    return res.status(500).json({ error: 'Não foi possível concluir a operação de atendimento.' });
  }
};
