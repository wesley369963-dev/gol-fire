const FSIGN_PADRAO = 'SW9D1eZo';
const BASES_FEED = [
  'https://global.flashscore.ninja/2/x/feed/',
  'https://2.flashscore.ninja/2/x/feed/',
  'https://d.flashscore.com/x/feed/',
];
const MAX_SUBREQUISICOES = 40; // plano gratuito permite 50/execução
const MAX_STATS_POR_EXECUCAO = 24;
const MAX_HISTORICO_POR_EXECUCAO = 8;
const AMOSTRA_MINIMA = 5; // jogos mínimos em cada corte p/ calcular 🎯
const CHAVE_ESTADO = 'estado';
const SEED_URL = 'https://muse.ai/files/1470777082790906/1552403601284577/9aahdnnp67dll8c2ku9rwygv/seed.json';
export default {
  async scheduled(evento, env, ctx) {
    ctx.waitUntil(executarChecagem(env).catch((e) => console.log('erro na checagem', e)));
  },
  async fetch(requisicao, env) {
    const url = new URL(requisicao.url);
    if (env.CHAVE_TESTE && url.searchParams.get('chave') !== env.CHAVE_TESTE) {
      return texto('Não autorizado.', 401);
    }
    try {
      if (url.pathname === '/teste') return await rotaTeste(env);
      if (url.pathname === '/status') return await rotaStatus(env);
      if (url.pathname === '/rodar') {
        const resumo = await executarChecagem(env);
        return json(resumo);
      }
      return texto(
        'Gol fire — checador de alertas 🎯/🔥\n' +
        'Rotas: /teste (manda notificação de teste), ' +
        '/status (última checagem e contagens), ' +
        '/rodar (força uma checagem agora).'
      );
    } catch (e) {
      return texto('Erro: ' + (e && e.message ? e.message : String(e)), 500);
    }
  },
};
function texto(corpo, status = 200) {
  return new Response(corpo, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
function json(objeto) {
  return new Response(JSON.stringify(objeto, null, 2), {
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
async function carregarEstado(env) {
  let salvo = null;
  if (env.ESTADO) {
    try { salvo = await env.ESTADO.get(CHAVE_ESTADO, 'json'); } catch (e) { /* segue com seed */ }
  }
  let estado = salvo && Array.isArray(salvo.registros) ? salvo : null;
  if (!estado) { try { const r = await fetch(SEED_URL); if (r.ok) estado = await r.json(); } catch (e) {} }
  if (!estado || !Array.isArray(estado.registros)) estado = { registros: [] };
  estado.registros = estado.registros || [];
  estado.ultimosPlacares = estado.ultimosPlacares || {};
  estado.oscilacaoPendente = estado.oscilacaoPendente || [];
  estado.cachePreJogo = estado.cachePreJogo || {};
  estado.falhasSeguidas = estado.falhasSeguidas || 0;
  estado.ultimoAvisoFalha = estado.ultimoAvisoFalha || 0;
  estado.chatId = estado.chatId || null;
  estado.baseFeedOk = estado.baseFeedOk || null;
  return estado;
}
async function salvarEstado(env, estado) {
  if (!env.ESTADO) return; // sem binding KV não persiste (ver README)
  await env.ESTADO.put(CHAVE_ESTADO, JSON.stringify(estado));
}
function agoraISO() {
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return d.toISOString().replace('Z', '-03:00').replace(/\.\d{3}/, '');
}
async function telegram(env, metodo, corpo) {
  const resposta = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${metodo}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(corpo || {}),
  });
  const dados = await resposta.json().catch(() => null);
  if (!dados || !dados.ok) {
    throw new Error('Telegram ' + metodo + ' falhou: ' + JSON.stringify(dados));
  }
  return dados.result;
}
async function garantirChatId(env, estado, contador) {
  if (estado.chatId || !env.TELEGRAM_BOT_TOKEN) return estado.chatId;
  contador.n++;
  const updates = await telegram(env, 'getUpdates', {});
  let achado = null;
  for (const u of updates || []) {
    const msg = u.message || u.edited_message;
    if (msg && msg.chat && msg.chat.type === 'private') achado = msg.chat.id;
  }
  if (achado) estado.chatId = achado;
  return estado.chatId;
}
async function enviarTelegram(env, estado, mensagem, contador) {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  await garantirChatId(env, estado, contador);
  if (!estado.chatId) return false;
  contador.n++;
  await telegram(env, 'sendMessage', {
    chat_id: estado.chatId,
    text: mensagem,
    disable_web_page_preview: true,
  });
  return true;
}
function parseFeed(textoFeed) {
  const blocos = [];
  for (const parte of String(textoFeed).split('~')) {
    if (!parte) continue;
    const bloco = {};
    for (const campo of parte.split('¬')) {
      const i = campo.indexOf('÷');
      if (i <= 0) continue;
      bloco[campo.slice(0, i)] = campo.slice(i + 1);
    }
    if (Object.keys(bloco).length) blocos.push(bloco);
  }
  return blocos;
}
async function buscarFeed(env, estado, nomeFeed, contador) {
  const bases = estado.baseFeedOk
    ? [estado.baseFeedOk, ...BASES_FEED.filter((b) => b !== estado.baseFeedOk)]
    : BASES_FEED;
  let ultimoErro = null;
  for (const base of bases) {
    if (contador.n >= MAX_SUBREQUISICOES) break;
    contador.n++;
    try {
      const resposta = await fetch(base + nomeFeed, {
        headers: {
          'x-fsign': env.FSIGN || FSIGN_PADRAO,
          'Referer': 'https://www.flashscore.com/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        },
      });
      if (!resposta.ok) { ultimoErro = new Error('HTTP ' + resposta.status); continue; }
      const corpo = await resposta.text();
      if (!corpo || corpo.length < 10) { ultimoErro = new Error('resposta vazia'); continue; }
      estado.baseFeedOk = base;
      return corpo;
    } catch (e) {
      ultimoErro = e;
    }
  }
  throw ultimoErro || new Error('feed indisponível: ' + nomeFeed);
}
function inteiro(valor) {
  if (valor === undefined || valor === null || valor === '') return null;
  const n = parseInt(String(valor), 10);
  return Number.isNaN(n) ? null : n;
}
async function listarJogos(env, estado, contador) {
  const jogosPorId = new Map();
  let algumSucesso = false;
  for (const dia of [0, -1]) {
    try {
      const corpo = await buscarFeed(env, estado, `f_1_${dia}_-3_en_1`, contador);
      algumSucesso = true;
      let competicao = '';
      for (const bloco of parseFeed(corpo)) {
        if (bloco.ZA) competicao = bloco.ZA;
        if (!bloco.AA) continue;
        const status = inteiro(bloco.AB);
        const minutoBruto = bloco.BA ? inteiro(bloco.BA) : null;
        jogosPorId.set(bloco.AA, {
          eventId: bloco.AA,
          competicao: competicao || bloco.AC || '',
          casa: bloco.AE || '',
          visitante: bloco.AF || '',
          golsCasa: inteiro(bloco.AG) ?? 0,
          golsVisitante: inteiro(bloco.AH) ?? 0,
          status, // 1 não começou, 2 ao vivo, 3 encerrado
          minuto: minutoBruto,
          periodo: bloco.BC || '',
          inicio: inteiro(bloco.AD),
        });
      }
    } catch (e) {
      console.log('falha no feed do dia', dia, e && e.message);
    }
  }
  if (!algumSucesso) throw new Error('não consegui ler a lista de jogos do Flashscore');
  return [...jogosPorId.values()];
}
async function buscarChutesNoGol(env, estado, eventId, contador) {
  const corpo = await buscarFeed(env, estado, `df_st_1_${eventId}`, contador);
  let periodoAtual = '';
  let doJogoTodo = null;
  let primeiroAchado = null;
  for (const bloco of parseFeed(corpo)) {
    if (bloco.SE) { periodoAtual = bloco.SE; continue; }
    if (!bloco.SG) continue;
    const nome = bloco.SG.toLowerCase();
    if (nome !== 'shots on target' && nome !== 'shots on goal' && nome !== 'chutes a gol') continue;
    const valores = { casa: inteiro(bloco.SH), visitante: inteiro(bloco.SI) };
    if (valores.casa === null || valores.visitante === null) continue;
    if (!primeiroAchado) primeiroAchado = valores;
    if (/match|jogo/i.test(periodoAtual)) doJogoTodo = valores;
  }
  return doJogoTodo || primeiroAchado;
}
function normalizarNome(nome) {
  return String(nome || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\s+w$/, '').replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function mesmoTime(a, b) {
  const na = normalizarNome(a);
  const nb = normalizarNome(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}
async function buscarGolsEsperados(env, estado, jogo, contador) {
  const corpo = await buscarFeed(env, estado, `df_hh_1_${jogo.eventId}`, contador);
  const encerrados = [];
  let competicao = '';
  for (const bloco of parseFeed(corpo)) {
    if (bloco.ZA) competicao = bloco.ZA;
    if (!bloco.AA || bloco.AA === jogo.eventId) continue;
    const gc = inteiro(bloco.AG);
    const gv = inteiro(bloco.AH);
    if (gc === null || gv === null) continue;
    if (inteiro(bloco.AB) !== 3 && gc + gv === 0 && !bloco.AG) continue;
    encerrados.push({
      competicao: competicao || bloco.ZA || '',
      casa: bloco.AE || '',
      visitante: bloco.AF || '',
      golsCasa: gc,
      golsVisitante: gv,
      inicio: inteiro(bloco.AD) || 0,
    });
  }
  encerrados.sort((a, b) => b.inicio - a.inicio); // mais recentes primeiro
  const nucleoCompeticao = normalizarNome(jogo.competicao.split(':').pop());
  const mesmaCompeticao = encerrados.filter(
    (j) => nucleoCompeticao && normalizarNome(j.competicao).includes(nucleoCompeticao)
  );
  const base = mesmaCompeticao.length >= AMOSTRA_MINIMA ? mesmaCompeticao : encerrados;
  const amostraCasa = base
    .filter((j) => mesmoTime(j.casa, jogo.casa))
    .slice(0, 10)
    .map((j) => ({ marcados: j.golsCasa, sofridos: j.golsVisitante }));
  const amostraVisitante = base
    .filter((j) => mesmoTime(j.visitante, jogo.visitante))
    .slice(0, 10)
    .map((j) => ({ marcados: j.golsVisitante, sofridos: j.golsCasa }));
  if (amostraCasa.length < AMOSTRA_MINIMA || amostraVisitante.length < AMOSTRA_MINIMA) {
    return null;
  }
  const media = (lista, campo) => lista.reduce((s, j) => s + j[campo], 0) / lista.length;
  const limitar = (v) => Math.min(4.5, Math.max(0.05, v));
  const lambdaCasa = limitar((media(amostraCasa, 'marcados') + media(amostraVisitante, 'sofridos')) / 2);
  const lambdaVisitante = limitar((media(amostraVisitante, 'marcados') + media(amostraCasa, 'sofridos')) / 2);
  return { lambdaTotal: lambdaCasa + lambdaVisitante };
}
function chanceOutroGol(lambdaTotal, minuto) {
  const restante = Math.max(0, 90 - minuto) / 90;
  return (1 - Math.exp(-lambdaTotal * restante)) * 100;
}
function categoriaDoJogo(jogo) {
  const texto = `${jogo.competicao} ${jogo.casa} ${jogo.visitante}`;
  if (/\bwomen\b|\bfeminino\b|\bfeminina\b/i.test(texto) || /\sW$/.test(jogo.casa) || /\sW$/.test(jogo.visitante)) {
    return 'feminino';
  }
  if (/\bu-?(15|16|17|18|19|20|21|23)\b|\byouth\b|\bjunior\b|primavera/i.test(texto)) {
    return 'junior';
  }
  return 'masculino adulto';
}
function ehPrimeiroTempo(jogo) {
  if (jogo.minuto !== null) return jogo.minuto <= 48; // inclui acréscimos/intervalo
  return /1st|first|halftime|half time|intervalo/i.test(jogo.periodo || '');
}
async function executarChecagem(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  const resumo = { novosPressao: 0, novosProbabilidade: 0, avisosEnviados: 0, jogosAoVivo: 0 };
  const agora = Date.now();
  let jogos;
  try {
    jogos = await listarJogos(env, estado, contador);
    estado.falhasSeguidas = 0;
  } catch (e) {
    estado.falhasSeguidas = (estado.falhasSeguidas || 0) + 1;
    if (estado.falhasSeguidas >= 5 && agora - (estado.ultimoAvisoFalha || 0) > 6 * 60 * 60 * 1000) {
      try {
        const enviou = await enviarTelegram(
          env, estado,
          '⚠️ O checador de alertas está sem conseguir ler os jogos ao vivo do Flashscore ' +
          `(${estado.falhasSeguidas} checagens seguidas falharam). Os alertas 🎯 podem estar parados.`,
          contador
        );
        if (enviou) estado.ultimoAvisoFalha = agora;
      } catch (erroTelegram) { /* tenta de novo na próxima */ }
    }
    estado.ultimaVerificacao = agoraISO();
    await salvarEstado(env, estado);
    resumo.erro = String(e && e.message ? e.message : e);
    resumo.falhasSeguidas = estado.falhasSeguidas;
    return resumo;
  }
  const porId = new Map(jogos.map((j) => [j.eventId, j]));
  const jaRegistrado = new Set(estado.registros.map((r) => `${r.eventId}:${r.criterio}`));
  const aoVivo = jogos.filter((j) => j.status === 2);
  resumo.jogosAoVivo = aoVivo.length;
  const segurados = new Set();
  const novosPlacares = {};
  for (const jogo of jogos) {
    if (jogo.status !== 2 && jogo.status !== 3) continue;
    const atual = `${jogo.golsCasa}-${jogo.golsVisitante}`;
    const anterior = estado.ultimosPlacares[jogo.eventId];
    if (jogo.status === 2 && atual === '0-0') {
      if (anterior && anterior !== '0-0') {
        if (!estado.oscilacaoPendente.includes(jogo.eventId)) {
          estado.oscilacaoPendente.push(jogo.eventId);
        }
        segurados.add(jogo.eventId);
      } else if (estado.oscilacaoPendente.includes(jogo.eventId)) {
        if (anterior === '0-0') {
          estado.oscilacaoPendente = estado.oscilacaoPendente.filter((id) => id !== jogo.eventId);
        } else {
          segurados.add(jogo.eventId);
        }
      }
    }
    if (atual !== '0-0') {
      estado.oscilacaoPendente = estado.oscilacaoPendente.filter((id) => id !== jogo.eventId);
    }
    novosPlacares[jogo.eventId] = atual;
  }
  for (const r of estado.registros) {
    if (r.resultado === 'pendente' && !(r.eventId in novosPlacares) && estado.ultimosPlacares[r.eventId]) {
      novosPlacares[r.eventId] = estado.ultimosPlacares[r.eventId];
    }
  }
  estado.ultimosPlacares = novosPlacares;
  for (const r of estado.registros) {
    if (r.resultado !== 'pendente') continue;
    const jogo = porId.get(r.eventId);
    if (jogo) {
      const placar = `${jogo.golsCasa}-${jogo.golsVisitante}`;
      if (placar !== '0-0') {
        r.resultado = 'acerto';
        r.placarAtual = placar;
      } else if (jogo.status === 3) {
        r.resultado = 'erro';
        r.placarAtual = '0-0';
      }
    } else if (agora - Date.parse(r.data) > 150 * 60 * 1000) {
      r.resultado = 'encerrado — verificar placar final';
    }
  }
  const candidatos = aoVivo.filter((jogo) => {
    if (jogo.golsCasa !== 0 || jogo.golsVisitante !== 0) return false;
    if (segurados.has(jogo.eventId)) return false;
    const faltaPressao = !jaRegistrado.has(`${jogo.eventId}:pressao`) && ehPrimeiroTempo(jogo);
    const faltaProbabilidade =
      !jaRegistrado.has(`${jogo.eventId}:probabilidade`) &&
      jogo.minuto !== null && jogo.minuto >= 10 && jogo.minuto <= 65;
    return faltaPressao || faltaProbabilidade;
  });
  let statsBuscadas = 0;
  let historicosBuscados = 0;
  for (const jogo of candidatos) {
    if (contador.n >= MAX_SUBREQUISICOES) break;
    let chutes = null;
    if (statsBuscadas < MAX_STATS_POR_EXECUCAO) {
      statsBuscadas++;
      try {
        chutes = await buscarChutesNoGol(env, estado, jogo.eventId, contador);
      } catch (e) {
        chutes = null; // sem estatísticas: jogo não entra no 🔥
      }
    }
    if (
      chutes &&
      !jaRegistrado.has(`${jogo.eventId}:pressao`) &&
      ehPrimeiroTempo(jogo) &&
      chutes.casa + chutes.visitante >= 4
    ) {
      const nivel = jogo.minuto !== null && jogo.minuto <= 30 ? 2 : 1;
      estado.registros.push({
        casa: jogo.casa,
        categoria: categoriaDoJogo(jogo),
        competicao: jogo.competicao,
        criterio: 'pressao',
        data: agoraISO(),
        eventId: jogo.eventId,
        minuto: jogo.minuto,
        nivel,
        resultado: 'pendente',
        sotAway: chutes.visitante,
        sotHome: chutes.casa,
        visitante: jogo.visitante,
      });
      jaRegistrado.add(`${jogo.eventId}:pressao`);
      resumo.novosPressao++;
    }
    if (
      !jaRegistrado.has(`${jogo.eventId}:probabilidade`) &&
      jogo.minuto !== null && jogo.minuto >= 10 && jogo.minuto <= 65
    ) {
      let cache = estado.cachePreJogo[jogo.eventId];
      const cacheVelho = !cache || (!cache.ok && agora - cache.ts > 30 * 60 * 1000);
      if (cacheVelho && historicosBuscados < MAX_HISTORICO_POR_EXECUCAO && contador.n < MAX_SUBREQUISICOES) {
        historicosBuscados++;
        try {
          const esperado = await buscarGolsEsperados(env, estado, jogo, contador);
          cache = esperado
            ? { ok: true, lambdaTotal: esperado.lambdaTotal, ts: agora }
            : { ok: false, ts: agora };
        } catch (e) {
          cache = { ok: false, ts: agora };
        }
        estado.cachePreJogo[jogo.eventId] = cache;
      }
      if (cache && cache.ok) {
        const chance = chanceOutroGol(cache.lambdaTotal, jogo.minuto);
        if (chance >= 90) {
          const probabilidade = Math.round(chance * 10) / 10;
          estado.registros.push({
            casa: jogo.casa,
            categoria: categoriaDoJogo(jogo),
            competicao: jogo.competicao,
            criterio: 'probabilidade',
            data: agoraISO(),
            eventId: jogo.eventId,
            minuto: jogo.minuto,
            nivel: probabilidade,
            resultado: 'pendente',
            sotAway: chutes ? chutes.visitante : 0,
            sotHome: chutes ? chutes.casa : 0,
            visitante: jogo.visitante,
          });
          jaRegistrado.add(`${jogo.eventId}:probabilidade`);
          resumo.novosProbabilidade++;
          const mensagem =
            '🎯 ALTA CHANCE DE GOL\n' +
            `${jogo.competicao} — ${jogo.casa} x ${jogo.visitante}, 0 a 0 aos ${jogo.minuto}'\n` +
            `Chance de sair gol até o fim: ${probabilidade.toFixed(1).replace('.', ',')}% · ` +
            `Chutes no gol: ${chutes ? chutes.casa : 0} x ${chutes ? chutes.visitante : 0}`;
          try {
            if (await enviarTelegram(env, estado, mensagem, contador)) resumo.avisosEnviados++;
          } catch (e) {
            console.log('falha ao avisar no Telegram', e && e.message);
          }
        }
      }
    }
  }
  for (const id of Object.keys(estado.cachePreJogo)) {
    if (!porId.has(id)) delete estado.cachePreJogo[id];
  }
  estado.ultimaVerificacao = agoraISO();
  await salvarEstado(env, estado); // 1 escrita no KV por execução
  resumo.subrequisicoes = contador.n;
  resumo.totalRegistros = estado.registros.length;
  return resumo;
}
async function rotaTeste(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  if (!env.TELEGRAM_BOT_TOKEN) {
    return texto('Falta o secret TELEGRAM_BOT_TOKEN no Worker (Settings → Variables and Secrets).', 400);
  }
  const enviou = await enviarTelegram(
    env, estado,
    '🎯 ALTA CHANCE DE GOL\n' +
    'TESTE — Time da Casa x Time Visitante, 0 a 0 aos 10\'\n' +
    'Chance de sair gol até o fim: 90,0% · Chutes no gol: 0 x 0\n' +
    '(notificação de teste do checador Gol fire)',
    contador
  );
  await salvarEstado(env, estado); // guarda o chat_id detectado
  return texto(enviou
    ? 'Notificação de teste enviada para o seu Telegram. 🎯'
    : 'Não consegui detectar seu chat. Manda /start para o bot no Telegram e tenta de novo.');
}
async function rotaStatus(env) {
  const estado = await carregarEstado(env);
  const contar = (filtro) => estado.registros.filter(filtro).length;
  const porCriterio = (criterio) => ({
    total: contar((r) => r.criterio === criterio),
    acertos: contar((r) => r.criterio === criterio && r.resultado === 'acerto'),
    erros: contar((r) => r.criterio === criterio && r.resultado === 'erro'),
    pendentes: contar((r) => r.criterio === criterio && r.resultado === 'pendente'),
    encerradosSemConfirmar: contar(
      (r) => r.criterio === criterio && r.resultado === 'encerrado — verificar placar final'
    ),
  });
  return json({
    ultimaVerificacao: estado.ultimaVerificacao || null,
    totalRegistros: estado.registros.length,
    probabilidade: porCriterio('probabilidade'),
    pressao: porCriterio('pressao'),
    pressaoNivel2: {
      total: contar((r) => r.criterio === 'pressao' && r.nivel === 2),
      acertos: contar((r) => r.criterio === 'pressao' && r.nivel === 2 && r.resultado === 'acerto'),
      erros: contar((r) => r.criterio === 'pressao' && r.nivel === 2 && r.resultado === 'erro'),
    },
    porCategoria: {
      'masculino adulto': contar((r) => r.categoria === 'masculino adulto'),
      feminino: contar((r) => r.categoria === 'feminino'),
      junior: contar((r) => r.categoria === 'junior'),
    },
    oscilacaoPendente: estado.oscilacaoPendente,
    falhasSeguidasDaFonte: estado.falhasSeguidas || 0,
    chatDetectado: Boolean(estado.chatId),
    tokenConfigurado: Boolean(env.TELEGRAM_BOT_TOKEN),
    kvConfigurado: Boolean(env.ESTADO),
    baseFeedEmUso: estado.baseFeedOk,
  });
}
