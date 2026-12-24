// A single guest question, even for a signed-in reader. No account or chat history.
(() => {
    const form = document.getElementById('guide-try');
    if (!form) return;
    const trialLimit = form.dataset.trialLimit;
    const copy = {
        en: {
            trial: `Try up to ${trialLimit} prompts per IP per hour. Each starts a new chat.`,
            title: 'Try it here', hint: 'Ask a question…', send: 'Send', clear: 'Clear',
            plans: 'See plans', note: 'Free guest model. Uncensored versions require a paid plan.',
            waiting: 'Waiting for a reply…', limit: 'Guest limit reached. Try again later.',
            error: 'No reply. Please try again.',
        },
        es: {
            trial: `Hasta ${trialLimit} preguntas por IP y hora. Cada una inicia un chat nuevo.`,
            title: 'Pruébalo aquí', hint: 'Escribe tu pregunta…', send: 'Enviar', clear: 'Borrar',
            plans: 'Ver planes', note: 'Modelo gratuito para invitados. Las versiones sin censura requieren un plan de pago.',
            waiting: 'Esperando respuesta…', limit: 'Has alcanzado el límite de invitado. Vuelve más tarde.',
            error: 'No hubo respuesta. Vuelve a intentarlo.',
        },
        pt: {
            trial: `Até ${trialLimit} perguntas por IP por hora. Cada uma inicia uma nova conversa.`,
            title: 'Teste aqui', hint: 'Digite sua pergunta…', send: 'Enviar', clear: 'Limpar',
            plans: 'Ver planos', note: 'Modelo gratuito para visitantes. As versões sem censura exigem um plano pago.',
            waiting: 'Aguardando resposta…', limit: 'Você atingiu o limite de visitante. Tente mais tarde.',
            error: 'Sem resposta. Tente novamente.',
        },
        fr: {
            trial: `Jusqu’à ${trialLimit} questions par IP et par heure. Chaque question ouvre une nouvelle conversation.`,
            title: 'Essayez ici', hint: 'Posez votre question…', send: 'Envoyer', clear: 'Effacer',
            plans: 'Voir les offres', note: 'Modèle gratuit en mode invité. Les versions sans censure nécessitent un abonnement payant.',
            waiting: 'En attente de la réponse…', limit: 'Limite du mode invité atteinte. Réessayez plus tard.',
            error: 'Pas de réponse. Veuillez réessayer.',
        },
        it: {
            trial: `Puoi fare fino a ${trialLimit} domande all’ora per indirizzo IP. Ogni domanda apre una nuova chat.`,
            title: 'Scrivi qui la tua domanda', hint: 'La tua domanda…', send: 'Invia', clear: 'Cancella',
            plans: 'Vedi i piani', note: 'Gratis',
            waiting: 'Attendi la risposta…', limit: 'Hai esaurito le domande a disposizione. Riprova più tardi.',
            error: 'Non è arrivata una risposta. Riprova.',
        },
        de: {
            trial: `Bis zu ${trialLimit} Fragen pro IP und Stunde. Jede Frage startet einen neuen Chat.`,
            title: 'Hier ausprobieren', hint: 'Ihre Frage…', send: 'Senden', clear: 'Löschen',
            plans: 'Tarife ansehen', note: 'Kostenloses Gastmodell. Die unzensierten Versionen brauchen einen bezahlten Tarif.',
            waiting: 'Warte auf Antwort…', limit: 'Gastlimit erreicht. Bitte später erneut versuchen.',
            error: 'Keine Antwort. Bitte erneut versuchen.',
        },
        'zh-CN': {
            title: '在这里试一试', hint: '输入你的问题…', send: '发送', clear: '清空',
            plans: '查看套餐', note: '访客可免费试用普通版。低拒答版本需要付费订阅。',
            waiting: '正在等待回答…', limit: '访客使用次数已达上限，请稍后再试。',
            error: '暂时没有回复，请重试。',
        },
    };
    const t = copy[document.documentElement.lang] || copy.en;
    const input = form.querySelector('textarea');
    const send = form.querySelector('[type=submit]');
    const clear = form.querySelector('[type=reset]');
    const answer = form.querySelector('[role=status]');
    const label = form.querySelector('label');
    const note = form.querySelector('small span');
    const link = form.querySelector('small a');
    if (!label.textContent) label.textContent = t.title;
    if (!note.textContent) note.textContent = trialLimit ? t.trial : t.note;
    if (!link.textContent) link.textContent = t.plans;
    if (!input.placeholder) input.placeholder = t.hint;
    if (!send.textContent) send.textContent = t.send;
    if (!clear.textContent) clear.textContent = t.clear;
    let pending;
    function update() {
        input.readOnly = !!pending;
        send.disabled = !!pending || !input.value.trim();
        clear.hidden = !input.value && !answer.textContent;
    }
    form.addEventListener('reset', () => {
        pending?.abort();
        pending = null;
        answer.textContent = '';
        input.value = '';
        update();
        input.focus();
    });
    input.addEventListener('input', update);
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            form.requestSubmit();
        }
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const content = input.value.trim();
        if (pending || !content) return;
        const request = new AbortController();
        pending = request;
        answer.textContent = t.waiting;
        update();
        const timeout = setTimeout(() => request.abort(), 60000);
        try {
            const response = await fetch(trialLimit ? '/anon/guide-trial' : '/anon/chat/completions', {
                method: 'POST', credentials: 'omit', referrerPolicy: trialLimit ? 'origin' : 'no-referrer',
                headers: { 'Content-Type': 'application/json' }, signal: request.signal,
                body: JSON.stringify(trialLimit ? {prompt: content} : {
                    model: form.dataset.model, messages: [{role: 'user', content}],
                    stream: false, max_tokens: 2048,
                }),
            });
            const data = response.ok ? await response.json() : null;
            const reply = trialLimit ? data?.text : data?.choices?.[0]?.message?.content;
            if (pending !== request) return;
            if (typeof reply === 'string' && reply.trim()) {
                answer.textContent = reply;
                window.ObscurifyFunnel?.step('chat');
            } else {
                answer.textContent = response.status === 429 ? t.limit : t.error;
            }
        } catch {
            if (pending === request) answer.textContent = t.error;
        } finally {
            clearTimeout(timeout);
            if (pending === request) {
                pending = null;
                update();
            }
        }
    });
    update();
    form.hidden = false;
})();
