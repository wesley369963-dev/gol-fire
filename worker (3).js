const FSIGN_PADRAO = 'SW9D1eZo';
const BASES_FEED = [
  'https://global.flashscore.ninja/2/x/feed/',
  'https://2.flashscore.ninja/2/x/feed/',
  'https://d.flashscore.com/x/feed/',
];
const MAX_SUBREQUISICOES = 40; // plano gratuito permite 50/execução
// Orçamento por execução: 2 feeds do dia + até 28 stats + até 8 históricos
// = 38 buscas, cabendo 2 envios no Telegram dentro do teto interno de 40.
// As buscas param em 39 p/ pelo menos 1 envio caber; envios extras (vários
// alertas na mesma execução) podem passar do teto interno, mas ficam longe
// dos 50 da plataforma. Se uma fila estiver curta, a sobra vai p/ a outra
// (stats até 34, históricos até 20). A pré-live roda depois, só com a sobra.
const MAX_STATS_POR_EXECUCAO = 28;
const MAX_STATS_ABSOLUTO = 34;
const MAX_HISTORICO_POR_EXECUCAO = 8;
const MAX_HISTORICO_ABSOLUTO = 20;
const RESERVA_TELEGRAM = 1;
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
  estado.rotacao = estado.rotacao || {}; // última checagem de stats/histórico por jogo
  estado.ultimaRotacao = estado.ultimaRotacao || null; // contadores da última execução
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
async function buscarFeed(env, estado, nomeFeed, contador, limite = MAX_SUBREQUISICOES) {
  const bases = estado.baseFeedOk
    ? [estado.baseFeedOk, ...BASES_FEED.filter((b) => b !== estado.baseFeedOk)]
    : BASES_FEED;
  let ultimoErro = null;
  for (const base of bases) {
    if (contador.n >= limite) break;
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
async function buscarChutesNoGol(env, estado, eventId, contador, diagnostico, limite) {
  const corpo = await buscarFeed(env, estado, `df_st_1_${eventId}`, contador, limite);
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
// Posse de bola + chutes no gol numa busca só (critério ⚠️ posse).
async function buscarPosseEChutes(env, estado, eventId, contador, limite) {
  const corpo = await buscarFeed(env, estado, `df_st_1_${eventId}`, contador, limite);
  let periodoAtual = '';
  let posse = null;
  let possePrimeira = null;
  let chutes = null;
  let chutesPrimeiro = null;
  for (const bloco of parseFeed(corpo)) {
    if (bloco.SE) { periodoAtual = bloco.SE; continue; }
    if (!bloco.SG) continue;
    const rotulo = String(bloco.SG).trim().toLowerCase();
    const doJogoTodo = /match|jogo|total/i.test(periodoAtual);
    if (/ball possession|posse de bola|posesión|possession/.test(rotulo)) {
      const valores = { casa: inteiro(bloco.SH), visitante: inteiro(bloco.SI) };
      if (valores.casa !== null && valores.visitante !== null) {
        if (!possePrimeira) possePrimeira = valores;
        if (doJogoTodo) posse = valores;
      }
    } else if (ehRotuloChutesNoGol(bloco.SG)) {
      const valores = { casa: inteiro(bloco.SH), visitante: inteiro(bloco.SI) };
      if (valores.casa !== null && valores.visitante !== null) {
        if (!chutesPrimeiro) chutesPrimeiro = valores;
        if (doJogoTodo) chutes = valores;
      }
    }
  }
  return { posse: posse || possePrimeira, chutes: chutes || chutesPrimeiro };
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
async function buscarGolsEsperados(env, estado, jogo, contador, limite) {
  const corpo = await buscarFeed(env, estado, `df_hh_1_${jogo.eventId}`, contador, limite);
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
  return { lambdaTotal: lambdaCasa + lambdaVisitante, lambdaCasa, lambdaVisitante };
}
function chanceOutroGol(lambdaTotal, minuto) {
  const restante = Math.max(0, 90 - minuto) / 90;
  return (1 - Math.exp(-lambdaTotal * restante)) * 100;
}

function chanceNaoFicar01(lambdaCasa, lambdaVisitante, minuto, chutes) {
  // Ensemble de 15 calculos p/ placar exato 0-1: cada um estima P(sair outro gol)
  const restante = Math.max(0, 90 - minuto) / 90;
  const lc = lambdaCasa * restante, lv = lambdaVisitante * restante, lt = lc + lv;
  const sot = chutes ? chutes.casa + chutes.visitante : 0;
  const pressao = Math.min(0.35, sot * 0.04);
  const pois = (l) => 1 - Math.exp(-l);
  const fat = (n) => n <= 1 ? 1 : n * fat(n - 1);
  const pExato = (l, k) => Math.exp(-l) * Math.pow(l, k) / fat(k);
  const dc = 1 - pExato(lc,0)*pExato(lv,0)*(1+0.13); // Dixon-Coles aprox
  const biv = pois(lt * 1.04);
  const zip = 1 - (0.08 + 0.92 * Math.exp(-lt));
  const hurdle = pois(lt * 0.97);
  const negbin = 1 - Math.pow(1 + lt/3, -3);
  const weibull = 1 - Math.exp(-Math.pow(lt, 1.08));
  const skellam = pois(lt * 1.02);
  const markov = 1 - Math.exp(-lt * (1 + pressao));
  const hawkes = pois(lt * (1 + pressao * 1.4));
  const copula = pois(lt * 1.03);
  const bootstrap = pois(lt * 0.99);
  const km = 1 - Math.exp(-lt * (minuto < 45 ? 1.05 : 0.95));
  const binom = 1 - Math.pow(1 - Math.min(0.9, lt/6), 6);
  const kalman = pois(lt * (1 + pressao * 0.6));
  const calib = pois(lt) * 0.99;
  const todos = [pois(lt), dc, biv, zip, hurdle, negbin, weibull, skellam, markov, hawkes, copula, bootstrap, km, binom, kalman, calib];
  // 15 calculos (Poisson + 14 variantes); media aparada
  todos.sort((a,b)=>a-b);
  const meio = todos.slice(2, -2);
  return (meio.reduce((a,b)=>a+b,0) / meio.length) * 100;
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
// --- Rotação justa das filas ao vivo -------------------------------------
// Num sábado cheio há 180+ candidatos e teto de buscas por execução. Sem
// rotação, a ordenação por minuto crescente buscava sempre os mesmos jogos
// mais jovens e jogos a 20–30' sob pressão nunca eram checados. O estado
// guarda, por jogo: vh = quando entrou na fila do 🎯 (FIFO),
// s = última busca de stats, tot = total de chutes nela,
// vaziaTs = última stats vazia/erro, h = última busca de histórico 🎯.
function rotacaoDoJogo(estado, eventId) {
  return estado.rotacao[eventId] || (estado.rotacao[eventId] = {});
}
function limparRotacao(estado, porId, agora) {
  for (const id of Object.keys(estado.rotacao)) {
    const jogo = porId.get(id);
    const rot = estado.rotacao[id];
    const ultimoToque = Math.max(rot.s || 0, rot.h || 0, rot.vaziaTs || 0, rot.vh || 0);
    // Sai do feed, encerrou ou ficou velho: não precisa mais rodar.
    if (!jogo || jogo.status === 3 || agora - ultimoToque > 4 * 60 * 60 * 1000) {
      delete estado.rotacao[id];
    }
  }
  // Teto de segurança p/ o KV não crescer sem limite: mantém os mais recentes.
  const ids = Object.keys(estado.rotacao);
  if (ids.length > 600) {
    ids.sort((a, b) =>
      Math.max(estado.rotacao[a].s || 0, estado.rotacao[a].h || 0) -
      Math.max(estado.rotacao[b].s || 0, estado.rotacao[b].h || 0));
    for (const id of ids.slice(0, ids.length - 600)) delete estado.rotacao[id];
  }
}
function nivelFilaStats(jogo, rot) {
  // 0 = pode virar 🔥🔥 agora; 1 = quase lá; 2 = 🔥 silencioso; 3 = jovem
  // demais p/ já ter 4 chutes (só com sobra); 4 = minuto desconhecido.
  if (jogo.minuto !== null && jogo.minuto >= 10 && jogo.minuto <= 30) return 0;
  if (jogo.minuto !== null && jogo.minuto >= 8 && jogo.minuto < 10) return 1;
  if (jogo.minuto !== null && jogo.minuto < 8 && rot.tot === 3) return 1; // perto, mesmo jovem
  if (jogo.minuto !== null && jogo.minuto > 30 && jogo.minuto <= 48) return 2;
  if (jogo.minuto !== null && jogo.minuto < 8) return 3;
  return 4;
}
function grupoFilaStats(jogo, rot, agora) {
  const idade = rot.s ? agora - rot.s : Infinity;
  if (rot.tot === 3 && idade >= 60 * 1000) return 0; // perto da pressão: rechecar logo
  if (!rot.s) return 1; // nunca checado
  if (rot.vaziaTs && agora - rot.vaziaTs < 8 * 60 * 1000) return 4; // liga sem stats: espera
  if (idade < 90 * 1000) return 3; // acabou de ser checado sem pressão
  // Checado há muito tempo e perto de fechar a janela: volta p/ frente.
  if (idade >= 8 * 60 * 1000 && jogo.minuto !== null &&
      ((jogo.minuto >= 20 && jogo.minuto <= 30) || jogo.minuto >= 40)) return 1;
  return 2;
}
function compararFilaStats(estado, agora) {
  return (a, b) => {
    const ra = estado.rotacao[a.eventId] || {};
    const rb = estado.rotacao[b.eventId] || {};
    const na = nivelFilaStats(a, ra);
    const nb = nivelFilaStats(b, rb);
    if (na !== nb) return na - nb;
    const ga = grupoFilaStats(a, ra, agora);
    const gb = grupoFilaStats(b, rb, agora);
    if (ga !== gb) return ga - gb;
    if ((ra.s || 0) !== (rb.s || 0)) return (ra.s || 0) - (rb.s || 0); // checado há mais tempo primeiro
    return (b.minuto ?? -1) - (a.minuto ?? -1); // mais perto de fechar a janela primeiro
  };
}
function compararFilaHistorico(estado) {
  return (a, b) => {
    const ra = estado.rotacao[a.eventId] || {};
    const rb = estado.rotacao[b.eventId] || {};
    const ga = ra.h ? 1 : 0; // nunca buscou histórico primeiro
    const gb = rb.h ? 1 : 0;
    if (ga !== gb) return ga - gb;
    // Quem está perto de sair da janela do 🎯 (65') não pode esperar a fila.
    const ua = a.minuto >= 55 ? 0 : 1;
    const ub = b.minuto >= 55 ? 0 : 1;
    if (ua !== ub) return ua - ub;
    if (ua === 0) return b.minuto - a.minuto;
    // FIFO por entrada na fila: sem isso, jogos novos entrando aos 10'
    // furavam a fila p/ sempre e os mais velhos nunca tinham histórico.
    if ((ra.vh || 0) !== (rb.vh || 0)) return (ra.vh || 0) - (rb.vh || 0);
    if (a.minuto !== b.minuto) return a.minuto - b.minuto; // chance maior cedo
    return (ra.h || 0) - (rb.h || 0);
  };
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
        const esperado = await buscarGolsEsperados(env, estado, jogo, contador, MAX_SUBREQUISICOES - 2);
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
  const golsRecemSaidos = []; // 0-0 -> 1-0/0-1 nesta checagem (critério posse)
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
    if (jogo.status === 2 && anterior === '0-0' && (atual === '1-0' || atual === '0-1') &&
        !jaRegistrado.has(`${jogo.eventId}:posse`)) {
      golsRecemSaidos.push(jogo);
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
      const placarAlvo = r.criterio === 'raio' ? '0-1'
        : r.criterio === 'posse' ? (r.placarInicial || '1-0') : '0-0';
      if (placar !== placarAlvo) {
        r.resultado = 'acerto';
        r.placarAtual = placar;
      } else if (jogo.status === 3) {
        r.resultado = 'erro';
        r.placarAtual = placarAlvo;
      }
    } else if (agora - Date.parse(r.data) > 150 * 60 * 1000) {
      r.resultado = 'encerrado — verificar placar final';
    }
  }
  limparRotacao(estado, porId, agora);
  const faltaPressaoDe = (jogo) =>
    !jaRegistrado.has(`${jogo.eventId}:pressao`) && ehPrimeiroTempo(jogo);
  const faltaProbabilidadeDe = (jogo) =>
    !jaRegistrado.has(`${jogo.eventId}:probabilidade`) &&
    jogo.minuto !== null && jogo.minuto >= 10 && jogo.minuto <= 65;
  const faltaRaioDe = (jogo) =>
    !jaRegistrado.has(`${jogo.eventId}:raio`) &&
    jogo.minuto !== null && jogo.minuto >= 10 && jogo.minuto <= 65;
  const candidatos = aoVivo.filter((jogo) =>
    jogo.golsCasa === 0 && jogo.golsVisitante === 0 &&
    !segurados.has(jogo.eventId) &&
    (faltaPressaoDe(jogo) || faltaProbabilidadeDe(jogo))
  );
  const candidatosRaio = aoVivo.filter((jogo) =>
    jogo.golsCasa === 0 && jogo.golsVisitante === 1 && faltaRaioDe(jogo)
  );
  // Filas separadas com rotação persistida: stats só p/ quem pode registrar
  // pressão (não gastar com jogo só-🎯 do 2º tempo), histórico só p/ quem
  // está sem cache válido. Quem nunca foi checado (ou foi há mais tempo)
  // passa na frente; jogo jovem demais fica p/ a sobra.
  const filaStats = candidatos.filter(faltaPressaoDe).sort(compararFilaStats(estado, agora));
  const candidatosProbabilidade = candidatos.filter(faltaProbabilidadeDe).concat(candidatosRaio);
  for (const jogo of candidatosProbabilidade) {
    const rot = rotacaoDoJogo(estado, jogo.eventId);
    if (!rot.vh) rot.vh = agora; // entrada na fila do 🎯 (FIFO)
  }
  const cacheVelhoDe = (jogo) => {
    const cache = estado.cachePreJogo[jogo.eventId];
    return !cache || (!cache.ok && agora - cache.ts > 30 * 60 * 1000);
  };
  const filaHistorico = candidatosProbabilidade
    .filter(cacheVelhoDe)
    .sort(compararFilaHistorico(estado));
  const naoChecadosStats = filaStats.filter((j) => !(estado.rotacao[j.eventId] || {}).s).length;
  const naoChecadosHistorico = filaHistorico.filter((j) => !(estado.rotacao[j.eventId] || {}).h).length;
  const limiteBuscas = MAX_SUBREQUISICOES - RESERVA_TELEGRAM;
  const chutesPorJogo = new Map();
  const avaliadosProbabilidade = new Set();
  let statsBuscadas = 0;
  let historicosBuscados = 0;
  let indiceStats = 0;
  let indiceHistorico = 0;
  async function avaliarPressao(jogo, chutes) {
    if (!chutes || jaRegistrado.has(`${jogo.eventId}:pressao`) || !ehPrimeiroTempo(jogo)) return;
    if (chutes.casa + chutes.visitante < 4) return;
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
  async function buscarStatsDe(jogo) {
    statsBuscadas++;
    const rot = rotacaoDoJogo(estado, jogo.eventId);
    rot.s = Date.now();
    let chutes = null;
    try {
      chutes = await buscarChutesNoGol(env, estado, jogo.eventId, contador, null, limiteBuscas);
    } catch (e) {
      chutes = null; // sem estatísticas: jogo não entra no 🔥
    }
    if (chutes) {
      rot.tot = chutes.casa + chutes.visitante;
      delete rot.vaziaTs;
    } else {
      rot.tot = null;
      rot.vaziaTs = Date.now();
    }
    chutesPorJogo.set(jogo.eventId, chutes);
    await avaliarPressao(jogo, chutes);
    return chutes;
  }
  async function avaliarProbabilidade(jogo) {
    if (jogo.golsCasa !== 0 || jogo.golsVisitante !== 0) return;
    if (avaliadosProbabilidade.has(jogo.eventId)) return;
    if (jaRegistrado.has(`${jogo.eventId}:probabilidade`)) return;
    const cache = estado.cachePreJogo[jogo.eventId];
    if (!cache || !cache.ok) return;
    avaliadosProbabilidade.add(jogo.eventId);
    const chance = chanceOutroGol(cache.lambdaTotal, jogo.minuto);
    if (chance < 88) return;
    let chutes = chutesPorJogo.get(jogo.eventId) || null;
    // Vai notificar: vale 1 busca p/ mostrar os chutes reais na mensagem
    // (e de quebra pode registrar a pressão do mesmo jogo).
    if (!chutesPorJogo.has(jogo.eventId) && contador.n < limiteBuscas &&
        statsBuscadas < MAX_STATS_ABSOLUTO) {
      chutes = await buscarStatsDe(jogo);
    }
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

  async function avaliarRaio(jogo) {
    if (jogo.golsCasa !== 0 || jogo.golsVisitante !== 1) return;
    if (jaRegistrado.has(`${jogo.eventId}:raio`)) return;
    const cache = estado.cachePreJogo[jogo.eventId];
    if (!cache || !cache.ok) return;
    let chutes = chutesPorJogo.get(jogo.eventId) || null;
    if (!chutesPorJogo.has(jogo.eventId) && contador.n < limiteBuscas &&
        statsBuscadas < MAX_STATS_ABSOLUTO) {
      statsBuscadas++;
      try { chutes = await buscarChutesNoGol(env, estado, jogo.eventId, contador, null, limiteBuscas); } catch (e) { chutes = null; }
      chutesPorJogo.set(jogo.eventId, chutes);
    }
    const lc = cache.lambdaCasa != null ? cache.lambdaCasa : cache.lambdaTotal / 2;
    const lv = cache.lambdaVisitante != null ? cache.lambdaVisitante : cache.lambdaTotal / 2;
    const chance = chanceNaoFicar01(lc, lv, jogo.minuto, chutes);
    if (chance < 88) return;
    const probabilidade = Math.round(chance * 10) / 10;
    estado.registros.push({
      casa: jogo.casa, categoria: categoriaDoJogo(jogo), competicao: jogo.competicao,
      criterio: 'raio', data: agoraISO(), eventId: jogo.eventId, minuto: jogo.minuto,
      nivel: probabilidade, resultado: 'pendente',
      sotAway: chutes ? chutes.visitante : 0, sotHome: chutes ? chutes.casa : 0,
      visitante: jogo.visitante,
    });
    jaRegistrado.add(`${jogo.eventId}:raio`);
    resumo.novosRaio = (resumo.novosRaio || 0) + 1;
    const mensagem =
      '⚡ PLACAR 0 A 1 INSTÁVEL\n' +
      `${jogo.competicao} — ${jogo.casa} x ${jogo.visitante}, 0 a 1 aos ${jogo.minuto}'\n` +
      `Chance de NÃO terminar 0 a 1: ${probabilidade.toFixed(1).replace('.', ',')}% · ` +
      `Chutes no gol: ${chutes ? chutes.casa : 0} x ${chutes ? chutes.visitante : 0}`;
    try {
      if (await enviarTelegram(env, estado, mensagem, contador)) resumo.avisosEnviados++;
    } catch (e) { console.log('falha ao avisar no Telegram', e && e.message); }
  }
  // ⚠️ POSSE ("gol no bambo"): gol acabou de sair (0-0 -> 1-0/0-1 nesta
  // checagem de 2 min) e quem levou o gol está com 63%+ de posse.
  async function avaliarPosse(jogo) {
    if (jaRegistrado.has(`${jogo.eventId}:posse`)) return;
    if (jogo.minuto === null || jogo.minuto < 5 || jogo.minuto > 45) return;
    if (contador.n >= limiteBuscas) return;
    let dados = null;
    try {
      dados = await buscarPosseEChutes(env, estado, jogo.eventId, contador, limiteBuscas);
    } catch (e) { dados = null; }
    if (!dados || !dados.posse) return;
    const casaLevou = jogo.golsCasa === 0; // 0-1: casa levou; 1-0: visitante levou
    const posseDeQuemLevou = casaLevou ? dados.posse.casa : dados.posse.visitante;
    if (posseDeQuemLevou < 63) return;
    const placarInicial = `${jogo.golsCasa}-${jogo.golsVisitante}`;
    estado.registros.push({
      casa: jogo.casa, categoria: categoriaDoJogo(jogo), competicao: jogo.competicao,
      criterio: 'posse', data: agoraISO(), eventId: jogo.eventId, minuto: jogo.minuto,
      nivel: posseDeQuemLevou, placarInicial, resultado: 'pendente',
      sotAway: dados.chutes ? dados.chutes.visitante : 0,
      sotHome: dados.chutes ? dados.chutes.casa : 0,
      visitante: jogo.visitante,
    });
    jaRegistrado.add(`${jogo.eventId}:posse`);
    resumo.novosPosse = (resumo.novosPosse || 0) + 1;
    const quemLevou = casaLevou ? jogo.casa : jogo.visitante;
    const quando = jogo.minuto !== null ? ` aos ${jogo.minuto}'` : '';
    const mensagem =
      '⚠️ GOL NO BAMBO\n' +
      `${jogo.competicao} — ${jogo.casa} x ${jogo.visitante}, ${jogo.golsCasa} a ${jogo.golsVisitante}${quando}\n` +
      `${quemLevou} com ${posseDeQuemLevou}% de posse levou o gol · ` +
      `Chutes no gol: ${dados.chutes ? dados.chutes.casa : 0} x ${dados.chutes ? dados.chutes.visitante : 0}`;
    try {
      if (await enviarTelegram(env, estado, mensagem, contador)) resumo.avisosEnviados++;
    } catch (e) {
      console.log('falha ao avisar no Telegram', e && e.message);
    }
  }
  async function buscarStatsProximo() {
    if (indiceStats >= filaStats.length) return false;
    if (contador.n >= limiteBuscas || statsBuscadas >= MAX_STATS_ABSOLUTO) return false;
    await buscarStatsDe(filaStats[indiceStats++]);
    return true;
  }
  async function buscarHistoricoProximo() {
    if (indiceHistorico >= filaHistorico.length) return false;
    if (contador.n >= limiteBuscas || historicosBuscados >= MAX_HISTORICO_ABSOLUTO) return false;
    const jogo = filaHistorico[indiceHistorico++];
    historicosBuscados++;
    rotacaoDoJogo(estado, jogo.eventId).h = Date.now();
    let cache;
    try {
      const esperado = await buscarGolsEsperados(env, estado, jogo, contador, limiteBuscas);
      cache = esperado
        ? { ok: true, lambdaTotal: esperado.lambdaTotal, lambdaCasa: esperado.lambdaCasa, lambdaVisitante: esperado.lambdaVisitante, ts: agora }
        : { ok: false, ts: agora };
    } catch (e) {
      cache = { ok: false, ts: agora };
    }
    estado.cachePreJogo[jogo.eventId] = cache;
    await avaliarProbabilidade(jogo);
    await avaliarRaio(jogo);
    return true;
  }
  // Gol recém-saído tem prioridade: a posse muda rápido depois do gol.
  for (const jogo of golsRecemSaidos) { await avaliarPosse(jogo); }
  for (const jogo of candidatosRaio) { await avaliarRaio(jogo); }
  // Fase 1: stats até o teto normal, sem comer a reserva dos históricos.
  while (statsBuscadas < MAX_STATS_POR_EXECUCAO &&
         contador.n < limiteBuscas - Math.min(MAX_HISTORICO_POR_EXECUCAO, filaHistorico.length)) {
    if (!(await buscarStatsProximo())) break;
  }
  // Fase 2: históricos até o teto normal.
  while (historicosBuscados < MAX_HISTORICO_POR_EXECUCAO) {
    if (!(await buscarHistoricoProximo())) break;
  }
  // Fase 3: 🎯 com cache já válido não custa busca — avalia todos.
  for (const jogo of candidatosProbabilidade) {
    await avaliarProbabilidade(jogo);
  }
  // Fase 4: sobra de orçamento vai p/ o resto das filas (stats primeiro,
  // pelo prazo do 🔥🔥; depois históricos além do teto normal).
  while (contador.n < limiteBuscas &&
         (indiceStats < filaStats.length || indiceHistorico < filaHistorico.length)) {
    if (indiceStats < filaStats.length && (await buscarStatsProximo())) continue;
    if (!(await buscarHistoricoProximo())) break;
  }
  estado.ultimaRotacao = {
    quando: agoraISO(),
    candidatos: candidatos.length,
    filaStats: filaStats.length,
    naoChecadosStats,
    statsBuscadas,
    filaHistorico: filaHistorico.length,
    naoChecadosHistorico,
    historicosBuscados,
  };
  resumo.rotacao = estado.ultimaRotacao;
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
  const agoraDebug = Date.now();
  const filaStatsDebug = candidatos
    .filter((j) => !jaRegistrado.has(`${j.eventId}:pressao`) && ehPrimeiroTempo(j))
    .sort(compararFilaStats(estado, agoraDebug));
  saida.rotacao = {
    jogosNaRotacao: Object.keys(estado.rotacao).length,
    filaStats: filaStatsDebug.length,
    naoChecadosStats: filaStatsDebug.filter((j) => !(estado.rotacao[j.eventId] || {}).s).length,
    naoChecadosHistorico: candidatos.filter((j) =>
      !jaRegistrado.has(`${j.eventId}:probabilidade`) &&
      j.minuto !== null && j.minuto >= 10 && j.minuto <= 65 &&
      !(estado.rotacao[j.eventId] || {}).h).length,
    ultimaExecucao: estado.ultimaRotacao,
    proximosStats: filaStatsDebug.slice(0, 10).map((j) => {
      const rot = estado.rotacao[j.eventId] || {};
      return {
        casa: j.casa, visitante: j.visitante, minuto: j.minuto,
        nivelFila: nivelFilaStats(j, rot),
        ultimaStatsHaMin: rot.s ? Math.round((agoraDebug - rot.s) / 60000) : null,
        ultimoTotalChutes: rot.tot ?? null,
      };
    }),
  };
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
    raio: porCriterio('raio'),
    posse: porCriterio('posse'),
    posseRecentes: estado.registros
      .filter((r) => r.criterio === 'posse')
      .slice(-30)
      .map((r) => ({
        competicao: r.competicao,
        casa: r.casa,
        visitante: r.visitante,
        minuto: r.minuto,
        posse: r.nivel,
        placarInicial: r.placarInicial || null,
        chutesNoGol: r.chutesNoGol,
        resultado: r.resultado,
        placarAtual: r.placarAtual || null,
        registradoEm: r.data,
      })),
    pressaoNivel2: {
      total: contar((r) => r.criterio === 'pressao' && r.nivel === 2),
      acertos: contar((r) => r.criterio === 'pressao' && r.nivel === 2 && r.resultado === 'acerto'),
      erros: contar((r) => r.criterio === 'pressao' && r.nivel === 2 && r.resultado === 'erro'),
      pendentes: contar((r) => r.criterio === 'pressao' && r.nivel === 2 && r.resultado === 'pendente'),
    },
    pendentes: estado.registros
      .filter((r) => r.resultado === 'pendente')
      .map((r) => ({
        criterio: r.criterio,
        nivel: r.nivel,
        competicao: r.competicao,
        casa: r.casa,
        visitante: r.visitante,
        minuto: r.minuto,
        chutesNoGol: `${r.sotHome} x ${r.sotAway}`,
        registradoEm: r.data,
      })),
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
    rotacao: {
      jogosNaRotacao: Object.keys(estado.rotacao).length,
      ultimaExecucao: estado.ultimaRotacao,
    },
    falhasSeguidasDaFonte: estado.falhasSeguidas || 0,
    chatDetectado: Boolean(estado.chatId),
    tokenConfigurado: Boolean(env.TELEGRAM_BOT_TOKEN),
    kvConfigurado: Boolean(env.ESTADO),
    baseFeedEmUso: estado.baseFeedOk,
  });
}
