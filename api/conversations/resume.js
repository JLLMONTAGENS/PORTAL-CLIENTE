const { getDatabase, normalizePhone, publicConversation } = require('../_db');
const { readResumeToken } = require('./_resume-token');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  res.setHeader('Cache-Control', 'no-store');
  const token = req.body?.resumeToken;
  const phone = normalizePhone(req.body?.phone);
  const savedId = req.body?.conversationId ?? null;
  try {
    const hasToken = token !== undefined;
    const id = hasToken ? readResumeToken(token) : null;
    if (hasToken && !id) return res.status(410).json({ error: 'Este link é inválido ou expirou.' });
    if (!hasToken && phone.length < 12) return res.status(400).json({ error: 'Informe um telefone válido.' });
    if (!hasToken && savedId !== null && (typeof savedId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(savedId))) {
      return res.status(400).json({ error: 'Atendimento inválido.' });
    }
    const sql = getDatabase();
    const conversations = id
      ? await sql`SELECT * FROM atendimentos WHERE id = ${id} AND status NOT IN ('ATENDIMENTO_FINALIZADO','CANCELADO') LIMIT 1`
      : await sql`SELECT * FROM atendimentos WHERE telefone = ${phone}
          AND (${savedId}::uuid IS NULL OR id = ${savedId}::uuid)
          AND status NOT IN ('ATENDIMENTO_FINALIZADO','CANCELADO') ORDER BY atualizado_em DESC LIMIT 1`;
    if (!conversations[0]) return res.status(404).json({ error: id || savedId ? 'Este atendimento foi encerrado ou não está mais disponível. Você pode iniciar um novo atendimento.' : 'Não encontramos atendimento aberto para este telefone.' });
    const conversation = conversations[0];
    const [messages,quotes] = await Promise.all([
      sql`SELECT m.id, m.tipo_remetente AS sender_type, m.texto AS body, m.criado_em AS created_at, u.nome_exibicao AS sender_name, a.id AS attachment_id, a.tipo_mime AS attachment_mime, a.nome_arquivo AS attachment_name FROM mensagens m LEFT JOIN usuarios_atendimento u ON u.id = m.remetente_id LEFT JOIN anexos_mensagem a ON a.mensagem_id = m.id WHERE m.atendimento_id = ${conversation.id} AND m.visivel_cliente=TRUE ORDER BY m.criado_em ASC`,
      sql`SELECT id,status_orcamento,status_pag_cliente,aceito_cliente_em FROM orcamentos WHERE atendimento_id=${conversation.id} LIMIT 1`
    ]);
    return res.status(200).json({ conversation: publicConversation(conversation), messages, quote:quotes[0]||null });
  } catch (error) {
    console.error('Resume conversation failed', error);
    return res.status(500).json({ error: 'Não foi possível recuperar o atendimento.' });
  }
};
