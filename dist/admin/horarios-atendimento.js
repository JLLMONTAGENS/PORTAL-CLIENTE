(() => {
  const endpoint = '/api/admin/horarios-atendimento';
  const form = document.querySelector('#attendance-hours-form');
  const dialog = document.querySelector('#attendance-reminders-dialog');
  const days = ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'];
  const stages = ['Primeiro lembrete', 'Segundo lembrete', 'Último lembrete', 'Aviso de encerramento'];
  const headers = { 'Content-Type': 'application/json' };

  async function api(query = '', options = {}) {
    const response = await fetch(endpoint + query, { cache: 'no-store', ...options });
    if (response.status === 401) location.href = '/admin/';
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Não foi possível concluir.');
    return data;
  }

  if (form) {
    const message = document.querySelector('#attendance-hours-message');
    const daysBox = document.querySelector('#attendance-hours-days');
    for (const [index, label] of days.entries()) {
      const day = index + 1;
      daysBox.insertAdjacentHTML('beforeend', `<div class="attendance-day">
        <label><input type="checkbox" name="open-${day}"> ${label}</label>
        <label>Abre às<input type="time" name="start-${day}" aria-label="Abertura de ${label}"></label>
        <label>Fecha às<input type="time" name="end-${day}" aria-label="Fechamento de ${label}"></label>
      </div>`);
    }

    function toggleDay(day) {
      const active = form.elements[`open-${day}`].checked;
      for (const field of [`start-${day}`, `end-${day}`]) {
        form.elements[field].disabled = !active;
        form.elements[field].required = active;
      }
    }

    function absenceStatus(config) {
      if (!config.respostaInstalada) return 'A resposta automática aguarda a instalação da migração no banco usado pelo portal.';
      if (!config.respostaAtiva) return 'A resposta automática está desativada.';
      const horario = `${config.horarioBrasilia}, horário de Brasília`;
      if (config.dentroDoExpediente) return `Expediente aberto (${horario}). A resposta automática será enviada fora do expediente.`;
      return `Fora do expediente (${horario}). O chat mostra o aviso ao abrir um atendimento novo ou na primeira mensagem de um atendimento já aberto nesse período.`;
    }

    form.addEventListener('change', event => {
      if (event.target.name.startsWith('open-')) toggleDay(event.target.name.slice(5));
    });
    api().then(({ configuracao, agendadorConfigurado }) => {
      form.elements.respostaAtiva.checked = configuracao.respostaAtiva;
      form.elements.inatividadeAtiva.checked = configuracao.inatividadeAtiva;
      form.elements.mensagem.value = configuracao.mensagem;
      form.elements.feriados.value = configuracao.feriados.map(date => date.split('-').reverse().join('/')).join('\n');
      for (const [index] of days.entries()) {
        const day = index + 1;
        const range = configuracao.horarios[day];
        form.elements[`open-${day}`].checked = Boolean(range);
        form.elements[`start-${day}`].value = range?.[0] || '08:00';
        form.elements[`end-${day}`].value = range?.[1] || '20:00';
        toggleDay(day);
      }
      if (!agendadorConfigurado) document.querySelector('#attendance-scheduler-tip').hidden = false;
      form.hidden = false;
      message.textContent = absenceStatus(configuracao);
    }).catch(error => { message.textContent = error.message; });

    form.addEventListener('submit', async event => {
      event.preventDefault();
      const horarios = {};
      for (const [index] of days.entries()) {
        const day = index + 1;
        if (form.elements[`open-${day}`].checked) {
          horarios[day] = [form.elements[`start-${day}`].value, form.elements[`end-${day}`].value];
        }
      }
      const feriados = form.elements.feriados.value.split(/\r?\n/).map(date => date.trim()).filter(Boolean)
        .map(date => date.split('/').reverse().join('-'));
      const settings = {
        horarios, feriados, mensagem: form.elements.mensagem.value,
        respostaAtiva: form.elements.respostaAtiva.checked, inatividadeAtiva: form.elements.inatividadeAtiva.checked
      };
      const save = form.querySelector('button[type=submit]');
      save.disabled = true;
      message.textContent = 'Salvando…';
      try {
        const { configuracao } = await api('', { method: 'PUT', headers, body: JSON.stringify(settings) });
        message.textContent = `Horários e preferências salvos. ${absenceStatus(configuracao)}`;
      } catch (error) {
        message.textContent = error.message;
      } finally {
        save.disabled = false;
      }
    });
  }

  if (dialog) {
    const list = dialog.querySelector('#attendance-reminders-list');
    const status = dialog.querySelector('#attendance-reminders-status');
    const refresh = dialog.querySelector('#attendance-reminders-refresh');
    const dateFormat = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo'
    });
    function card(aviso) {
      const { id, mensagem_id, etapa } = aviso;
      const values = { atendimentoId: id, mensagemId: mensagem_id, etapa };
      const article = document.createElement('article');
      article.className = 'attendance-reminder';
      article.innerHTML = '<div><strong></strong><small></small></div><div class="attendance-reminder-actions"><a target="_blank" rel="noopener">Abrir WhatsApp</a><button type="button" disabled>Registrar envio</button></div>';
      article.querySelector('strong').textContent = `#${aviso.numero_atendimento} · ${aviso.nome_cliente}`;
      article.querySelector('small').textContent = `${stages[etapa - 1]} · Última resposta da equipe em ${dateFormat.format(new Date(aviso.desde))}`;
      const open = article.querySelector('a');
      const register = article.querySelector('button');
      open.href = `${endpoint}?${new URLSearchParams({ acao: 'abrir-whatsapp', ...values })}`;
      open.addEventListener('click', () => { register.disabled = false; });
      register.addEventListener('click', async () => {
        register.disabled = true;
        try {
          await api('?acao=avisos', { method: 'POST', headers, body: JSON.stringify(values) });
          article.remove();
          status.textContent = list.childElementCount ? 'Envio registrado.' : 'Envio registrado. Nenhum aviso pendente.';
        } catch (error) {
          status.textContent = error.message;
          register.disabled = false;
        }
      });
      return article;
    }

    async function load() {
      refresh.disabled = true;
      list.replaceChildren();
      status.textContent = 'Consultando avisos…';
      try {
        const { avisos } = await api('?acao=avisos');
        status.textContent = avisos.length ? '' : 'Nenhum aviso pendente.';
        list.replaceChildren(...avisos.map(card));
      } catch (error) {
        status.textContent = error.message;
      } finally {
        refresh.disabled = false;
      }
    }

    document.querySelector('#attendance-reminders-open').addEventListener('click', () => {
      dialog.showModal();
      load();
    });
    refresh.addEventListener('click', load);
  }
})();
