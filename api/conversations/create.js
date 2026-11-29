const { randomUUID } = require('node:crypto');
const { getDatabase, normalizePhone, publicConversation } = require('../_db');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  const name = String(req.body?.name || '').trim();
  const phone = normalizePhone(req.body?.phone);
  if (name.length < 2 || phone.length < 12) return res.status(400).json({ error: 'Informe nome e telefone válidos.' });
  try {
    const sql = getDatabase();
    const open = await sql`SELECT * FROM atendimentos WHERE telefone = ${phone} AND status NOT IN ('ATENDIMENTO_FINALIZADO','CANCELADO') LIMIT 1`;
    if (open[0]) return res.status(200).json({ existing: true, conversation: publicConversation(open[0]) });
    const id = randomUUID();
    const defaultWelcome = 'Aguarde só mais um pouco, que um especialista irá lhe atender.';
    const [rows, messages] = await sql.transaction([
      sql`INSERT INTO atendimentos (id, nome_cliente, telefone) VALUES (${id}, ${name}, ${phone})
        ON CONFLICT (telefone) WHERE status NOT IN ('ATENDIMENTO_FINALIZADO','CANCELADO') DO NOTHING RETURNING *`,
      sql`WITH saudacao AS MATERIALIZED (
          SELECT reservar_resposta_ausencia_atendimento(id, criado_em) AS ausencia
          FROM atendimentos WHERE id = ${id}
        )
        INSERT INTO mensagens (atendimento_id, tipo_remetente, texto, resposta_ausencia)
        SELECT ${id}::uuid, 'SISTEMA', COALESCE(ausencia, ${defaultWelcome}), ausencia IS NOT NULL
        FROM saudacao RETURNING texto`
    ]);
    const conversation = rows[0];
    if (!conversation) {
      const [existing] = await sql`SELECT * FROM atendimentos WHERE telefone = ${phone}
        AND status NOT IN ('ATENDIMENTO_FINALIZADO','CANCELADO') LIMIT 1`;
      if (existing) return res.status(200).json({ existing: true, conversation: publicConversation(existing) });
      return res.status(409).json({ error: 'O atendimento anterior foi encerrado. Tente iniciar a conversa novamente.' });
    }
    try {
      const { notifyAttendance } = require('../admin/_push');
      await notifyAttendance({ atendimentoId: conversation.id, tipo: 'NOVO_ATENDIMENTO', titulo: 'Novo atendimento', mensagem: `${name} iniciou um atendimento.` });
    } catch (pushError) {
      console.error('Push de novo atendimento não enviado', pushError);
    }
    return res.status(201).json({ existing: false, conversation: publicConversation(conversation), message: messages[0].texto });
  } catch (error) {
    console.error('Create conversation failed', error);
    return res.status(500).json({ error: 'Não foi possível iniciar o atendimento.' });
  }
};
