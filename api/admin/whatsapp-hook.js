const { getDatabase, normalizePhone } = require('../_db');
const { authenticatedUser } = require('./_auth');
const { canManageAll } = require('./_permissions');
const { createResumeToken } = require('../conversations/_resume-token');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
  try {
    const user = await authenticatedUser(req);
    if (!user) return res.status(401).json({ error: 'Sessão expirada.' });
    const id = String(req.body?.atendimentoId || '');
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      return res.status(400).json({ error: 'Atendimento inválido.' });
    }
    const sql = getDatabase();
    const [conversation] = await sql`
      SELECT id, nome_cliente, telefone FROM atendimentos
      WHERE id = ${id} AND status NOT IN ('ATENDIMENTO_FINALIZADO', 'CANCELADO')
        AND (${canManageAll(user)} OR atendente_id = ${user.id})
      LIMIT 1`;
    if (!conversation) return res.status(404).json({ error: 'Atendimento indisponível para envio.' });
    const phone = normalizePhone(conversation.telefone);
    if (!/^55\d{10,11}$/.test(phone)) return res.status(422).json({ error: 'O cliente não tem um telefone válido para o WhatsApp.' });

    const link = `https://www.jllmontagens.com.br/#retomar=${createResumeToken(conversation.id)}`;
    const name = String(conversation.nome_cliente || '').trim().replace(/\s+/g, ' ');
    const message = `Olá${name ? ` ${name}` : ''}\n\nVolte ao nosso chat oficial para continuar o seu atendimento.\nClique no link abaixo\n${link}`;
    const whatsappUrl = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
    return res.status(200).json({ message, whatsappUrl });
  } catch (error) {
    console.error('Gancho WhatsApp', error);
    return res.status(500).json({ error: 'Não foi possível preparar a mensagem.' });
  }
};
