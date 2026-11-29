# Horários de atendimento e avisos de inatividade

1. No SQL Editor da Neon, selecione a branch de produção e execute `database/migracao-horarios-atendimento.sql`. A migração é transacional e pode ser reaplicada.
   Em seguida, execute `database/migracao-ausencia-na-abertura.sql` para usar a mensagem de ausência já na abertura do chat.
2. Publique o código da `main`. Na Central, abra **Configurações → Horários de atendimento** e ajuste o expediente, os feriados e a mensagem. Os dois recursos começam desativados.
   Para testar a ausência, marque **Ativar resposta automática fora do horário**, salve e confira se a Central indica que o expediente está fechado. Abra um atendimento novo e confira a saudação antes de digitar. Em atendimentos já abertos, o aviso sai na primeira mensagem do cliente de cada período de ausência. A resposta no chat funciona independentemente do agendador.
3. Para usar o encerramento automático, cadastre um valor aleatório longo em `ATENDIMENTO_CRON_SECRET` no ambiente Production da Vercel e faça um novo deploy. Configure um agendador externo para chamar a URL abaixo a cada cinco minutos com o mesmo segredo no cabeçalho. Em caso de sucesso, a resposta é JSON com o número de atendimentos encerrados.

   ```http
   POST https://www.jllmontagens.com.br/api/admin/horarios-atendimento?acao=processar
   Authorization: Bearer <ATENDIMENTO_CRON_SECRET>
   ```

4. Ative o acompanhamento por inatividade em **Horários de atendimento**. A contagem começa nas mensagens públicas enviadas por atendentes a partir da ativação. A fila **Avisos de inatividade**, no topo de **Atendimentos**, mostra o aviso mais recente de cada conversa e o registro de encerramento. Abra o WhatsApp, envie a mensagem e depois clique em **Registrar envio**.

O agendador encerra somente conversas pendentes sem orçamento ativo, atribuição ou pagamento registrado, após 24 horas sem resposta do cliente. O histórico permanece disponível. A fila deixa de exibir lembretes quando o cliente responde e o sistema só prepara a mensagem para envio manual.
