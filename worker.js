// Gol fire — notificação 🔥 ao vivo + 📝 pré-live (a partir de 2026-12-20).
//
// Critério 📝 PRÉ-LIVE, EMPATES COM GOL:
// - cerca de 1 hora antes do jogo;
// - os 3 empates mais recentes de cada time no total (sem limite de
//   jogos atrás) precisam ser todos empates com gol (nenhum 0-0);
// - acerto = sair pelo menos 1 gol no jogo; erro = terminar 0-0.
//
// Critério 🔥 GOL CEDO, PLACAR RARO:
// - primeiro gol até o minuto 10 (placar 1-0 ou 0-1);
// - olha os DOIS times: mandante nos últimos 10 jogos em casa e
//   visitante nos últimos 10 jogos fora;
// - entra só se o placar exato ocorreu no máximo 2 vezes nos últimos 10
//   de quem levou o gol e ZERO vezes nos últimos 10 de quem fez o gol;
// - acerto = sair outro gol (total > 1); erro = terminar 1-0/0-1.
//
// As amostras antigas (pressão, probabilidade, raio, posse e pré-live)
// foram apagadas a pedido do Wesley em 2026-12-20: na primeira execução
// desta versão o estado é zerado (versaoAmostra) e só a nova amostra 🔥
// passa a existir. Não há seed antigo para reimportar.

