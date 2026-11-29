const {getDatabase,normalizePhone,publicConversation}=require('../_db');

function displayPhone(value){
  const digits=String(value||'').replace(/\D/g,'').replace(/^55(?=\d{10,11}$)/,'');
  if(digits.length===11)return `(${digits.slice(0,2)}) ${digits.slice(2,7)}-${digits.slice(7)}`;
  if(digits.length===10)return `(${digits.slice(0,2)}) ${digits.slice(2,6)}-${digits.slice(6)}`;
  return String(value||'');
}

module.exports=async function handler(req,res){
  if(req.method!=='POST')return res.status(405).json({error:'Método não permitido'});
  const phone=normalizePhone(req.body?.phone);
  if(phone.length<12)return res.status(400).json({error:'Informe um telefone válido, com DDD.'});
  try{
    const sql=getDatabase();
    const conversations=await sql`SELECT a.*,m.nome AS montador_nome,m.nome_completo AS montador_nome_completo,COALESCE(m.whatsapp,m.telefone) AS montador_contato FROM atendimentos a LEFT JOIN montadores m ON m.id=a.montador_id WHERE a.telefone=${phone} ORDER BY (a.status NOT IN ('ATENDIMENTO_FINALIZADO','CANCELADO')) DESC,a.atualizado_em DESC LIMIT 1`;
    if(!conversations[0])return res.status(404).json({error:'Não encontramos atendimento para este telefone.'});
    const conversation=conversations[0];
    const [messages,quotes,events]=await Promise.all([
      sql`SELECT m.id,m.tipo_remetente AS sender_type,m.texto AS body,m.criado_em AS created_at,u.nome_exibicao AS sender_name,a.id AS attachment_id,a.tipo_mime AS attachment_mime,a.nome_arquivo AS attachment_name FROM mensagens m LEFT JOIN usuarios_atendimento u ON u.id=m.remetente_id LEFT JOIN anexos_mensagem a ON a.mensagem_id=m.id WHERE m.atendimento_id=${conversation.id} AND m.visivel_cliente=TRUE ORDER BY m.criado_em ASC`,
      sql`SELECT id,numero_atendimento,descricao_servico,valor,agendado_para,endereco,bairro,cidade,referencia,status_orcamento,status_pag_cliente,status_execucao_montador,concluido_montador_em,aceito_cliente_em,criado_em,atualizado_em FROM orcamentos WHERE atendimento_id=${conversation.id} LIMIT 1`,
      sql`SELECT tipo_evento,criado_em FROM eventos_atendimento WHERE atendimento_id=${conversation.id} AND tipo_evento IN ('ORCAMENTO_GERADO','ORCAMENTO_ACEITO_CLIENTE','MONTADOR_ATRIBUIDO','MONTADOR_SERVICO_ACEITO','MONTADOR_A_CAMINHO','MONTADOR_CHEGOU','SERVICO_FINALIZADO_MONTADOR','ATENDIMENTO_FINALIZADO','ATENDIMENTO_CANCELADO') ORDER BY criado_em ASC`
    ]);
    const quote=quotes[0]||null,eventTime=type=>events.find(event=>event.tipo_evento===type)?.criado_em||null;
    const assigned=eventTime('MONTADOR_ATRIBUIDO'),accepted=eventTime('MONTADOR_SERVICO_ACEITO');
    const onTheWay=eventTime('MONTADOR_A_CAMINHO'),arrived=eventTime('MONTADOR_CHEGOU'),serviceFinished=eventTime('SERVICO_FINALIZADO_MONTADOR')||quote?.concluido_montador_em||(conversation.status==='SERVICO_FINALIZADO'?conversation.atualizado_em:null),attendanceFinished=eventTime('ATENDIMENTO_FINALIZADO')||(conversation.status==='ATENDIMENTO_FINALIZADO'?conversation.encerrado_em||conversation.atualizado_em:null),cancelled=eventTime('ATENDIMENTO_CANCELADO')||(conversation.status==='CANCELADO'?conversation.atualizado_em:null);
    const professionalName=conversation.montador_nome_completo||conversation.montador_nome||'Profissional confirmado';
    const professionalContact=displayPhone(conversation.montador_contato);
    const acceptedDescription=professionalContact?`${professionalName} · ${professionalContact}`:professionalName;
    const tracking=[
      {key:'received',label:'Atendimento recebido',description:'Seu atendimento está registrado na JLL Montagens.',state:'complete',occurredAt:conversation.criado_em},
      {key:'scheduled',label:'Orçamento e agendamento',description:quote?.aceito_cliente_em?'Orçamento aceito pelo cliente.':quote?'Orçamento preparado; aguardando o aceite do cliente.':'Aguardando a preparação do orçamento.',state:quote?.aceito_cliente_em?'complete':quote?'current':'pending',occurredAt:quote?.aceito_cliente_em||quote?.criado_em||null},
      {key:'assigned',label:accepted?'Profissional para o atendimento':'Profissional definido',description:accepted?acceptedDescription:assigned?'Aguardando a confirmação do profissional.':'Aguardando a definição do profissional.',state:accepted?'complete':assigned||quote?'current':'pending',occurredAt:accepted||assigned},
      {key:'on_the_way',label:'A caminho',description:onTheWay?'O profissional informou que está se dirigindo ao endereço.':'O acompanhamento do trajeto aparecerá aqui quando o deslocamento começar.',state:onTheWay?'complete':accepted?'current':'pending',occurredAt:onTheWay},
      {key:'arrived',label:'Chegou ao local',description:arrived?'Chegada ao endereço confirmada.':'Aguardando chegada ao endereço.',state:arrived?'complete':onTheWay?'current':'pending',occurredAt:arrived},
      {key:'service_finished',label:'Serviço concluído',description:serviceFinished?'O montador concluiu o serviço. O atendimento continua aberto para pagamento e suporte.':'Aguardando a conclusão do serviço.',state:serviceFinished?'complete':arrived?'current':'pending',occurredAt:serviceFinished},
      cancelled
        ?{key:'cancelled',label:'Atendimento cancelado',description:'Este atendimento foi encerrado.',state:'complete',occurredAt:cancelled}
        :{key:'attendance_finished',label:'Atendimento finalizado',description:conversation.encerrado_inatividade_em?'O atendimento foi encerrado por falta de resposta.':attendanceFinished?'A equipe JLL encerrou o atendimento.':'A equipe continuará disponível até concluir pagamento e suporte.',state:attendanceFinished?'complete':serviceFinished?'current':'pending',occurredAt:attendanceFinished}
    ];
    let currentStatus='Atendimento em andamento';
    if(cancelled)currentStatus='Atendimento cancelado';
    else if(conversation.encerrado_inatividade_em)currentStatus='Encerrado por inatividade';
    else if(attendanceFinished)currentStatus='Atendimento finalizado';
    else if(serviceFinished)currentStatus='Serviço concluído · atendimento aberto';
    else if(arrived)currentStatus='Profissional no local';
    else if(onTheWay)currentStatus='Profissional a caminho';
    else if(accepted)currentStatus='Profissional confirmado';
    else if(assigned)currentStatus='Aguardando confirmação do profissional';
    else if(quote?.aceito_cliente_em)currentStatus='Orçamento aceito';
    else if(quote)currentStatus='Aguardando aceite do orçamento';
    return res.status(200).json({conversation:{...publicConversation(conversation),canInteract:!['ATENDIMENTO_FINALIZADO','CANCELADO'].includes(conversation.status)},messages,quote,tracking,currentStatus,trackingLive:Boolean(onTheWay&&!arrived&&!serviceFinished&&!cancelled)});
  }catch(error){
    console.error('Tracking load failed',error);
    return res.status(500).json({error:'Não foi possível carregar o acompanhamento.'});
  }
};
