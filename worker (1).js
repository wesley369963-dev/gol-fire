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
const PRELIVE_MAX_HISTORICO_POR_EXECUCAO = 24; // lotes da varredura pré-live
const PRELIVE_LAMBDA_MINIMO = 3.0; // média esperada de gols do jogo
const PRELIVE_CHANCE_MINIMA = 95; // % de sair pelo menos 1 gol no jogo todo
const PRELIVE_MAX_JOGOS = 10;
const PRELIVE_PRAZO_MINUTOS = 40; // envia até 00:40 (ou 40 min após o início da varredura)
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
      if (url.pathname === '/prelive') return await rotaPreLive(env);
      if (url.pathname === '/debug') return await rotaDebug(env);
      return texto(
        'Gol fire — checador de alertas 🎯/🔥\n' +
        'Rotas: /teste (manda notificação de teste), ' +
        '/status (última checagem e contagens), ' +
        '/rodar (força uma checagem agora), ' +
        '/prelive (força um lote da varredura pré-live de hoje), ' +
        '/debug (diagnóstico da leitura ao vivo, sem segredos).'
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
  estado.preLive = estado.preLive || null; // varredura/envio da lista pré-live do dia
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
function derivarMinuto(status, minutoBruto, periodo, inicioEpoch) {
  // O campo BA (minuto) nem sempre vem no feed do dia. Sem minuto, o 🎯
  // nunca entra (exige 10–65) e o 🔥 nunca vira 🔥🔥 (exige <= 30) — foi o
  // que zerou os registros ao vivo. Alternativa: estimar pelo horário de
  // início (AD, epoch em segundos) + período (BC), descontando o intervalo.
  if (minutoBruto !== null && minutoBruto >= 0 && minutoBruto <= 130) {
    return { minuto: minutoBruto, fonte: 'BA' };
  }
  if (status !== 2 || !inicioEpoch) return { minuto: null, fonte: null };
  const decorrido = Math.floor((Date.now() / 1000 - inicioEpoch) / 60);
  if (decorrido < 0 || decorrido > 180) return { minuto: null, fonte: null };
  const p = String(periodo || '').toLowerCase();
  if (/half|intervalo|ht/.test(p) && !/1st|2nd|first|second/.test(p)) {
    return { minuto: 45, fonte: 'estimado-inicio' };
  }
  if (/2nd|second|2º|2o/.test(p)) {
    return { minuto: Math.min(90, Math.max(46, decorrido - 15)), fonte: 'estimado-inicio' };
  }
  if (/1st|first|1º|1o/.test(p) || decorrido <= 55) {
    return { minuto: Math.min(48, Math.max(1, decorrido)), fonte: 'estimado-inicio' };
  }
  // Sem período identificável e já passou de 55 min: provavelmente 2º tempo.
  return { minuto: Math.min(90, Math.max(46, decorrido - 15)), fonte: 'estimado-inicio' };
}
async function listarJogos(env, estado, contador) {
  const jogosPorId = new Map();
  let algumSucesso = false;
  // Ontem primeiro, hoje depois: o feed de hoje vence em caso de duplicidade
  // (antes o de ontem sobrescrevia status/minuto de jogo ao vivo).
  for (const dia of [-1, 0]) {
    try {
      const corpo = await buscarFeed(env, estado, `f_1_${dia}_-3_en_1`, contador);
      algumSucesso = true;
      let competicao = '';
      for (const bloco of parseFeed(corpo)) {
        if (bloco.ZA) competicao = bloco.ZA;
        if (!bloco.AA) continue;
        const status = inteiro(bloco.AB);
        const minutoBruto = bloco.BA ? inteiro(bloco.BA) : null;
        const inicio = inteiro(bloco.AD);
        const { minuto, fonte } = derivarMinuto(status, minutoBruto, bloco.BC || '', inicio);
        jogosPorId.set(bloco.AA, {
          eventId: bloco.AA,
          competicao: competicao || bloco.AC || '',
          casa: bloco.AE || '',
          visitante: bloco.AF || '',
          golsCasa: inteiro(bloco.AG) ?? 0,
          golsVisitante: inteiro(bloco.AH) ?? 0,
          status, // 1 não começou, 2 ao vivo, 3 encerrado
          minuto,
          minutoFonte: fonte,
          periodo: bloco.BC || '',
          inicio,
          diaFeed: dia, // 0 = jogos de hoje, -1 = ontem
          // campos brutos p/ diagnóstico (/debug), sem segredos
          bruto: {
            AB: bloco.AB ?? null, BA: bloco.BA ?? null, BC: bloco.BC ?? null,
            AD: bloco.AD ?? null, AG: bloco.AG ?? null, AH: bloco.AH ?? null,
            AO: bloco.AO ?? null,
          },
        });
      }
    } catch (e) {
      console.log('falha no feed do dia', dia, e && e.message);
    }
  }
  if (!algumSucesso) throw new Error('não consegui ler a lista de jogos do Flashscore');
  return [...jogosPorId.values()];
}
const ROTULOS_CHUTES_NO_GOL = [
  'shots on target', 'shots on goal', 'shot on target', 'on target',
  'chutes a gol', 'chutes no gol', 'chutes ao gol', 'remates enquadrados',
  'remates à baliza', 'tiros a puerta', 'tirs cadrés',
];
function ehRotuloChutesNoGol(nomeBruto) {
  const nome = String(nomeBruto || '').trim().toLowerCase();
  if (!nome) return false;
  // Não confundir com total de chutes / chutes para fora / bloqueados.
  if (/off target|blocked|para fora|bloquead|total/.test(nome)) return false;
  return ROTULOS_CHUTES_NO_GOL.some((r) => nome === r || nome.includes(r));
}
async function buscarChutesNoGol(env, estado, eventId, contador, diagnostico) {
  const corpo = await buscarFeed(env, estado, `df_st_1_${eventId}`, contador);
  let periodoAtual = '';
  let doJogoTodo = null;
  let primeiroAchado = null;
  if (diagnostico) {
    diagnostico.periodos = [];
    diagnostico.rotulos = [];
    diagnostico.tamanhoResposta = corpo.length;
  }
  for (const bloco of parseFeed(corpo)) {
    if (bloco.SE) {
      periodoAtual = bloco.SE;
      if (diagnostico && !diagnostico.periodos.includes(bloco.SE)) diagnostico.periodos.push(bloco.SE);
      continue;
    }
    if (!bloco.SG) continue;
    if (diagnostico && diagnostico.rotulos.length < 40) {
      diagnostico.rotulos.push({ periodo: periodoAtual, rotulo: bloco.SG, casa: bloco.SH ?? null, visitante: bloco.SI ?? null });
    }
    if (!ehRotuloChutesNoGol(bloco.SG)) continue;
    const valores = { casa: inteiro(bloco.SH), visitante: inteiro(bloco.SI) };
    if (valores.casa === null || valores.visitante === null) continue;
    if (!primeiroAchado) primeiroAchado = valores;
    if (/match|jogo|total/i.test(periodoAtual)) doJogoTodo = valores;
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
  const p = String(jogo.periodo || '').trim().toLowerCase();
  if (/2nd|second|2º|2o/.test(p)) return false;
  return /1st|first|1º|1o|halftime|half time|half-time|intervalo|^ht$|^1$/.test(p);
}
function agoraBahia() {
  // America/Bahia é UTC-3 fixo (sem horário de verão), igual ao agoraISO()
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const dois = (n) => String(n).padStart(2, '0');
  return {
    data: `${d.getUTCFullYear()}-${dois(d.getUTCMonth() + 1)}-${dois(d.getUTCDate())}`,
    minutosDoDia: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}
function horarioBahia(epochSegundos) {
  if (!epochSegundos) return null;
  const ms = epochSegundos * 1000;
  if (Math.abs(ms - Date.now()) > 2 * 24 * 60 * 60 * 1000) return null; // valor implausível
  const d = new Date(ms - 3 * 60 * 60 * 1000);
  const dois = (n) => String(n).padStart(2, '0');
  return `${dois(d.getUTCHours())}:${dois(d.getUTCMinutes())}`;
}
function numeroBR(valor, casas) {
  return valor.toFixed(casas).replace('.', ',');
}
// Lista pré-live diária: a partir das 00:00 (Bahia), varre em lotes os jogos
// de hoje ainda não iniciados e envia até 10 com média esperada >= 3,0 E
// chance de pelo menos 1 gol >= 95%. Roda DEPOIS da checagem ao vivo, usando
// só o orçamento de subrequisições que sobrar. Uma vez por dia.
async function processarPreLive(env, estado, jogos, contador, resumo, forcado) {
  const { data: hoje, minutosDoDia } = agoraBahia();
  let pl = estado.preLive;
  if (!pl || pl.data !== hoje) {
    pl = estado.preLive = {
      data: hoje, fila: null, indice: 0, candidatos: [],
      enviado: false, forcado: false, inicioVarredura: null,
      ultimoEnvio: (pl && pl.ultimoEnvio) || null,
    };
  }
  if (forcado) pl.forcado = true;
  resumo.preLive = {
    data: hoje, enviado: pl.enviado, varridos: pl.indice,
    totalFila: pl.fila ? pl.fila.length : 0, candidatos: pl.candidatos.length,
  };
  if (pl.enviado) return;
  // Janela automática: começa às 00:00; aceita começar atrasado até 01:30
  // (ex.: Worker fora do ar à meia-noite). Fora disso, só via /prelive.
  const naJanela = minutosDoDia < 90;
  if (!pl.fila && !naJanela && !pl.forcado) return;
  const porId = new Map(jogos.map((j) => [j.eventId, j]));
  if (!pl.fila) {
    pl.fila = jogos
      .filter((j) => j.diaFeed === 0 && j.status === 1 && j.casa && j.visitante)
      .sort((a, b) => (a.inicio || Infinity) - (b.inicio || Infinity))
      .map((j) => j.eventId);
    pl.inicioVarredura = Date.now();
  }
  let historicos = 0;
  while (pl.indice < pl.fila.length) {
    // reserva 2 subrequisições p/ o envio no Telegram
    if (contador.n >= MAX_SUBREQUISICOES - 2) break;
    const jogo = porId.get(pl.fila[pl.indice]);
    if (!jogo || jogo.status !== 1) { pl.indice++; continue; } // já começou/saiu do feed
    let lambdaTotal = null;
    const cache = estado.cachePreJogo[jogo.eventId];
    if (cache && cache.ok) {
      lambdaTotal = cache.lambdaTotal;
    } else if (cache && !cache.ok && Date.now() - cache.ts <= 30 * 60 * 1000) {
      pl.indice++; continue; // sem amostra suficiente (checagem recente)
    } else {
      if (historicos >= PRELIVE_MAX_HISTORICO_POR_EXECUCAO) break;
      historicos++;
      try {
        const esperado = await buscarGolsEsperados(env, estado, jogo, contador);
        estado.cachePreJogo[jogo.eventId] = esperado
          ? { ok: true, lambdaTotal: esperado.lambdaTotal, ts: Date.now() }
          : { ok: false, ts: Date.now() };
        if (esperado) lambdaTotal = esperado.lambdaTotal;
      } catch (e) {
        // falha de leitura: não marca cache; tenta de novo na próxima execução
        break;
      }
    }
    pl.indice++;
    if (lambdaTotal === null) continue;
    const chance = (1 - Math.exp(-lambdaTotal)) * 100;
    if (lambdaTotal >= PRELIVE_LAMBDA_MINIMO && chance >= PRELIVE_CHANCE_MINIMA) {
      pl.candidatos.push({
        eventId: jogo.eventId, competicao: jogo.competicao,
        casa: jogo.casa, visitante: jogo.visitante,
        inicio: jogo.inicio, lambdaTotal, chance,
      });
    }
  }
  resumo.preLive.varridos = pl.indice;
  resumo.preLive.totalFila = pl.fila.length;
  resumo.preLive.candidatos = pl.candidatos.length;
  const varreduraCompleta = pl.indice >= pl.fila.length;
  const inicioMinutosDoDia = pl.inicioVarredura
    ? (pl.inicioVarredura - (Date.now() - minutosDoDia * 60000)) / 60000
    : 0;
  // Começou perto da meia-noite: envia até 00:40. Começou atrasado/forçado:
  // envia em até 40 minutos do início da varredura.
  const prazo = inicioMinutosDoDia <= 10
    ? PRELIVE_PRAZO_MINUTOS
    : inicioMinutosDoDia + PRELIVE_PRAZO_MINUTOS;
  if (!varreduraCompleta && minutosDoDia < prazo) return; // continua no próximo lote
  // Hora de enviar (varredura completa ou prazo atingido)
  const top = [...pl.candidatos]
    .sort((a, b) => b.lambdaTotal - a.lambdaTotal)
    .slice(0, PRELIVE_MAX_JOGOS);
  let mensagem;
  if (!top.length) {
    mensagem = '📋 PRÉ-LIVE — jogos de hoje com alta chance de gols\n' +
      'Nenhum jogo de hoje passou nos dois critérios (média esperada de 3+ gols e chance de gol de 95%+).';
  } else {
    const linhas = top.map((c, i) => {
      const hora = horarioBahia(c.inicio);
      return `${i + 1}. ${c.competicao} — ${c.casa} x ${c.visitante}${hora ? ` (${hora})` : ''}\n` +
        `   Média esperada: ${numeroBR(c.lambdaTotal, 2)} gols · Chance de sair gol: ${numeroBR(c.chance, 1)}%`;
    });
    mensagem = '📋 PRÉ-LIVE — jogos de hoje com alta chance de gols\n' + linhas.join('\n');
  }
  try {
    if (await enviarTelegram(env, estado, mensagem, contador)) {
      pl.enviado = true;
      pl.ultimoEnvio = { data: hoje, jogos: top.length, quando: agoraISO(), varreduraCompleta };
      resumo.preLive.enviado = true;
      resumo.preLive.jogosEnviados = top.length;
      resumo.avisosEnviados++;
    }
    // se não enviou (sem token/chat), tenta de novo na próxima execução
  } catch (e) {
    console.log('falha ao enviar pré-live no Telegram', e && e.message);
  }
}
async function rotaPreLive(env) {
  const estado = await carregarEstado(env);
  const { data: hoje } = agoraBahia();
  if (estado.preLive && estado.preLive.data === hoje && estado.preLive.enviado) {
    return texto('A lista pré-live de hoje já foi enviada no Telegram. Ela é uma vez por dia; a próxima sai amanhã a partir das 00:00.');
  }
  const resumo = await executarChecagem(env, { forcarPreLive: true });
  const pl = resumo.preLive || {};
  return texto(
    'Varredura pré-live forçada (um lote por chamada; o cron continua os próximos lotes a cada 2 minutos).\n' +
    `Jogos varridos: ${pl.varridos || 0} de ${pl.totalFila || 0} · candidatos até agora: ${pl.candidatos || 0}` +
    (pl.enviado ? `\nLista enviada no Telegram com ${pl.jogosEnviados} jogo(s). 📋` : '\nLista ainda não enviada — sai quando a varredura terminar ou em até 40 minutos do início.')
  );
}
async function executarChecagem(env, opcoes = {}) {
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
  // Prioridade na busca de estatísticas (teto de 24/execução): primeiro quem
  // pode virar 🔥🔥 (1º tempo, minuto <= 30, ainda sem registro de pressão),
  // depois os demais por minuto crescente. Sem isso, num sábado cheio os
  // jogos sob pressão máxima podiam ficar fora do teto execução após execução.
  candidatos.sort((a, b) => {
    const prioridade = (j) =>
      !jaRegistrado.has(`${j.eventId}:pressao`) && ehPrimeiroTempo(j) &&
      j.minuto !== null && j.minuto <= 30 ? 0 : 1;
    const pa = prioridade(a);
    const pb = prioridade(b);
    if (pa !== pb) return pa - pb;
    return (a.minuto ?? 999) - (b.minuto ?? 999);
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
      if (nivel === 2) {
        const mensagem =
          '🔥🔥 PRESSÃO MÁXIMA\n' +
          `${jogo.competicao} — ${jogo.casa} x ${jogo.visitante}, 0 a 0 aos ${jogo.minuto}'\n` +
          `Chutes no gol: ${chutes.casa} x ${chutes.visitante}`;
        try {
          if (await enviarTelegram(env, estado, mensagem, contador)) resumo.avisosEnviados++;
        } catch (e) {
          console.log('falha ao avisar no Telegram', e && e.message);
        }
      }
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
  // Pré-live por último: o ao vivo (🎯/🔥) tem prioridade no orçamento.
  try {
    await processarPreLive(env, estado, jogos, contador, resumo, Boolean(opcoes.forcarPreLive));
  } catch (e) {
    console.log('erro na varredura pré-live', e && e.message);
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
// Diagnóstico da leitura ao vivo (sem segredos): mostra onde o caminho
// 🎯/🔥 pode estar quebrando — status/minuto parseados, campos brutos do
// feed e o resultado da busca de chutes no gol dos primeiros candidatos.
async function rotaDebug(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  const saida = {
    quando: agoraISO(),
    baseFeedEmUso: estado.baseFeedOk,
    totalRegistros: estado.registros.length,
    oscilacaoPendente: estado.oscilacaoPendente,
  };
  let jogos;
  try {
    jogos = await listarJogos(env, estado, contador);
  } catch (e) {
    saida.erroAoListarJogos = String(e && e.message ? e.message : e);
    saida.subrequisicoes = contador.n;
    return json(saida);
  }
  const porStatus = {};
  for (const j of jogos) porStatus[String(j.status)] = (porStatus[String(j.status)] || 0) + 1;
  const aoVivo = jogos.filter((j) => j.status === 2);
  const zeroAZero = aoVivo.filter((j) => j.golsCasa === 0 && j.golsVisitante === 0);
  const primeiroTempo = zeroAZero.filter((j) => ehPrimeiroTempo(j));
  saida.totalJogosLidos = jogos.length;
  saida.jogosPorStatus = porStatus;
  saida.aoVivo = aoVivo.length;
  saida.aoVivoZeroAZero = zeroAZero.length;
  saida.zeroAZeroPrimeiroTempo = primeiroTempo.length;
  saida.aoVivoComMinuto = aoVivo.filter((j) => j.minuto !== null).length;
  saida.aoVivoMinutoDoCampoBA = aoVivo.filter((j) => j.minutoFonte === 'BA').length;
  saida.aoVivoMinutoEstimado = aoVivo.filter((j) => j.minutoFonte === 'estimado-inicio').length;
  const jaRegistrado = new Set(estado.registros.map((r) => `${r.eventId}:${r.criterio}`));
  const candidatos = zeroAZero.filter((j) =>
    (!jaRegistrado.has(`${j.eventId}:pressao`) && ehPrimeiroTempo(j)) ||
    (!jaRegistrado.has(`${j.eventId}:probabilidade`) && j.minuto !== null && j.minuto >= 10 && j.minuto <= 65)
  );
  saida.candidatos = candidatos.length;
  saida.amostraCandidatos = candidatos.slice(0, 15).map((j) => ({
    competicao: j.competicao, casa: j.casa, visitante: j.visitante,
    status: j.status, minuto: j.minuto, minutoFonte: j.minutoFonte,
    periodo: j.periodo, bruto: j.bruto,
  }));
  saida.amostraAoVivo = aoVivo.slice(0, 10).map((j) => ({
    competicao: j.competicao, casa: j.casa, visitante: j.visitante,
    placar: `${j.golsCasa}-${j.golsVisitante}`,
    status: j.status, minuto: j.minuto, minutoFonte: j.minutoFonte,
    periodo: j.periodo, bruto: j.bruto,
  }));
  // Busca de chutes dos primeiros candidatos, com os rótulos crus do feed.
  saida.buscaChutes = [];
  for (const jogo of candidatos.slice(0, 5)) {
    const diagnostico = {};
    const item = { casa: jogo.casa, visitante: jogo.visitante, minuto: jogo.minuto };
    try {
      const chutes = await buscarChutesNoGol(env, estado, jogo.eventId, contador, diagnostico);
      item.chutesNoGol = chutes;
      item.totalChutesNoGol = chutes ? chutes.casa + chutes.visitante : null;
      item.atingePressao = Boolean(chutes && chutes.casa + chutes.visitante >= 4 && ehPrimeiroTempo(jogo));
      item.nivelSeRegistrar = jogo.minuto !== null && jogo.minuto <= 30 ? 2 : 1;
    } catch (e) {
      item.erro = String(e && e.message ? e.message : e);
    }
    item.periodosNoFeedStats = diagnostico.periodos || [];
    item.rotulosNoFeedStats = diagnostico.rotulos || [];
    item.tamanhoRespostaStats = diagnostico.tamanhoResposta ?? null;
    saida.buscaChutes.push(item);
  }
  saida.subrequisicoes = contador.n;
  return json(saida);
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
    preLive: estado.preLive ? {
      data: estado.preLive.data,
      enviadoHoje: Boolean(estado.preLive.enviado),
      varreduraEmAndamento: Boolean(estado.preLive.fila) && !estado.preLive.enviado,
      varridos: estado.preLive.indice || 0,
      totalFila: estado.preLive.fila ? estado.preLive.fila.length : 0,
      candidatos: (estado.preLive.candidatos || []).length,
      ultimoEnvio: estado.preLive.ultimoEnvio || null,
    } : null,
    oscilacaoPendente: estado.oscilacaoPendente,
    falhasSeguidasDaFonte: estado.falhasSeguidas || 0,
    chatDetectado: Boolean(estado.chatId),
    tokenConfigurado: Boolean(env.TELEGRAM_BOT_TOKEN),
    kvConfigurado: Boolean(env.ESTADO),
    baseFeedEmUso: estado.baseFeedOk,
  });
}