const FSIGN_PADRAO = 'SW9D1eZo';
const BASES_FEED = [
  'https://global.flashscore.ninja/2/x/feed/',
  'https://2.flashscore.ninja/2/x/feed/',
  'https://d.flashscore.com/x/feed/',
];
const MAX_SUBREQUISICOES = 40; // plano gratuito permite 50/execução
const MAX_HISTORICOS_POR_EXECUCAO = 28;
const RESERVA_TELEGRAM = 1;
const CHAVE_ESTADO = 'estado';
const VERSAO_AMOSTRA = 'fogo-gol-cedo-v4-2026-12-20';
const VERSAO_DEDUPE = 'dedupe-evento-v1-2026-12-21';
const MINUTO_MAXIMO_GOL = 10;
const TAMANHO_AMOSTRA = 10;
const MAX_OCORRENCIAS_PLACAR_EXATO = 2;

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
      if (url.pathname === '/rodar') return json(await executarChecagem(env));
      if (url.pathname === '/debug') return await rotaDebug(env);
      return texto(
        'Gol fire — checador das notificações 🔥 e 📝\n' +
        '🔥 gol até o minuto 10; placar exato no máximo 2/10 nos últimos 10 ' +
        'de quem levou e 0/10 nos últimos 10 de quem fez.\n' +
        '📝 cerca de 1h antes: os 3 empates mais recentes de cada time ' +
        'no total, sem nenhum 0-0.\n' +
        'Rotas: /teste, /status, /rodar, /debug.'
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
function agoraISO() {
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return d.toISOString().replace('Z', '-03:00').replace(/\.\d{3}/, '');
}

function estadoZerado(preservado = {}) {
  return {
    versaoAmostra: VERSAO_AMOSTRA,
    registros: [],
    avaliacoes: [], // candidatos avaliados (entrou/fora), p/ auditoria
    aguardandoConfirmacao: {}, // gol cedo visto 1x, esperando confirmar na próxima checagem
    avaliados: {}, // eventId -> true (já avaliado, não repetir)
    registrosPreLive: [],
    avaliacoesPreLive: [],
    aguardandoNotificacaoPreLive: {}, // passou no 📝, esperando a janela de ~1h
    avaliadosPreLive: {},
    versaoCriterioPreLive: 'empates-total-v1',
    versaoDedupe: VERSAO_DEDUPE,
    cacheTimes: {}, // resultados recentes por time (pr_1), p/ não repetir busca
    chatId: preservado.chatId || null,
    baseFeedOk: preservado.baseFeedOk || null,
    falhasSeguidas: 0,
    ultimoAvisoFalha: 0,
    ultimaVerificacao: null,
    ultimaExecucao: null,
  };
}

// Dedupe por evento: cada critério conta um jogo uma única vez. Mantém o
// primeiro registro de cada eventId e descarta repetições posteriores.
// Roda em toda leitura (idempotente), então nem uma gravação concorrente
// que ressuscite uma duplicidade volta a inflar a amostra no /status.
function deduplicarPorEvento(registros) {
  const vistos = new Set();
  return (Array.isArray(registros) ? registros : []).filter((r) => {
    if (!r || !r.eventId) return true;
    if (vistos.has(r.eventId)) return false;
    vistos.add(r.eventId);
    return true;
  });
}

function normalizarDedupe(estado) {
  estado.registros = Array.isArray(estado.registros) ? estado.registros : [];
  estado.registrosPreLive = Array.isArray(estado.registrosPreLive) ? estado.registrosPreLive : [];
  estado.avaliados = estado.avaliados || {};
  estado.avaliadosPreLive = estado.avaliadosPreLive || {};
  estado.aguardandoNotificacaoPreLive = estado.aguardandoNotificacaoPreLive || {};
  const antes = estado.registros.length + estado.registrosPreLive.length;
  estado.registros = deduplicarPorEvento(estado.registros);
  estado.registrosPreLive = deduplicarPorEvento(estado.registrosPreLive);
  const removidos = antes - estado.registros.length - estado.registrosPreLive.length;
  // Quem já entrou na amostra nunca é reavaliado/renotificado — inclusive
  // depois de uma troca de critério zerar os "avaliados" (foi assim que o
  // 📝 duplicou em 2026-12-20: critério novo republicado às 14:40 zerou
  // avaliadosPreLive e um jogo já notificado às 14:16, ainda pré-jogo,
  // foi reavaliado e notificado de novo às 14:44).
  for (const r of estado.registros) {
    if (r.eventId) estado.avaliados[r.eventId] = true;
  }
  for (const r of estado.registrosPreLive) {
    if (!r.eventId) continue;
    estado.avaliadosPreLive[r.eventId] = true;
    delete estado.aguardandoNotificacaoPreLive[r.eventId];
  }
  for (const id of Object.keys(estado.aguardandoNotificacaoPreLive)) {
    estado.avaliadosPreLive[id] = true;
  }
  if (removidos > 0 || estado.versaoDedupe !== VERSAO_DEDUPE) {
    estado._migrouDedupe = true;
    estado.versaoDedupe = VERSAO_DEDUPE;
  }
  estado._duplicadosRemovidos = removidos;
  return estado;
}

async function carregarEstado(env) {
  let salvo = null;
  if (env.ESTADO) {
    try { salvo = await env.ESTADO.get(CHAVE_ESTADO, 'json'); } catch (e) { /* segue zerado */ }
  }
  if (!salvo || salvo.versaoAmostra !== VERSAO_AMOSTRA) {
    // Primeira execução desta versão: apaga todas as amostras antigas,
    // preservando só o chat do Telegram e a base do feed que funcionava.
    const estado = estadoZerado(salvo || {});
    if (salvo && String(salvo.versaoAmostra || '').includes('2026-12-20')) {
      // Troca de critério do 🔥 zera só a amostra 🔥; o 📝 continua.
      estado.registrosPreLive = Array.isArray(salvo.registrosPreLive) ? salvo.registrosPreLive : [];
      estado.avaliacoesPreLive = Array.isArray(salvo.avaliacoesPreLive) ? salvo.avaliacoesPreLive : [];
      estado.aguardandoNotificacaoPreLive = salvo.aguardandoNotificacaoPreLive || {};
      estado.avaliadosPreLive = salvo.avaliadosPreLive || {};
      estado.cacheTimes = salvo.cacheTimes || {};
    }
    estado._resetouAmostra = true;
    return normalizarDedupe(estado);
  }
  const estado = salvo;
  estado.registros = Array.isArray(estado.registros) ? estado.registros : [];
  estado.avaliacoes = Array.isArray(estado.avaliacoes) ? estado.avaliacoes : [];
  estado.aguardandoConfirmacao = estado.aguardandoConfirmacao || {};
  estado.avaliados = estado.avaliados || {};
  estado.registrosPreLive = Array.isArray(estado.registrosPreLive) ? estado.registrosPreLive : [];
  estado.avaliacoesPreLive = Array.isArray(estado.avaliacoesPreLive) ? estado.avaliacoesPreLive : [];
  estado.aguardandoNotificacaoPreLive = estado.aguardandoNotificacaoPreLive || {};
  estado.avaliadosPreLive = estado.avaliadosPreLive || {};
  if (estado.versaoCriterioPreLive !== 'empates-total-v1') {
    // Critério 📝 mudou p/ últimos 3 empates no total: reavalia os próximos
    // jogos (quem já foi notificado continua na amostra).
    estado.avaliadosPreLive = {};
    estado.avaliacoesPreLive = [];
    estado.versaoCriterioPreLive = 'empates-total-v1';
  }
  estado.cacheTimes = estado.cacheTimes || {};
  estado.chatId = estado.chatId || null;
  estado.baseFeedOk = estado.baseFeedOk || null;
  estado.falhasSeguidas = estado.falhasSeguidas || 0;
  estado.ultimoAvisoFalha = estado.ultimoAvisoFalha || 0;
  // Depois de qualquer reset de critério acima: dedupe + re-semeia os
  // avaliados a partir de quem já foi notificado/está aguardando.
  return normalizarDedupe(estado);
}

async function salvarEstado(env, estado) {
  if (!env.ESTADO) return;
  const copia = { ...estado };
  delete copia._resetouAmostra;
  delete copia._migrouDedupe;
  delete copia._duplicadosRemovidos;
  await env.ESTADO.put(CHAVE_ESTADO, JSON.stringify(copia));
}

// Claim por critério+evento em chave KV separada, reivindicado ANTES de
// enviar/contar e compartilhado entre cron e /rodar manual: uma execução
// concorrente com estado velho (o estado é um blob único lido/reescrito
// inteiro) encontra o claim e não manda nem conta de novo. O KV não tem
// compare-and-swap, então o claim estreita a corrida; a rede final da
// contagem é o dedupe por eventId na leitura (normalizarDedupe).
function chaveClaim(criterio, eventId) {
  return `claim:${criterio}:${eventId}`;
}
async function reivindicarNotificacao(env, criterio, eventId) {
  if (!env.ESTADO || !eventId) return true;
  try {
    const existente = await env.ESTADO.get(chaveClaim(criterio, eventId));
    if (existente) return false;
    await env.ESTADO.put(
      chaveClaim(criterio, eventId),
      JSON.stringify({ criterio, eventId, quando: agoraISO() })
    );
    return true;
  } catch (e) {
    return true; // KV falhou: as guardas no estado ainda valem nesta execução
  }
}
async function liberarClaim(env, criterio, eventId) {
  if (!env.ESTADO || !eventId || !env.ESTADO.delete) return;
  try { await env.ESTADO.delete(chaveClaim(criterio, eventId)); } catch (e) { /* segue */ }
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
  return { minuto: Math.min(90, Math.max(46, decorrido - 15)), fonte: 'estimado-inicio' };
}

async function listarJogos(env, estado, contador) {
  const jogosPorId = new Map();
  let algumSucesso = false;
  // Ontem primeiro, hoje depois: o feed de hoje vence em duplicidade.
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
          casaId: bloco.PX || '',
          visitanteId: bloco.PY || '',
          golsCasa: inteiro(bloco.AG) ?? 0,
          golsVisitante: inteiro(bloco.AH) ?? 0,
          status, // 1 não começou, 2 ao vivo, 3 encerrado
          minuto,
          minutoFonte: fonte,
          periodo: bloco.BC || '',
          inicio,
          diaFeed: dia,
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

// Histórico por time (pr_1): resultados recentes daquele time, o mesmo
// feed que o app usa. O df_hh (confronto) não traz os últimos jogos dos
// times neste formato — foi o que zerou as amostras na v1/v2.
async function buscarResultadosTime(env, estado, timeId, contador, limite) {
  if (!timeId) return [];
  const cache = estado.cacheTimes[timeId];
  if (cache && Date.now() - cache.ts < 6 * 60 * 60 * 1000) return cache.jogos;
  const corpo = await buscarFeed(env, estado, `pr_1_0_${timeId}_0_1_en_1`, contador, limite);
  const encerrados = [];
  const vistos = new Set();
  let competicao = '';
  for (const bloco of parseFeed(corpo)) {
    if (bloco.ZA) { competicao = bloco.ZA; continue; }
    if (!bloco.AA || vistos.has(bloco.AA)) continue;
    vistos.add(bloco.AA);
    if (inteiro(bloco.AB) !== 3) continue; // só encerrados
    if (/friendly/i.test(competicao)) continue;
    const gc = inteiro(bloco.AG);
    const gv = inteiro(bloco.AH);
    if (gc === null || gv === null) continue;
    encerrados.push({
      eventId: bloco.AA,
      competicao,
      casa: bloco.AE || '',
      visitante: bloco.AF || '',
      casaId: bloco.PX || '',
      visitanteId: bloco.PY || '',
      golsCasa: gc,
      golsVisitante: gv,
      inicio: inteiro(bloco.AD) || 0,
    });
  }
  encerrados.sort((a, b) => b.inicio - a.inicio); // mais recentes primeiro
  const jogos = encerrados.slice(0, 30);
  estado.cacheTimes[timeId] = { ts: Date.now(), jogos };
  return jogos;
}

async function contarPlacarExato(env, estado, jogo, contador, limite) {
  const casaLevou = jogo.golsCasa === 0 && jogo.golsVisitante === 1;
  const quemLevou = casaLevou ? jogo.casa : jogo.visitante;
  const placarExato = `${jogo.golsCasa}-${jogo.golsVisitante}`;
  const resultadosCasa = await buscarResultadosTime(env, estado, jogo.casaId, contador, limite);
  const resultadosVisitante = await buscarResultadosTime(env, estado, jogo.visitanteId, contador, limite);
  const amostraCasa = resultadosCasa
    .filter((j) => j.eventId !== jogo.eventId && j.casaId === jogo.casaId)
    .slice(0, TAMANHO_AMOSTRA);
  const amostraVisitante = resultadosVisitante
    .filter((j) => j.eventId !== jogo.eventId && j.visitanteId === jogo.visitanteId)
    .slice(0, TAMANHO_AMOSTRA);
  const placaresCasa = amostraCasa.map((j) => `${j.golsCasa}-${j.golsVisitante}`);
  const placaresVisitante = amostraVisitante.map((j) => `${j.golsCasa}-${j.golsVisitante}`);
  const ocorrenciasCasa = placaresCasa.filter((p) => p === placarExato).length;
  const ocorrenciasVisitante = placaresVisitante.filter((p) => p === placarExato).length;
  return {
    casaLevou,
    quemLevou,
    placarExato,
    tamanhoAmostraCasa: amostraCasa.length,
    tamanhoAmostraVisitante: amostraVisitante.length,
    ocorrenciasCasa,
    ocorrenciasVisitante,
    placaresCasa,
    placaresVisitante,
    // Compatibilidade: ocorrências de quem levou, p/ leitura rápida.
    tamanhoAmostra: casaLevou ? amostraCasa.length : amostraVisitante.length,
    ocorrencias: casaLevou ? ocorrenciasCasa : ocorrenciasVisitante,
    placaresAmostra: casaLevou ? placaresCasa : placaresVisitante,
    historicoLido: resultadosCasa.length + resultadosVisitante.length,
  };
}

// 📝 Os 3 empates mais recentes de cada time no total (sem limite de jogos
// atrás) precisam ser todos empates com gol (nenhum 0-0).
async function avaliarEmpatesComGol(env, estado, jogo, contador, limite) {
  const resultadosCasa = await buscarResultadosTime(env, estado, jogo.casaId, contador, limite);
  const resultadosVisitante = await buscarResultadosTime(env, estado, jogo.visitanteId, contador, limite);
  const ultimosEmpates = (resultados) => resultados
    .filter((j) => j.eventId !== jogo.eventId)
    .filter((j) => j.golsCasa === j.golsVisitante)
    .slice(0, 3)
    .map((j) => `${j.golsCasa}-${j.golsVisitante}`);
  const empatesCasa = ultimosEmpates(resultadosCasa);
  const empatesVisitante = ultimosEmpates(resultadosVisitante);
  const passa = (lista) => lista.length >= 3 && lista.every((p) => p !== '0-0');
  return {
    empatesCasa,
    empatesVisitante,
    historicoLido: resultadosCasa.length + resultadosVisitante.length,
    entrou: passa(empatesCasa) && passa(empatesVisitante),
  };
}

function horarioBahia(epochSegundos) {
  if (!epochSegundos) return null;
  const d = new Date(epochSegundos * 1000 - 3 * 60 * 60 * 1000);
  const dois = (n) => String(n).padStart(2, '0');
  return `${dois(d.getUTCHours())}:${dois(d.getUTCMinutes())}`;
}

function ehGolCedo(jogo) {
  return jogo.status === 2 &&
    ((jogo.golsCasa === 1 && jogo.golsVisitante === 0) ||
     (jogo.golsCasa === 0 && jogo.golsVisitante === 1)) &&
    jogo.minuto !== null && jogo.minuto <= MINUTO_MAXIMO_GOL;
}

async function executarChecagem(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  const resumo = {
    versaoAmostra: VERSAO_AMOSTRA,
    resetouAmostra: Boolean(estado._resetouAmostra),
    duplicadosRemovidos: estado._duplicadosRemovidos || 0,
    jogosAoVivo: 0,
    candidatosGolCedo: 0,
    aguardandoConfirmacao: 0,
    avaliadosAgora: 0,
    novosFogo: 0,
    candidatosPreLive: 0,
    avaliadosPreLiveAgora: 0,
    novosPreLive: 0,
    avisosEnviados: 0,
  };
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
          '⚠️ O checador 🔥 está sem conseguir ler os jogos ao vivo do Flashscore ' +
          `(${estado.falhasSeguidas} checagens seguidas falharam). As notificações podem estar paradas.`,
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
  resumo.jogosAoVivo = jogos.filter((j) => j.status === 2).length;

  // Resolve registros pendentes da nova amostra.
  for (const r of estado.registros) {
    if (r.resultado !== 'pendente') continue;
    const jogo = porId.get(r.eventId);
    if (jogo) {
      const total = jogo.golsCasa + jogo.golsVisitante;
      const placar = `${jogo.golsCasa}-${jogo.golsVisitante}`;
      if (total > 1) {
        r.resultado = 'acerto'; // saiu outro gol
        r.placarAtual = placar;
      } else if (total === 0) {
        r.resultado = 'anulado — gol anulado/oscilação';
        r.placarAtual = placar;
      } else if (jogo.status === 3) {
        r.resultado = 'erro'; // terminou 1-0/0-1
        r.placarAtual = placar;
      }
    } else if (agora - Date.parse(r.data) > 150 * 60 * 1000) {
      r.resultado = 'encerrado — verificar placar final';
    }
  }

  // Confirmação anti-oscilação: gol cedo só é avaliado quando o placar
  // se mantém na checagem seguinte (gol anulado volta a 0-0 e é descartado;
  // outro gol antes da confirmação também descarta, p/ não contar acerto
  // garantido). O minuto guardado é o da primeira vez que o gol foi visto.
  const paraAvaliar = [];
  const vistosAgora = new Set();
  for (const jogo of jogos) {
    if (estado.avaliados[jogo.eventId]) continue;
    const pendente = estado.aguardandoConfirmacao[jogo.eventId];
    if (pendente) {
      const placarAtual = `${jogo.golsCasa}-${jogo.golsVisitante}`;
      if (jogo.status === 2 && placarAtual === pendente.placar) {
        paraAvaliar.push({ jogo, minutoGol: pendente.minuto, minutoFonte: pendente.minutoFonte });
        vistosAgora.add(jogo.eventId);
        continue;
      }
      // Placar mudou antes de confirmar: descarta esta ocorrência.
      delete estado.aguardandoConfirmacao[jogo.eventId];
      if (!ehGolCedo(jogo)) continue;
      // Caiu em outro placar de gol cedo (ex.: 1-0 virou 0-1): recomeça a confirmação.
    }
    if (ehGolCedo(jogo)) {
      estado.aguardandoConfirmacao[jogo.eventId] = {
        placar: `${jogo.golsCasa}-${jogo.golsVisitante}`,
        minuto: jogo.minuto,
        minutoFonte: jogo.minutoFonte,
        desde: agoraISO(),
        casa: jogo.casa,
        visitante: jogo.visitante,
        competicao: jogo.competicao,
      };
      vistosAgora.add(jogo.eventId);
    }
  }
  // Pendentes de jogos que sumiram do feed: descarta.
  for (const id of Object.keys(estado.aguardandoConfirmacao)) {
    if (!porId.has(id)) delete estado.aguardandoConfirmacao[id];
  }
  resumo.candidatosGolCedo = vistosAgora.size;
  resumo.aguardandoConfirmacao = Object.keys(estado.aguardandoConfirmacao).length;

  // Avalia os confirmados, mais cedo primeiro, dentro do orçamento.
  paraAvaliar.sort((a, b) => a.minutoGol - b.minutoGol);
  const limiteBuscas = MAX_SUBREQUISICOES - RESERVA_TELEGRAM;
  let historicos = 0;
  for (const { jogo, minutoGol, minutoFonte } of paraAvaliar) {
    if (historicos >= MAX_HISTORICOS_POR_EXECUCAO || contador.n >= limiteBuscas) break;
    historicos++;
    let contagem = null;
    try {
      contagem = await contarPlacarExato(env, estado, jogo, contador, limiteBuscas);
    } catch (e) {
      contagem = null; // falha de leitura: tenta de novo na próxima checagem
    }
    if (!contagem) continue;
    delete estado.aguardandoConfirmacao[jogo.eventId];
    estado.avaliados[jogo.eventId] = true;
    resumo.avaliadosAgora++;
    const ocorrenciasQuemLevou = contagem.casaLevou
      ? contagem.ocorrenciasCasa : contagem.ocorrenciasVisitante;
    const ocorrenciasQuemFez = contagem.casaLevou
      ? contagem.ocorrenciasVisitante : contagem.ocorrenciasCasa;
    const entrou = contagem.tamanhoAmostraCasa >= TAMANHO_AMOSTRA &&
      contagem.tamanhoAmostraVisitante >= TAMANHO_AMOSTRA &&
      ocorrenciasQuemLevou <= MAX_OCORRENCIAS_PLACAR_EXATO &&
      ocorrenciasQuemFez === 0;
    estado.avaliacoes.push({
      data: agoraISO(),
      eventId: jogo.eventId,
      competicao: jogo.competicao,
      casa: jogo.casa,
      visitante: jogo.visitante,
      minuto: minutoGol,
      placarInicial: `${jogo.golsCasa}-${jogo.golsVisitante}`,
      quemLevou: contagem.quemLevou,
      ladoQuemLevou: contagem.casaLevou ? 'casa' : 'fora',
      placarExato: contagem.placarExato,
      ocorrencias: contagem.ocorrencias,
      tamanhoAmostra: contagem.tamanhoAmostra,
      placaresAmostra: contagem.placaresAmostra,
      ocorrenciasCasa: contagem.ocorrenciasCasa,
      ocorrenciasVisitante: contagem.ocorrenciasVisitante,
      tamanhoAmostraCasa: contagem.tamanhoAmostraCasa,
      tamanhoAmostraVisitante: contagem.tamanhoAmostraVisitante,
      placaresCasa: contagem.placaresCasa,
      placaresVisitante: contagem.placaresVisitante,
      historicoLido: contagem.historicoLido,
      entrou,
    });
    if (!entrou) continue;
    if (estado.registros.some((r) => r.eventId === jogo.eventId)) continue;
    if (!(await reivindicarNotificacao(env, 'fogo', jogo.eventId))) continue;

    const registro = {
      criterio: 'fogo',
      data: agoraISO(),
      eventId: jogo.eventId,
      competicao: jogo.competicao,
      categoria: categoriaDoJogo(jogo),
      casa: jogo.casa,
      visitante: jogo.visitante,
      minuto: minutoGol,
      minutoFonte: minutoFonte || null,
      minutoNotificacao: jogo.minuto,
      placarInicial: `${jogo.golsCasa}-${jogo.golsVisitante}`,
      quemLevou: contagem.quemLevou,
      ladoQuemLevou: contagem.casaLevou ? 'casa' : 'fora',
      placarExato: contagem.placarExato,
      ocorrencias: contagem.ocorrencias,
      tamanhoAmostra: contagem.tamanhoAmostra,
      placaresAmostra: contagem.placaresAmostra,
      ocorrenciasCasa: contagem.ocorrenciasCasa,
      ocorrenciasVisitante: contagem.ocorrenciasVisitante,
      tamanhoAmostraCasa: contagem.tamanhoAmostraCasa,
      tamanhoAmostraVisitante: contagem.tamanhoAmostraVisitante,
      placaresCasa: contagem.placaresCasa,
      placaresVisitante: contagem.placaresVisitante,
      resultado: 'pendente',
      placarAtual: null,
    };
    estado.registros.push(registro);
    resumo.novosFogo++;
    const mensagem =
      '🔥 GOL CEDO, PLACAR RARO\n' +
      `${jogo.competicao} — ${jogo.casa} x ${jogo.visitante}, ` +
      `${jogo.golsCasa} a ${jogo.golsVisitante} aos ${minutoGol}'\n` +
      `Placar ${contagem.placarExato.replace('-', ' a ')} nos últimos 10: ` +
      `${jogo.casa} em casa ${contagem.ocorrenciasCasa}/10 · ` +
      `${jogo.visitante} fora ${contagem.ocorrenciasVisitante}/10`;
    try {
      if (await enviarTelegram(env, estado, mensagem, contador)) resumo.avisosEnviados++;
    } catch (e) {
      console.log('falha ao avisar no Telegram', e && e.message);
    }
  }

  // 📝 PRÉ-LIVE: avalia jogos que começam em até ~2h (p/ dar tempo da fila
  // de históricos) e notifica cerca de 1h antes (janela de 75 a 35 min;
  // se a avaliação atrasar, avisa assim que der, ainda antes do início).
  const agoraSeg = Math.floor(agora / 1000);
  const minutosParaInicio = (jogo) => jogo.inicio ? (jogo.inicio - agoraSeg) / 60 : null;
  // 📝 Acerto = pelo menos 1 gol; erro = terminar 0-0.
  for (const r of estado.registrosPreLive) {
    const jogo = porId.get(r.eventId);
    if (jogo) {
      r.placarAtual = `${jogo.golsCasa}-${jogo.golsVisitante}`;
      r.statusJogo = jogo.status;
    }
    const partes = String(r.placarAtual || '0-0').split('-').map((n) => inteiro(n) || 0);
    if (partes[0] + partes[1] >= 1) r.resultado = 'acerto';
    else if (r.statusJogo === 3) r.resultado = 'erro';
    else r.resultado = 'pendente';
  }
  async function notificarPreLive(dados) {
    if (estado.registrosPreLive.some((r) => r.eventId === dados.eventId)) {
      delete estado.aguardandoNotificacaoPreLive[dados.eventId];
      return false; // já notificado e contado: nunca de novo
    }
    if (!(await reivindicarNotificacao(env, 'prelive-empates', dados.eventId))) {
      return false; // outra execução (cron/manual) já reivindicou este jogo
    }
    const jogo = porId.get(dados.eventId);
    const inicio = jogo && jogo.inicio ? jogo.inicio : dados.inicio;
    const faltam = inicio ? Math.max(0, Math.round((inicio - agoraSeg) / 60)) : null;
    const hora = horarioBahia(inicio);
    const mensagem =
      '📝 PRÉ-LIVE — EMPATES COM GOL\n' +
      `${dados.competicao} — ${dados.casa} x ${dados.visitante}` +
      `${hora ? `, começa às ${hora}` : ''}${faltam !== null ? ` (em ~${faltam} min)` : ''}\n` +
      `Últimos 3 empates do ${dados.casa}: ${dados.empatesCasa.join(', ')} · ` +
      `do ${dados.visitante}: ${dados.empatesVisitante.join(', ')}`;
    let enviou = false;
    try {
      enviou = await enviarTelegram(env, estado, mensagem, contador);
    } catch (e) {
      console.log('falha ao avisar pré-live no Telegram', e && e.message);
    }
    if (enviou) {
      resumo.avisosEnviados++;
      resumo.novosPreLive++;
      estado.registrosPreLive.push({
        criterio: 'prelive-empates',
        data: agoraISO(),
        eventId: dados.eventId,
        competicao: dados.competicao,
        categoria: dados.categoria,
        casa: dados.casa,
        visitante: dados.visitante,
        inicio,
        empatesCasa: dados.empatesCasa,
        empatesVisitante: dados.empatesVisitante,
        resultado: 'pendente',
        placarAtual: null,
        statusJogo: 1,
      });
      delete estado.aguardandoNotificacaoPreLive[dados.eventId];
    } else {
      // Não enviou: libera o claim p/ tentar de novo na próxima checagem.
      await liberarClaim(env, 'prelive-empates', dados.eventId);
    }
    return enviou;
  }
  // Quem já passou e entrou na janela de ~1h: notifica agora.
  for (const dados of Object.values(estado.aguardandoNotificacaoPreLive)) {
    const jogo = porId.get(dados.eventId);
    if (!jogo || jogo.status !== 1) {
      delete estado.aguardandoNotificacaoPreLive[dados.eventId];
      continue;
    }
    const faltam = minutosParaInicio(jogo);
    if (faltam !== null && faltam <= 75) await notificarPreLive(dados);
  }
  const jaNotificadosPreLive = new Set(estado.registrosPreLive.map((r) => r.eventId));
  const candidatosPreLive = jogos
    .filter((jogo) => {
      if (jogo.status !== 1 || !jogo.casa || !jogo.visitante) return false;
      if (estado.avaliadosPreLive[jogo.eventId]) return false;
      if (jaNotificadosPreLive.has(jogo.eventId)) return false;
      if (estado.aguardandoNotificacaoPreLive[jogo.eventId]) return false;
      const faltam = minutosParaInicio(jogo);
      return faltam !== null && faltam >= 5 && faltam <= 130;
    })
    .sort((a, b) => a.inicio - b.inicio);
  resumo.candidatosPreLive = candidatosPreLive.length;
  for (const jogo of candidatosPreLive) {
    if (historicos >= MAX_HISTORICOS_POR_EXECUCAO || contador.n >= limiteBuscas) break;
    historicos++;
    let avaliacao = null;
    try {
      avaliacao = await avaliarEmpatesComGol(env, estado, jogo, contador, limiteBuscas);
    } catch (e) {
      avaliacao = null; // tenta de novo na próxima checagem
    }
    if (!avaliacao) continue;
    estado.avaliadosPreLive[jogo.eventId] = true;
    resumo.avaliadosPreLiveAgora++;
    estado.avaliacoesPreLive.push({
      data: agoraISO(),
      eventId: jogo.eventId,
      competicao: jogo.competicao,
      casa: jogo.casa,
      visitante: jogo.visitante,
      inicio: jogo.inicio,
      empatesCasa: avaliacao.empatesCasa,
      empatesVisitante: avaliacao.empatesVisitante,
      historicoLido: avaliacao.historicoLido,
      entrou: avaliacao.entrou,
    });
    if (!avaliacao.entrou) continue;
    const dados = {
      eventId: jogo.eventId,
      competicao: jogo.competicao,
      categoria: categoriaDoJogo(jogo),
      casa: jogo.casa,
      visitante: jogo.visitante,
      inicio: jogo.inicio,
      empatesCasa: avaliacao.empatesCasa,
      empatesVisitante: avaliacao.empatesVisitante,
    };
    const faltam = minutosParaInicio(jogo);
    if (faltam !== null && faltam > 75) {
      estado.aguardandoNotificacaoPreLive[jogo.eventId] = dados;
    } else {
      await notificarPreLive(dados);
    }
  }

  // Limpeza: avaliados de jogos fora do feed e tetos de segurança.
  for (const id of Object.keys(estado.avaliados)) {
    if (!porId.has(id)) delete estado.avaliados[id];
  }
  if (estado.avaliacoes.length > 300) estado.avaliacoes = estado.avaliacoes.slice(-300);
  if (estado.registros.length > 1000) estado.registros = estado.registros.slice(-1000);
  for (const id of Object.keys(estado.avaliadosPreLive)) {
    if (!porId.has(id)) delete estado.avaliadosPreLive[id];
  }
  if (estado.avaliacoesPreLive.length > 300) {
    estado.avaliacoesPreLive = estado.avaliacoesPreLive.slice(-300);
  }
  if (estado.registrosPreLive.length > 500) {
    estado.registrosPreLive = estado.registrosPreLive.slice(-500);
  }
  const idsCache = Object.keys(estado.cacheTimes);
  if (idsCache.length > 400) {
    idsCache.sort((a, b) => (estado.cacheTimes[a].ts || 0) - (estado.cacheTimes[b].ts || 0));
    for (const id of idsCache.slice(0, idsCache.length - 400)) delete estado.cacheTimes[id];
  }

  estado.ultimaVerificacao = agoraISO();
  estado.ultimaExecucao = { quando: agoraISO(), ...resumo, subrequisicoes: contador.n };
  await salvarEstado(env, estado);
  resumo.subrequisicoes = contador.n;
  resumo.totalRegistros = estado.registros.length;
  resumo.aguardandoConfirmacao = Object.keys(estado.aguardandoConfirmacao).length;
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
    '🔥 GOL CEDO, PLACAR RARO\n' +
    'TESTE — Time da Casa x Time Visitante, 0 a 1 aos 6\'\n' +
    'Placar 0 a 1 nos últimos 10: Time da Casa em casa 1/10 · Time Visitante fora 0/10\n' +
    '(notificação de teste do checador Gol fire)',
    contador
  );
  await salvarEstado(env, estado); // guarda o chat_id detectado / o reset da amostra
  return texto(enviou
    ? 'Notificação de teste enviada para o seu Telegram. 🔥'
    : 'Não consegui detectar seu chat. Manda /start para o bot no Telegram e tenta de novo.');
}

async function rotaDebug(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  const saida = {
    quando: agoraISO(),
    versaoAmostra: VERSAO_AMOSTRA,
    baseFeedEmUso: estado.baseFeedOk,
    totalRegistros: estado.registros.length,
    aguardandoConfirmacao: estado.aguardandoConfirmacao,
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
  saida.totalJogosLidos = jogos.length;
  saida.jogosPorStatus = porStatus;
  saida.aoVivo = aoVivo.length;
  saida.golsCedoAgora = aoVivo.filter(ehGolCedo).map((j) => ({
    competicao: j.competicao, casa: j.casa, visitante: j.visitante,
    placar: `${j.golsCasa}-${j.golsVisitante}`, minuto: j.minuto,
    minutoFonte: j.minutoFonte, jaAvaliado: Boolean(estado.avaliados[j.eventId]),
    aguardandoConfirmacao: Boolean(estado.aguardandoConfirmacao[j.eventId]),
    bruto: j.bruto,
  }));
  saida.amostraAoVivo = aoVivo.slice(0, 10).map((j) => ({
    competicao: j.competicao, casa: j.casa, visitante: j.visitante,
    placar: `${j.golsCasa}-${j.golsVisitante}`,
    status: j.status, minuto: j.minuto, minutoFonte: j.minutoFonte,
    periodo: j.periodo, bruto: j.bruto,
  }));
  saida.subrequisicoes = contador.n;
  return json(saida);
}

async function rotaStatus(env) {
  const estado = await carregarEstado(env);
  if (estado._resetouAmostra || estado._migrouDedupe) {
    await salvarEstado(env, estado); // grava o zero / a migração de dedupe
  }
  const contar = (filtro) => estado.registros.filter(filtro).length;
  const resumirRegistro = (r) => ({
    competicao: r.competicao,
    casa: r.casa,
    visitante: r.visitante,
    minuto: r.minuto,
    placarInicial: r.placarInicial,
    quemLevou: r.quemLevou,
    ladoQuemLevou: r.ladoQuemLevou,
    ocorrenciasPlacarExato: `${r.ocorrencias}/${r.tamanhoAmostra}`,
    ocorrenciasCasa: r.ocorrenciasCasa ?? null,
    ocorrenciasVisitante: r.ocorrenciasVisitante ?? null,
    placaresAmostra: r.placaresAmostra,
    placaresCasa: r.placaresCasa || null,
    placaresVisitante: r.placaresVisitante || null,
    resultado: r.resultado,
    placarAtual: r.placarAtual || null,
    registradoEm: r.data,
  });
  return json({
    versaoAmostra: VERSAO_AMOSTRA,
    criterio: '🔥 gol até o minuto 10; placar exato no máximo 2/10 nos últimos 10 de quem levou e 0/10 nos últimos 10 de quem fez; acerto = outro gol',
    criterioPreLive: '📝 cerca de 1h antes; últimos 3 empates de cada time no total, sem nenhum 0-0; acerto = pelo menos 1 gol',
    ultimaVerificacao: estado.ultimaVerificacao || null,
    dedupe: {
      versao: estado.versaoDedupe || null,
      duplicadosRemovidos: estado._duplicadosRemovidos || 0,
    },
    totalRegistros: estado.registros.length,
    fogo: {
      total: contar(() => true),
      acertos: contar((r) => r.resultado === 'acerto'),
      erros: contar((r) => r.resultado === 'erro'),
      pendentes: contar((r) => r.resultado === 'pendente'),
      anulados: contar((r) => String(r.resultado).startsWith('anulado')),
      encerradosSemConfirmar: contar((r) => r.resultado === 'encerrado — verificar placar final'),
    },
    porRaridade: (() => {
      const grupo = (campo, n) => ({
        total: contar((r) => r[campo] === n),
        acertos: contar((r) => r[campo] === n && r.resultado === 'acerto'),
        erros: contar((r) => r[campo] === n && r.resultado === 'erro'),
        pendentes: contar((r) => r[campo] === n && r.resultado === 'pendente'),
      });
      const lado = (campo) => ({
        '8/10 sem o placar (2 ocorrencias)': grupo(campo, 2),
        '9/10 sem o placar (1 ocorrencia)': grupo(campo, 1),
        '10/10 sem o placar (0 ocorrencias)': grupo(campo, 0),
      });
      return {
        mandanteEmCasa: lado('ocorrenciasCasa'),
        visitanteFora: lado('ocorrenciasVisitante'),
      };
    })(),
    pendentes: estado.registros.filter((r) => r.resultado === 'pendente').map(resumirRegistro),
    recentes: estado.registros.slice(-30).map(resumirRegistro),
    avaliacoesRecentes: estado.avaliacoes.slice(-30),
    aguardandoConfirmacao: Object.values(estado.aguardandoConfirmacao),
    preLive: {
      totalNotificados: estado.registrosPreLive.length,
      acertos: estado.registrosPreLive.filter((r) => r.resultado === 'acerto').length,
      erros: estado.registrosPreLive.filter((r) => r.resultado === 'erro').length,
      pendentes: estado.registrosPreLive.filter((r) => r.resultado === 'pendente').length,
      aguardandoJogo: estado.registrosPreLive.filter((r) => r.statusJogo === 1).length,
      aoVivo: estado.registrosPreLive.filter((r) => r.statusJogo === 2).length,
      encerrados: estado.registrosPreLive.filter((r) => r.statusJogo === 3).length,
      aguardandoNotificacao: Object.values(estado.aguardandoNotificacaoPreLive),
      recentes: estado.registrosPreLive.slice(-30),
      avaliacoesRecentes: estado.avaliacoesPreLive.slice(-30),
    },
    porCategoria: {
      'masculino adulto': contar((r) => r.categoria === 'masculino adulto'),
      feminino: contar((r) => r.categoria === 'feminino'),
      junior: contar((r) => r.categoria === 'junior'),
    },
    ultimaExecucao: estado.ultimaExecucao || null,
    falhasSeguidasDaFonte: estado.falhasSeguidas || 0,
    chatDetectado: Boolean(estado.chatId),
    tokenConfigurado: Boolean(env.TELEGRAM_BOT_TOKEN),
    kvConfigurado: Boolean(env.ESTADO),
    baseFeedEmUso: estado.baseFeedOk,
  });
}
